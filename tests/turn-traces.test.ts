import assert from 'node:assert/strict';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { convertTraceFormat } from '../scripts/convert-trace-format.ts';
import { migrateHome } from '../scripts/split-traces.ts';
import type { TurnRecord } from '../src/core/a2a.ts';
import { appendTurnTrace, readTurnTrace, startTurnTrace, traceFileName, traceFilePath, writeTurnTrace } from '../src/core/turn-traces.ts';
import type { Message, Part } from '../src/core/types.ts';
import { mention, testDirectory, testHost, until } from './helpers.ts';

type Host = Awaited<ReturnType<typeof testHost>>;

const owner = { kind: 'member', id: 'owner' } as const;
const json = async <T>(t: Host, path: string): Promise<T> => {
  const response = await fetch(`${t.host.url}${path}`);
  assert.equal(response.status, 200, `${path} returned ${response.status}`);
  return response.json() as Promise<T>;
};

test('execution traces live under topic traces/, stay out of channel.jsonl and SQLite, and stay protected from storage cleanup', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const topic = t.topics.create({ title: 'Decoupled traces' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });

  t.say(topic.id, `${mention('ann')} inspect\n!tool\n!say Final answer`);
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'completed', 'turn with tool step to settle');

  const [turn] = t.a2a.turns(topic.id);
  assert.ok(turn);
  const traceFile = traceFilePath(topic.dir, turn.id)!;
  assert.ok(traceFile.endsWith(`/${turn.id}.jsonl`), 'standard turn ids map to readable JSONL trace names');
  assert.ok(existsSync(traceFile), 'per-turn trace file is written under topic traces/');

  const channelRaw = readFileSync(join(topic.dir, 'channel.jsonl'), 'utf8');
  assert.ok(!channelRaw.includes('"type":"tool"'), 'channel.jsonl excludes tool parts');
  assert.ok(!channelRaw.includes('"type":"thinking"'), 'channel.jsonl excludes thinking parts');

  const { db } = t.host.runtime.get('store');
  const msgRow = db.prepare('SELECT parts, steps FROM messages WHERE id = ?').get(turn.replyId) as { parts: string; steps: string | null };
  assert.ok(!msgRow.parts.includes('"type":"tool"'));
  assert.deepEqual(JSON.parse(msgRow.steps!), { count: 1, tools: 1, failed: 0 });

  const turnRow = db.prepare('SELECT trace FROM a2a_turns WHERE id = ?').get(turn.id) as { trace: string };
  const turnMeta = JSON.parse(turnRow.trace) as Record<string, unknown>;
  assert.equal('parts' in turnMeta, false, 'a2a_turns.trace stores compact metadata only');
  assert.deepEqual(turnMeta.preview, { content: 'Final answer', steps: { count: 1, tools: 1, failed: 0 } });

  // Storage inventory treats traces/ as a protected topic record, never reclaimable `other`.
  const inventory = await json<{ topics: { id: string; items: { path: string }[] }[] }>(t, '/api/host/storage');
  const topicInv = inventory.topics.find((item) => item.id === topic.id);
  assert.ok(!topicInv?.items.some((item) => item.path === 'traces' || item.path.startsWith('traces/')),
    'traces/ is excluded from storage cleanup candidates');

  // Missing trace files degrade gracefully without breaking dialogue reads or detail endpoints.
  unlinkSync(traceFile);
  assert.deepEqual(t.a2a.turns(topic.id)[0]?.trace?.parts, []);
  const detailMissing = await json<Message>(t, `/api/topics/${topic.id}/messages/${turn.replyId}`);
  assert.equal(detailMissing.content, 'Final answer');
  assert.equal(detailMissing.steps, undefined, 'missing trace still clears steps on detail read so UI does not spin forever');
  assert.deepEqual(detailMissing.parts, [{ type: 'text', text: 'Final answer' }]);
});

test('offline migration script splits legacy channel.jsonl and a2a_turns.trace idempotently and rebuilds cleanly', async (ctx) => {
  const t = await testHost();
  let reopened: Awaited<ReturnType<typeof testHost>> | undefined;
  ctx.after(async () => {
    await reopened?.close();
    await t.close();
  });

  const topic = t.topics.create({ title: 'Legacy migration' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  t.say(topic.id, `${mention('ann')} run\n!tool\n!say Migrated answer`);
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'completed', 'turn to complete');
  const [turn] = t.a2a.turns(topic.id);
  const reply = t.messages.get(turn!.replyId)!;
  const fullParts: Part[] = [
    { type: 'thinking', text: 'Deep reasoning '.repeat(200) },
    { type: 'tool', id: 'legacy-t1', name: 'shell', status: 'done', input: 'ls -la', output: 'X'.repeat(4000) },
    { type: 'text', text: 'Migrated answer' },
  ];
  await t.close(true);

  // Rewrite topic channel.jsonl and SQLite into the legacy pre-decoupling format.
  const traceFile = traceFilePath(topic.dir, turn!.id)!;
  if (existsSync(traceFile)) unlinkSync(traceFile);
  const channelPath = join(topic.dir, 'channel.jsonl');
  const legacyLines = readFileSync(channelPath, 'utf8').trimEnd().split('\n').map((raw) => {
    const line = JSON.parse(raw) as Partial<Message>;
    if (line.id === reply.id) {
      const { steps: _s, ...withoutSteps } = line;
      return JSON.stringify({ ...withoutSteps, parts: fullParts });
    }
    return raw;
  });
  writeFileSync(channelPath, `${legacyLines.join('\n')}\n`);

  const legacyDb = new DatabaseSync(join(t.home, 'hostlet.db'));
  legacyDb.prepare('UPDATE a2a_turns SET trace = ? WHERE id = ?')
    .run(JSON.stringify({ parts: fullParts, read: turn!.trace!.read }), turn!.id);
  legacyDb.close();

  const dry = await migrateHome({ home: t.home, dryRun: true });
  assert.equal(dry.turnsMigrated, 1);
  assert.equal(dry.traceFilesWritten, 1);
  assert.equal(dry.linesRewritten, 1);
  assert.ok(dry.channelBytesAfter < dry.channelBytesBefore / 2);
  assert.equal(existsSync(traceFile), false, 'dry-run makes no disk changes');

  const applied = await migrateHome({ home: t.home, dryRun: false });
  assert.equal(applied.turnsMigrated, 1);
  assert.equal(applied.traceFilesWritten, 1);
  assert.equal(applied.linesRewritten, 1);
  assert.ok(existsSync(traceFile), 'trace file is extracted to traces/<turnId>.jsonl');
  assert.ok(!readFileSync(channelPath, 'utf8').includes('"type":"tool"'));
  assert.ok(!readFileSync(channelPath, 'utf8').includes('"type":"thinking"'));

  // Second run is a no-op (idempotent).
  const again = await migrateHome({ home: t.home, dryRun: false });
  assert.equal(again.turnsMigrated, 0);
  assert.equal(again.linesRewritten, 0);

  // Restarting host rebuilds messages table cleanly via streaming reader and serves full details on demand.
  reopened = await testHost(t.home);
  const restored = reopened.messages.get(reply.id)!;
  assert.equal(restored.content, 'Migrated answer');
  assert.deepEqual(restored.parts, [{ type: 'text', text: 'Migrated answer' }]);
  assert.deepEqual(restored.steps, { count: 2, tools: 1, failed: 0 });

  const detail = await json<Message>(reopened, `/api/topics/${topic.id}/messages/${reply.id}`);
  assert.equal(detail.steps, undefined);
  assert.deepEqual(detail.parts, fullParts);

  const turns = await json<TurnRecord[]>(reopened, `/api/topics/${topic.id}/turns?detail=true`);
  assert.deepEqual(turns[0]?.trace?.parts, fullParts);

  const summaries = await json<Record<string, unknown>[]>(reopened, `/api/topics/${topic.id}/turns?summary=true`);
  assert.deepEqual(summaries[0]?.preview, { content: 'Migrated answer', steps: { count: 2, tools: 1, failed: 0 } });
});

test('messages.detail keeps latest card revision when hydrating a message with attached turn steps', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const topic = t.topics.create({ title: 'Attached card detail' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const cards = t.host.runtime.get('cards');

  const cardMsg = cards.send({
    topicId: topic.id,
    from: { kind: 'member', id: ann.id },
    to: [owner.id],
    card: { kind: 'choice', title: 'Pick one', options: [{ id: 'a', label: 'Alpha' }] },
  });
  const turnId = 'turn_attached_card';
  const stepParts: Part[] = [
    ...cardMsg.parts,
    { type: 'tool', id: 't_attach', name: 'read', status: 'done', input: 'f.ts', output: 'ok' },
  ];
  const { db } = t.host.runtime.get('store');
  db.prepare(`INSERT INTO a2a_turns (id, topic_id, member_id, status, origin, reply_id, started_at, ended_at, trace)
    VALUES (?, ?, ?, 'completed', 'host', ?, ?, ?, ?)`).run(
    turnId, topic.id, ann.id, cardMsg.id, Date.now() - 100, Date.now(),
    JSON.stringify({ read: [], preview: { content: '', steps: { count: 1, tools: 1, failed: 0 } } }),
  );
  const { writeTurnTrace } = await import('../src/core/turn-traces.ts');
  writeTurnTrace(topic.dir, turnId, stepParts);
  t.messages.attachTurn(cardMsg.id, { turnId, parts: stepParts, read: [] });

  // Answer the choice card via cards.answer (triggers messages.revise without passing steps).
  const answered = cards.answer(cardMsg.id, owner.id, { rev: 0, picked: ['a'] });
  assert.deepEqual(answered.steps, { count: 1, tools: 1, failed: 0 }, 'revising a card preserves persisted steps');
  assert.equal(answered.parts.length, 1);

  const detail = await json<Message>(t, `/api/topics/${topic.id}/messages/${cardMsg.id}`);
  assert.equal(detail.steps, undefined);
  assert.equal(detail.parts.length, 2);
  assert.equal(detail.parts[0]?.type, 'card');
  assert.equal((detail.parts[0] as Extract<Part, { type: 'card' }>).state, 'answered');
  assert.equal(detail.parts[1]?.type, 'tool');
});

test('startup recovery restores checkpointed dialogue and steps from the turn trace and fails unfinished tools', async (ctx) => {
  const initial = await testHost();
  let reopened: Awaited<ReturnType<typeof testHost>> | undefined;
  ctx.after(async () => {
    await reopened?.close();
    await initial.close();
  });

  const topic = initial.topics.create({ title: 'Interrupted trace recovery' });
  const member = initial.members.save({ name: 'Fixture', handle: 'fixture', adapter: 'echo', enabled: false });
  const turnId = 'turn_interrupted_restore';
  const reply = initial.messages.openReply({ topicId: topic.id, memberId: member.id, turnId });
  const checkpoint: Part = { type: 'text', text: 'Durable conversation text' };
  const savedSteps = { count: 1, tools: 1, failed: 0 };
  initial.messages.checkpointReply(reply.id, savedSteps);
  writeTurnTrace(topic.dir, turnId, [checkpoint, { type: 'tool', id: 't1', name: 'shell', status: 'running' }]);
  initial.host.runtime.get('store').db.prepare(`
    INSERT INTO a2a_turns (id, topic_id, member_id, status, origin, reply_id, started_at, trace)
    VALUES (?, ?, ?, 'running', 'host', ?, ?, ?)
  `).run(turnId, topic.id, member.id, reply.id, Date.now(), JSON.stringify({
    read: [],
    preview: { content: checkpoint.text, steps: savedSteps },
  }));
  await initial.close(true);

  reopened = await testHost(initial.home);
  const recovered = reopened.messages.stored(reply.id)!;
  assert.equal(recovered.status, 'failed');
  assert.equal(recovered.content, checkpoint.text);
  assert.deepEqual(recovered.parts, [checkpoint]);
  assert.deepEqual(recovered.steps, { count: 1, tools: 1, failed: 1 });
});

test('startup recovery still closes an interrupted reply whose trace file is missing without resurrecting lost parts', async (ctx) => {
  const initial = await testHost();
  let reopened: Awaited<ReturnType<typeof testHost>> | undefined;
  ctx.after(async () => {
    await reopened?.close();
    await initial.close();
  });

  const topic = initial.topics.create({ title: 'Interrupted missing trace' });
  const member = initial.members.save({ name: 'Fixture', handle: 'fixture', adapter: 'echo', enabled: false });
  const turnId = 'turn_interrupted_missing';
  const reply = initial.messages.openReply({ topicId: topic.id, memberId: member.id, turnId });
  const checkpoint: Part = { type: 'text', text: 'Durable conversation text' };
  const savedSteps = { count: 1, tools: 1, failed: 0 };
  initial.messages.checkpointReply(reply.id, savedSteps);
  writeTurnTrace(topic.dir, turnId, [checkpoint, { type: 'tool', id: 't1', name: 'shell', status: 'running' }]);
  initial.host.runtime.get('store').db.prepare(`
    INSERT INTO a2a_turns (id, topic_id, member_id, status, origin, reply_id, started_at, trace)
    VALUES (?, ?, ?, 'running', 'host', ?, ?, ?)
  `).run(turnId, topic.id, member.id, reply.id, Date.now(), JSON.stringify({
    read: [],
    preview: { content: checkpoint.text, steps: savedSteps },
  }));
  await initial.close(true);
  unlinkSync(traceFilePath(topic.dir, turnId)!);

  reopened = await testHost(initial.home);
  const recovered = reopened.messages.stored(reply.id)!;
  assert.equal(recovered.status, 'failed');
  assert.equal(recovered.content, '');
  assert.deepEqual(recovered.parts, []);
  assert.deepEqual(recovered.steps, savedSteps);
});

test('messages.detail preserves authoritative dialogue parts in order when any retry trace is missing', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const topic = t.topics.create({ title: 'Partial retry traces' });
  const member = t.members.save({ name: 'Fixture', handle: 'fixture', adapter: 'echo' });
  const { db } = t.host.runtime.get('store');
  const insertTurn = (replyId: string, turnId: string, status: string, startedAt: number) => {
    db.prepare(`
      INSERT INTO a2a_turns (id, topic_id, member_id, status, origin, reply_id, started_at, trace)
      VALUES (?, ?, ?, ?, 'host', ?, ?, ?)
    `).run(turnId, topic.id, member.id, status, replyId, startedAt, JSON.stringify({ read: [] }));
  };

  const first: Part = { type: 'text', text: 'First attempt' };
  const second: Part = { type: 'text', text: 'Second attempt' };
  const third: Part = { type: 'text', text: 'Third attempt' };
  const toolOne: Part = { type: 'tool', id: 't1', name: 'tool-one', status: 'done', output: 'one' };
  const toolThree: Part = { type: 'tool', id: 't3', name: 'tool-three', status: 'done', output: 'three' };

  // Case 1: first of two traces missing; second trace present.
  const twoAttempt = t.messages.openReply({ topicId: topic.id, memberId: member.id, turnId: 'turn_a1' });
  t.messages.closeReply(twoAttempt.id, { content: first.text, parts: [first], status: 'failed' });
  insertTurn(twoAttempt.id, 'turn_a1', 'failed', 1);
  t.messages.reopenReply(twoAttempt.id, 'turn_a2');
  t.messages.closeReply(twoAttempt.id, {
    content: `${first.text}\n\n${second.text}`,
    parts: [first, second],
    steps: { count: 1, tools: 1, failed: 0 },
    status: 'completed',
  });
  insertTurn(twoAttempt.id, 'turn_a2', 'completed', 2);
  writeTurnTrace(topic.dir, 'turn_a2', [second, toolThree]);

  const detailTwo = await json<Message>(t, `/api/topics/${topic.id}/messages/${twoAttempt.id}`);
  assert.equal(detailTwo.steps, undefined);
  assert.deepEqual(detailTwo.parts, [first, second, toolThree]);

  // Case 2: middle of three traces missing; first and third traces present.
  const threeAttempt = t.messages.openReply({ topicId: topic.id, memberId: member.id, turnId: 'turn_b1' });
  t.messages.closeReply(threeAttempt.id, {
    content: `${first.text}\n\n${second.text}\n\n${third.text}`,
    parts: [first, second, third],
    steps: { count: 2, tools: 2, failed: 0 },
    status: 'completed',
  });
  insertTurn(threeAttempt.id, 'turn_b1', 'failed', 10);
  insertTurn(threeAttempt.id, 'turn_b2', 'failed', 11);
  insertTurn(threeAttempt.id, 'turn_b3', 'completed', 12);
  writeTurnTrace(topic.dir, 'turn_b1', [first, toolOne]);
  writeTurnTrace(topic.dir, 'turn_b3', [toolThree, third]);

  const detailThree = await json<Message>(t, `/api/topics/${topic.id}/messages/${threeAttempt.id}`);
  assert.equal(detailThree.steps, undefined);
  assert.deepEqual(detailThree.parts, [first, toolOne, second, toolThree, third]);
});

test('offline migration preflight rejects in-progress replies or running turns before modifying any file or SQLite row', async () => {
  for (const mode of ['processing-reply', 'running-turn'] as const) {
    const home = testDirectory(`trace-preflight-${mode}-`);
    const topicId = 'top_preflight';
    const topicDir = join(home, 'topics', topicId);
    mkdirSync(topicDir, { recursive: true });
    const payload: Part[] = [{ type: 'text', text: 'Legacy reply' }, { type: 'tool', id: 't1', name: 'shell', status: 'done', output: 'ok' }];
    const channelPath = join(topicDir, 'channel.jsonl');
    const legacyChannel = `${JSON.stringify({ id: 'msg_legacy', topicId, seq: 1, from: { kind: 'member', id: 'fixture' }, parts: payload })}\n`;
    writeFileSync(channelPath, legacyChannel);

    const dbPath = join(home, 'hostlet.db');
    const legacyTrace = JSON.stringify({ parts: payload, read: [] });
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE a2a_turns (id TEXT PRIMARY KEY, topic_id TEXT, status TEXT, trace TEXT);
      CREATE TABLE messages (id TEXT PRIMARY KEY, status TEXT, deleted_at INTEGER);
    `);
    if (mode === 'processing-reply') {
      db.prepare("INSERT INTO messages (id, status) VALUES ('msg_open', 'processing')").run();
      db.prepare("INSERT INTO a2a_turns VALUES (?, ?, 'completed', ?)").run('turn_legacy', topicId, legacyTrace);
    } else {
      db.prepare("INSERT INTO a2a_turns VALUES (?, ?, 'running', ?)").run('turn_legacy', topicId, legacyTrace);
    }
    db.close();

    await assert.rejects(
      migrateHome({ home, dryRun: false }),
      mode === 'processing-reply' ? /1 in-progress replies/ : /1 running turns/,
    );

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    assert.equal(readFileSync(channelPath, 'utf8'), legacyChannel, `${mode}: channel.jsonl stays untouched`);
    assert.equal(
      (verifyDb.prepare('SELECT trace FROM a2a_turns WHERE id = ?').get('turn_legacy') as { trace: string }).trace,
      legacyTrace,
      `${mode}: a2a_turns.trace stays untouched`,
    );
    assert.equal(existsSync(join(topicDir, 'traces', 'turn_legacy.jsonl')), false, `${mode}: no trace file written`);
    verifyDb.close();
  }
});

test('messages.detail finds on-disk traces via message.turnId after rebuilding SQLite from topic folders', async (ctx) => {
  const source = await testHost();
  let rebuilt: Awaited<ReturnType<typeof testHost>> | undefined;
  ctx.after(async () => {
    await rebuilt?.close();
    await source.close();
  });

  const topic = source.topics.create({ title: 'Trace outlives index' });
  source.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  source.say(topic.id, `${mention('ann')} inspect\n!tool\n!say Answer with trace`);
  await until(() => source.a2a.turns(topic.id)[0]?.status === 'completed', 'turn with trace to finish');
  const [turn] = source.a2a.turns(topic.id);
  const originalTools = (await json<Message>(source, `/api/topics/${topic.id}/messages/${turn!.replyId}`)).parts
    .filter((part) => part.type === 'tool');
  assert.equal(originalTools.length, 1);

  const copiedHome = testDirectory('trace-index-rebuild-');
  mkdirSync(join(copiedHome, 'topics'));
  cpSync(topic.dir, join(copiedHome, 'topics', topic.id), { recursive: true });

  rebuilt = await testHost(copiedHome);
  assert.equal(rebuilt.a2a.turns(topic.id).length, 0);
  const msg = rebuilt.messages.get(turn!.replyId)!;
  assert.equal(msg.turnId, turn!.id);
  assert.deepEqual(msg.steps, { count: 1, tools: 1, failed: 0 });
  const detail = await json<Message>(rebuilt, `/api/topics/${topic.id}/messages/${turn!.replyId}`);
  assert.equal(detail.steps, undefined);
  assert.deepEqual(detail.parts.filter((part) => part.type === 'tool'), originalTools);
});

test('messages.detail keeps latest content-only revisions without resurrecting replaced dialogue parts', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const topic = t.topics.create({ title: 'Revised content-only' });
  t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  t.say(topic.id, `${mention('ann')} inspect\n!tool\n!say Original dialogue`);
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'completed', 'turn to settle');
  const { replyId } = t.a2a.turns(topic.id)[0]!;

  const revised = t.messages.revise(replyId, { content: 'Revised dialogue', parts: [] });
  assert.deepEqual(revised.parts, []);
  const detail = await json<Message>(t, `/api/topics/${topic.id}/messages/${replyId}`);
  assert.equal(detail.content, 'Revised dialogue');
  assert.equal(detail.steps, undefined);
  assert.equal(detail.parts.some((part) => part.type === 'text'), false, 'replaced dialogue must not return from trace');
  assert.equal(detail.parts.filter((part) => part.type === 'tool').length, 1);
});

test('messages.detail places a tool-only retry after earlier dialogue using persisted prior.parts when the first trace is missing', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const topic = t.topics.create({ title: 'Tool-only retry boundary' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const first: Part = { type: 'text', text: 'First attempt' };
  const retryTool: Part = { type: 'tool', id: 'retry-tool', name: 'check', status: 'done', output: 'checked' };

  const open = t.messages.openReply({ topicId: topic.id, memberId: ann.id, turnId: 'turn_first' });
  t.messages.closeReply(open.id, { content: first.text, parts: [first], status: 'failed' });
  t.messages.reopenReply(open.id, 'turn_retry');
  t.messages.closeReply(open.id, {
    content: first.text,
    parts: [first],
    steps: { count: 1, tools: 1, failed: 0 },
    status: 'completed',
  });
  const insert = t.host.runtime.get('store').db.prepare(`
    INSERT INTO a2a_turns (id, topic_id, member_id, status, origin, reply_id, started_at, trace)
    VALUES (?, ?, ?, ?, 'host', ?, ?, ?)
  `);
  insert.run('turn_first', topic.id, ann.id, 'failed', open.id, 1, JSON.stringify({ read: [] }));
  insert.run('turn_retry', topic.id, ann.id, 'completed', open.id, 2, JSON.stringify({ read: [], prior: { parts: 1 } }));
  writeTurnTrace(topic.dir, 'turn_retry', [retryTool]);

  const detail = await json<Message>(t, `/api/topics/${topic.id}/messages/${open.id}`);
  assert.equal(detail.steps, undefined);
  assert.deepEqual(detail.parts, [first, retryTool]);
});

test('offline migration recovers channel-only tool payloads when a2a_turns is empty and refuses unrecoverable entries before writing', async (ctx) => {
  // 1. Channel-only legacy message WITH turnId: recovered to traces/<turnId>.jsonl and readable after rebuild.
  const seed = await testHost();
  const topic = seed.topics.create({ title: 'Channel only' });
  const topicId = topic.id;
  await seed.close(true);

  const home = testDirectory('trace-channel-fallback-');
  mkdirSync(join(home, 'topics'));
  const topicDir = join(home, 'topics', topicId);
  cpSync(topic.dir, topicDir, { recursive: true });
  const toolPart: Part = { type: 'tool', id: 't_chan', name: 'shell', status: 'done', input: 'pwd', output: '/tmp' };
  const textPart: Part = { type: 'text', text: 'Channel answer' };
  const legacyMessage = {
    id: 'msg_channel_only', topicId, seq: 1,
    from: { kind: 'member', id: 'ann' }, to: [], replyTo: null, thread: null, attachments: [],
    content: 'Channel answer', parts: [toolPart, textPart], status: 'completed',
    turnId: 'turn_channel_only', retryOf: null, note: null, read: [], createdAt: 100,
  };
  writeFileSync(join(topicDir, 'channel.jsonl'), `${JSON.stringify(legacyMessage)}\n`);
  const db = new DatabaseSync(join(home, 'hostlet.db'));
  db.exec('PRAGMA user_version = 1;');
  db.close();

  const migrated = await migrateHome({ home, dryRun: false });
  assert.equal(migrated.traceFilesWritten, 1);
  assert.equal(migrated.linesRewritten, 1);
  assert.ok(existsSync(join(topicDir, 'traces', 'turn_channel_only.jsonl')));
  assert.ok(!readFileSync(join(topicDir, 'channel.jsonl'), 'utf8').includes('"type":"tool"'));

  const reopened = await testHost(home);
  ctx.after(() => reopened.close());
  const detail = await json<Message>(reopened, `/api/topics/${topicId}/messages/msg_channel_only`);
  assert.deepEqual(detail.parts, [toolPart, textPart]);

  // 2. Channel-only legacy message WITHOUT turnId: rejected during preflight before touching any file.
  const badHome = testDirectory('trace-unrecoverable-');
  const badTopicDir = join(badHome, 'topics', 'top_bad');
  mkdirSync(badTopicDir, { recursive: true });
  const badLine = `${JSON.stringify({ ...legacyMessage, topicId: 'top_bad', turnId: null })}\n`;
  writeFileSync(join(badTopicDir, 'channel.jsonl'), badLine);
  const badDb = new DatabaseSync(join(badHome, 'hostlet.db'));
  badDb.exec('CREATE TABLE a2a_turns (id TEXT PRIMARY KEY, topic_id TEXT, status TEXT, trace TEXT);');
  badDb.close();

  await assert.rejects(migrateHome({ home: badHome, dryRun: false }), /without a recoverable turnId/);
  assert.equal(readFileSync(join(badTopicDir, 'channel.jsonl'), 'utf8'), badLine);
  assert.equal(existsSync(join(badTopicDir, 'traces')), false);
});

test('offline migration repairs corrupt or incomplete pre-existing trace files from channel.jsonl before stripping', async (ctx) => {
  for (const [label, brokenContent] of [
    ['corrupt JSON', '{"parts":'],
    ['incomplete trace', JSON.stringify({ turnId: 'turn_repair', parts: [{ type: 'text', text: 'Only text' }] })],
  ] as const) {
    const seed = await testHost();
    const topic = seed.topics.create({ title: `Repair ${label}` });
    const topicId = topic.id;
    await seed.close(true);

    const home = testDirectory(`trace-repair-${label.replace(/\s+/g, '-')}-`);
    mkdirSync(join(home, 'topics'));
    const topicDir = join(home, 'topics', topicId);
    cpSync(topic.dir, topicDir, { recursive: true });

    const toolPart: Part = { type: 'tool', id: 't_rep', name: 'shell', status: 'done', input: 'ls', output: 'file.txt' };
    const textPart: Part = { type: 'text', text: 'Recovered answer' };
    const legacyMessage = {
      id: 'msg_repair', topicId, seq: 1,
      from: { kind: 'member', id: 'ann' }, to: [], replyTo: null, thread: null, attachments: [],
      content: 'Recovered answer', parts: [toolPart, textPart], status: 'completed',
      turnId: 'turn_repair', retryOf: null, note: null, read: [], createdAt: 100,
    };
    writeFileSync(join(topicDir, 'channel.jsonl'), `${JSON.stringify(legacyMessage)}\n`);
    mkdirSync(join(topicDir, 'traces'), { recursive: true });
    writeFileSync(join(topicDir, 'traces', 'turn_repair.jsonl'), brokenContent);
    const db = new DatabaseSync(join(home, 'hostlet.db'));
    db.exec('PRAGMA user_version = 1;');
    db.close();

    const migrated = await migrateHome({ home, dryRun: false });
    assert.equal(migrated.traceFilesWritten, 1, `${label}: repairs unreadable/incomplete trace file`);
    assert.equal(migrated.linesRewritten, 1);
    assert.ok(!readFileSync(join(topicDir, 'channel.jsonl'), 'utf8').includes('"type":"tool"'));

    const reopened = await testHost(home);
    ctx.after(() => reopened.close());
    const detail = await json<Message>(reopened, `/api/topics/${topicId}/messages/msg_repair`);
    assert.deepEqual(detail.parts, [toolPart, textPart], `${label}: full steps stay readable after rebuild`);
  }
});

test('channel rebuild reconstructs full ordered retry attempts in message_turns and serves every attempt step', async (ctx) => {
  const source = await testHost();
  let rebuilt: Awaited<ReturnType<typeof testHost>> | undefined;
  ctx.after(async () => {
    await rebuilt?.close();
    await source.close();
  });

  const topic = source.topics.create({ title: 'Retry chain rebuild' });
  const ann = source.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  source.say(topic.id, `${mention('ann')} inspect\n!tool\n!say First attempt\n!fail`);
  await until(() => source.a2a.turns(topic.id)[0]?.status === 'failed', 'first failed attempt');
  const [first] = source.a2a.turns(topic.id);
  await source.instances.seal(topic.id, ann.id);
  assert.equal(source.a2a.retry(topic.id, first!.replyId, first!.id).mode, 'replay');
  await until(() => {
    const turns = source.a2a.turns(topic.id);
    return turns.length === 2 && turns[0]?.status === 'failed';
  }, 'second failed attempt');

  const originalDetail = await json<Message>(source, `/api/topics/${topic.id}/messages/${first!.replyId}`);
  const originalTools = originalDetail.parts.filter((part) => part.type === 'tool');
  assert.equal(originalTools.length, 2);

  const copiedHome = testDirectory('trace-retry-rebuild-');
  mkdirSync(join(copiedHome, 'topics'));
  cpSync(topic.dir, join(copiedHome, 'topics', topic.id), { recursive: true });

  rebuilt = await testHost(copiedHome);
  assert.equal(rebuilt.a2a.turns(topic.id).length, 0);
  const msg = rebuilt.messages.get(first!.replyId)!;
  assert.equal(msg.steps?.count, 2);
  assert.equal(rebuilt.messages.turnsOf(first!.replyId).length, 2);

  const rebuiltDetail = await json<Message>(rebuilt, `/api/topics/${topic.id}/messages/${first!.replyId}`);
  assert.equal(rebuiltDetail.steps, undefined);
  assert.deepEqual(rebuiltDetail.parts.filter((part) => part.type === 'tool'), originalTools);
});

test('external and special turn IDs (e.g. codex:<id>) map safely without collisions across runtime and migration', async (ctx) => {
  assert.equal(traceFileName(''), undefined);
  assert.equal(traceFileName('turn_abc123'), 'turn_abc123.jsonl');
  const codexId = 'codex:fixture-external-turn';
  const codexFile = traceFileName(codexId);
  assert.ok(codexFile && codexFile.includes('~') && codexFile.endsWith('.jsonl') && !codexFile.includes(':'));
  assert.notEqual(traceFileName('codex:Abc'), traceFileName('codex:abc'));
  assert.notEqual(traceFileName('turn_A'), traceFileName('turn_a'));
  assert.ok(!traceFileName('../escape')?.includes('/'));
  assert.ok(!traceFileName('../escape')?.includes('..'));

  // Seed legacy home containing both a visible codex:<id> reply and a DB-only silent codex:<id> turn.
  const seed = await testHost();
  const topic = seed.topics.create({ title: 'Codex self-origin migration' });
  const topicId = topic.id;
  await seed.close(true);

  const home = testDirectory('trace-codex-id-');
  mkdirSync(join(home, 'topics'));
  const topicDir = join(home, 'topics', topicId);
  cpSync(topic.dir, topicDir, { recursive: true });
  cpSync(join(seed.home, 'hostlet.db'), join(home, 'hostlet.db'));

  const visibleTurnId = 'codex:visible-turn-1';
  const silentTurnId = 'codex:silent-turn-2';
  const visibleTool: Part = { type: 'tool', id: 'c1', name: 'shell', status: 'done', output: 'visible codex output' };
  const visibleText: Part = { type: 'text', text: 'Visible codex answer' };
  const silentTool: Part = { type: 'tool', id: 'c2', name: 'shell', status: 'done', output: 'silent codex output' };

  const visibleMsg = {
    id: 'msg_codex_vis', topicId, seq: 1,
    from: { kind: 'member', id: 'codex_m' }, to: [], replyTo: null, thread: null, attachments: [],
    content: 'Visible codex answer', parts: [visibleTool, visibleText], status: 'completed',
    turnId: visibleTurnId, retryOf: null, note: null, read: [], createdAt: 100,
  };
  writeFileSync(join(topicDir, 'channel.jsonl'), `${JSON.stringify(visibleMsg)}\n`);

  const db = new DatabaseSync(join(home, 'hostlet.db'));
  db.prepare(`
    INSERT INTO a2a_turns (id, topic_id, member_id, status, origin, reply_id, depth, started_at, ended_at, trace)
    VALUES (?, ?, ?, 'completed', 'self', ?, 0, 100, 110, ?)
  `).run(visibleTurnId, topicId, 'codex_m', 'msg_codex_vis', JSON.stringify({ read: [], parts: [visibleTool, visibleText] }));
  db.prepare(`
    INSERT INTO a2a_turns (id, topic_id, member_id, status, origin, reply_id, depth, started_at, ended_at, trace)
    VALUES (?, ?, ?, 'completed', 'self', ?, 0, 200, 210, ?)
  `).run(silentTurnId, topicId, 'codex_m', 'msg_codex_silent', JSON.stringify({ read: [], parts: [silentTool] }));
  db.close();

  const migrated = await migrateHome({ home, dryRun: false });
  assert.equal(migrated.traceFilesWritten, 2);
  assert.equal(migrated.linesRewritten, 1);
  assert.ok(existsSync(traceFilePath(topicDir, visibleTurnId)!));
  assert.ok(existsSync(traceFilePath(topicDir, silentTurnId)!));
  assert.deepEqual(readTurnTrace(topicDir, visibleTurnId), [visibleTool, visibleText]);
  assert.deepEqual(readTurnTrace(topicDir, silentTurnId), [silentTool]);

  const reopened = await testHost(home);
  ctx.after(() => reopened.close());
  const detail = await json<Message>(reopened, `/api/topics/${topicId}/messages/msg_codex_vis`);
  assert.deepEqual(detail.parts, [visibleTool, visibleText]);
  const turns = reopened.a2a.turns(topicId);
  const silent = turns.find((item) => item.id === silentTurnId);
  assert.deepEqual(silent?.trace?.parts, [silentTool]);
});

test('low-memory multi-line preflight recovers every retry slice from channel.jsonl when a2a_turns is empty', async (ctx) => {
  const seed = await testHost();
  const topic = seed.topics.create({ title: 'Multi-line fallback' });
  const topicId = topic.id;
  await seed.close(true);

  const home = testDirectory('trace-multiline-fallback-');
  mkdirSync(join(home, 'topics'));
  const topicDir = join(home, 'topics', topicId);
  cpSync(topic.dir, topicDir, { recursive: true });

  const tool1: Part = { type: 'tool', id: 't1', name: 'shell', status: 'done', output: 'first attempt out' };
  const text1: Part = { type: 'text', text: 'First text' };
  const tool2: Part = { type: 'tool', id: 't2', name: 'shell', status: 'done', output: 'second attempt out' };
  const text2: Part = { type: 'text', text: 'Second text' };
  const base = {
    id: 'msg_multi', topicId, seq: 1,
    from: { kind: 'member', id: 'ann' }, to: [], replyTo: null, thread: null, attachments: [],
    retryOf: null, note: null, read: [], createdAt: 100,
  };
  writeFileSync(join(topicDir, 'channel.jsonl'), [
    JSON.stringify({ ...base, content: 'First text', parts: [tool1, text1], status: 'failed', turnId: 'codex:attempt-1' }),
    JSON.stringify({ ...base, content: 'First text\n\nSecond text', parts: [tool1, text1, tool2, text2], status: 'completed', turnId: 'codex:attempt-2' }),
  ].join('\n') + '\n');

  const db = new DatabaseSync(join(home, 'hostlet.db'));
  db.exec('PRAGMA user_version = 1;');
  db.close();

  const migrated = await migrateHome({ home, dryRun: false });
  assert.equal(migrated.traceFilesWritten, 2);
  assert.equal(migrated.linesRewritten, 2);
  assert.deepEqual(readTurnTrace(topicDir, 'codex:attempt-1'), [tool1, text1]);
  assert.deepEqual(readTurnTrace(topicDir, 'codex:attempt-2'), [tool2, text2]);

  const reopened = await testHost(home);
  ctx.after(() => reopened.close());
  const detail = await json<Message>(reopened, `/api/topics/${topicId}/messages/msg_multi`);
  assert.deepEqual(detail.parts, [tool1, text1, tool2, text2]);
});

test('migration keeps a complete on-disk trace over shorter legacy SQLite and refuses mutually divergent sources intact', async (ctx) => {
  const toolPart: Part = { type: 'tool', id: 't_keep', name: 'shell', status: 'done', output: 'disk complete out' };
  const thinkingPart: Part = { type: 'thinking', text: 'sqlite unique thinking' };
  const textPart: Part = { type: 'text', text: 'Verified answer' };

  // Case 1: complete readable on-disk trace + shorter stale SQLite trace + legacy channel tool -> keep-disk preserves tool step.
  {
    const seed = await testHost();
    const topic = seed.topics.create({ title: 'Keep complete disk trace' });
    const topicId = topic.id;
    await seed.close(true);

    const home = testDirectory('trace-keep-disk-');
    mkdirSync(join(home, 'topics'));
    const topicDir = join(home, 'topics', topicId);
    cpSync(topic.dir, topicDir, { recursive: true });
    cpSync(join(seed.home, 'hostlet.db'), join(home, 'hostlet.db'));

    const turnId = 'turn_keep_disk';
    writeTurnTrace(topicDir, turnId, [toolPart, textPart]);
    const legacyMsg = {
      id: 'msg_keep_disk', topicId, seq: 1,
      from: { kind: 'member', id: 'ann' }, to: [], replyTo: null, thread: null, attachments: [],
      content: 'Verified answer', parts: [toolPart, textPart], status: 'completed',
      turnId, retryOf: null, note: null, read: [], createdAt: 100,
    };
    writeFileSync(join(topicDir, 'channel.jsonl'), `${JSON.stringify(legacyMsg)}\n`);

    const db = new DatabaseSync(join(home, 'hostlet.db'));
    db.prepare(`
      INSERT INTO a2a_turns (id, topic_id, member_id, status, origin, reply_id, depth, started_at, ended_at, trace)
      VALUES (?, ?, ?, 'completed', 'host', ?, 0, 100, 110, ?)
    `).run(turnId, topicId, 'ann', 'msg_keep_disk', JSON.stringify({ read: [], parts: [textPart] }));
    db.close();

    const migrated = await migrateHome({ home, dryRun: false });
    assert.equal(migrated.traceFilesWritten, 0);
    assert.equal(migrated.linesRewritten, 1);
    assert.deepEqual(readTurnTrace(topicDir, turnId), [toolPart, textPart]);

    const reopened = await testHost(home);
    ctx.after(() => reopened.close());
    const detail = await json<Message>(reopened, `/api/topics/${topicId}/messages/msg_keep_disk`);
    assert.deepEqual(detail.parts, [toolPart, textPart]);
  }

  // Case 2: complementary channel tool + SQLite-only thinking -> refuse preflight leaving channel, SQLite, and traces untouched.
  {
    const seed = await testHost();
    const topic = seed.topics.create({ title: 'Divergent sources' });
    const topicId = topic.id;
    await seed.close(true);

    const home = testDirectory('trace-divergent-');
    mkdirSync(join(home, 'topics'));
    const topicDir = join(home, 'topics', topicId);
    cpSync(topic.dir, topicDir, { recursive: true });
    cpSync(join(seed.home, 'hostlet.db'), join(home, 'hostlet.db'));

    const turnId = 'turn_divergent';
    const channelPath = join(topicDir, 'channel.jsonl');
    const legacyMsg = {
      id: 'msg_divergent', topicId, seq: 1,
      from: { kind: 'member', id: 'ann' }, to: [], replyTo: null, thread: null, attachments: [],
      content: 'Verified answer', parts: [toolPart, textPart], status: 'completed',
      turnId, retryOf: null, note: null, read: [], createdAt: 100,
    };
    const channelBefore = `${JSON.stringify(legacyMsg)}\n`;
    writeFileSync(channelPath, channelBefore);
    const dbTraceBefore = JSON.stringify({ read: [], parts: [thinkingPart, textPart] });

    const db = new DatabaseSync(join(home, 'hostlet.db'));
    db.prepare(`
      INSERT INTO a2a_turns (id, topic_id, member_id, status, origin, reply_id, depth, started_at, ended_at, trace)
      VALUES (?, ?, ?, 'completed', 'host', ?, 0, 100, 110, ?)
    `).run(turnId, topicId, 'ann', 'msg_divergent', dbTraceBefore);
    db.close();

    await assert.rejects(() => migrateHome({ home, dryRun: false }), /cannot be fully covered by any single source/);
    assert.equal(readFileSync(channelPath, 'utf8'), channelBefore);
    assert.equal(readTurnTrace(topicDir, turnId), undefined);
    const verifyDb = new DatabaseSync(join(home, 'hostlet.db'), { readOnly: true });
    const row = verifyDb.prepare('SELECT trace FROM a2a_turns WHERE id = ?').get(turnId) as { trace: string };
    verifyDb.close();
    assert.equal(row.trace, dbTraceBefore);
  }

  // Case 3: plain tool output differences ("Found 3 files" vs "Found 3 artifacts") are NOT historical path rewrites -> refuse intact;
  // actual migrate-artifacts.ts path rewrites (res:topic/top_.../files/ -> artifacts/) are accepted.
  {
    const seed = await testHost();
    const topic = seed.topics.create({ title: 'Plain output divergence' });
    const topicId = topic.id;
    await seed.close(true);

    const home = testDirectory('trace-plain-diff-');
    mkdirSync(join(home, 'topics'));
    const topicDir = join(home, 'topics', topicId);
    cpSync(topic.dir, topicDir, { recursive: true });
    cpSync(join(seed.home, 'hostlet.db'), join(home, 'hostlet.db'));

    const turnId = 'turn_plain_diff';
    const channelPath = join(topicDir, 'channel.jsonl');
    const chTool: Part = { type: 'tool', id: 't_plain', name: 'shell', status: 'done', output: 'Found 3 artifacts' };
    const dbTool: Part = { type: 'tool', id: 't_plain', name: 'shell', status: 'done', output: 'Found 3 files' };
    const channelBefore = `${JSON.stringify({
      id: 'msg_plain', topicId, seq: 1,
      from: { kind: 'member', id: 'ann' }, to: [], replyTo: null, thread: null, attachments: [],
      content: 'Verified answer', parts: [chTool, textPart], status: 'completed',
      turnId, retryOf: null, note: null, read: [], createdAt: 100,
    })}\n`;
    writeFileSync(channelPath, channelBefore);
    const dbTraceBefore = JSON.stringify({ read: [], parts: [dbTool, textPart] });
    const db = new DatabaseSync(join(home, 'hostlet.db'));
    db.prepare(`
      INSERT INTO a2a_turns (id, topic_id, member_id, status, origin, reply_id, depth, started_at, ended_at, trace)
      VALUES (?, ?, ?, 'completed', 'host', ?, 0, 100, 110, ?)
    `).run(turnId, topicId, 'ann', 'msg_plain', dbTraceBefore);
    db.close();

    await assert.rejects(() => migrateHome({ home, dryRun: false }), /cannot be fully covered by any single source/);
    assert.equal(readFileSync(channelPath, 'utf8'), channelBefore);
    assert.equal(readTurnTrace(topicDir, turnId), undefined);
  }

  {
    const seed = await testHost();
    const topic = seed.topics.create({ title: 'Actual artifacts rewrite' });
    const topicId = topic.id;
    await seed.close(true);

    const home = testDirectory('trace-artifacts-rewrite-');
    mkdirSync(join(home, 'topics'));
    const topicDir = join(home, 'topics', topicId);
    cpSync(topic.dir, topicDir, { recursive: true });
    cpSync(join(seed.home, 'hostlet.db'), join(home, 'hostlet.db'));

    const turnId = 'turn_art_rewrite';
    const chTool: Part = { type: 'tool', id: 't_art', name: 'read', status: 'done', output: `res:topic/${topicId}/artifacts/rfc.md` };
    const dbTool: Part = { type: 'tool', id: 't_art', name: 'read', status: 'done', output: `res:topic/${topicId}/files/rfc.md` };
    writeFileSync(join(topicDir, 'channel.jsonl'), `${JSON.stringify({
      id: 'msg_art', topicId, seq: 1,
      from: { kind: 'member', id: 'ann' }, to: [], replyTo: null, thread: null, attachments: [],
      content: 'Verified answer', parts: [chTool, textPart], status: 'completed',
      turnId, retryOf: null, note: null, read: [], createdAt: 100,
    })}\n`);
    const db = new DatabaseSync(join(home, 'hostlet.db'));
    db.prepare(`
      INSERT INTO a2a_turns (id, topic_id, member_id, status, origin, reply_id, depth, started_at, ended_at, trace)
      VALUES (?, ?, ?, 'completed', 'host', ?, 0, 100, 110, ?)
    `).run(turnId, topicId, 'ann', 'msg_art', JSON.stringify({ read: [], parts: [dbTool, textPart] }));
    db.close();

    const migrated = await migrateHome({ home, dryRun: false });
    assert.equal(migrated.traceFilesWritten, 1);
    assert.equal(migrated.linesRewritten, 1);
  }
});

test('append trace writes only changed parts in place, compacts on settle, and keeps an already compact trace untouched', () => {
  const topicDir = testDirectory('trace-append-');
  const turnId = 'turn_append_case';
  const target = traceFilePath(topicDir, turnId)!;
  const thinking: Part = { type: 'thinking', text: 'first thought' };
  const toolRunning: Part = { type: 'tool', id: 't1', name: 'shell', status: 'running', input: 'ls' };
  const toolDone: Part = { ...toolRunning, status: 'done', output: 'ok' };
  const answer: Part = { type: 'text', text: 'answer' };

  startTurnTrace(topicDir, turnId);
  appendTurnTrace(topicDir, turnId, [thinking]);
  assert.deepEqual(readTurnTrace(topicDir, turnId), [thinking]);
  const one = statSync(target);
  assert.equal(readFileSync(target, 'utf8').trimEnd().split('\n').length, 1);

  appendTurnTrace(topicDir, turnId, [thinking]);
  assert.equal(statSync(target).ino, one.ino);
  assert.equal(statSync(target).size, one.size);

  appendTurnTrace(topicDir, turnId, [thinking, toolRunning]);
  const two = statSync(target);
  assert.equal(two.ino, one.ino, 'appending keeps the same file inode');
  assert.ok(two.size > one.size);
  assert.deepEqual(readTurnTrace(topicDir, turnId), [thinking, toolRunning]);
  assert.equal(readFileSync(target, 'utf8').trimEnd().split('\n').length, 2);

  // Already compact and unchanged: settling does not rewrite the file.
  writeTurnTrace(topicDir, turnId, [thinking, toolRunning]);
  const compactNoop = statSync(target);
  assert.equal(compactNoop.ino, two.ino);
  assert.equal(compactNoop.mtimeMs, two.mtimeMs);

  // Replacing a completed tool appends in place (seeding the journal from the compact file).
  appendTurnTrace(topicDir, turnId, [thinking, toolDone]);
  const replaced = statSync(target);
  assert.equal(replaced.ino, two.ino);
  assert.ok(replaced.size > two.size);
  assert.deepEqual(readTurnTrace(topicDir, turnId), [thinking, toolDone]);

  // Truncating an unfinished tail appends a small truncation record instead of rewriting.
  appendTurnTrace(topicDir, turnId, [thinking]);
  assert.equal(statSync(target).ino, two.ino);
  assert.deepEqual(readTurnTrace(topicDir, turnId), [thinking]);

  // Settling compacts a journal that contains updates or truncations into one line per part.
  writeTurnTrace(topicDir, turnId, [thinking, toolDone]);
  const compacted = statSync(target);
  assert.notEqual(compacted.ino, two.ino, 'settling compacts a journal with updates');
  assert.deepEqual(readTurnTrace(topicDir, turnId), [thinking, toolDone]);
  assert.deepEqual(readFileSync(target, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line)), [
    { index: 0, part: thinking },
    { index: 1, part: toolDone },
  ]);

  // Regrowing from a compact file appends only the new tail; settle with identical parts is a no-op.
  appendTurnTrace(topicDir, turnId, [thinking, toolDone, answer]);
  const grown = statSync(target);
  assert.equal(grown.ino, compacted.ino);
  assert.deepEqual(readTurnTrace(topicDir, turnId), [thinking, toolDone, answer]);
  assert.equal(readFileSync(target, 'utf8').trimEnd().split('\n').length, 3);
  writeTurnTrace(topicDir, turnId, [thinking, toolDone, answer]);
  const unchanged = statSync(target);
  assert.equal(unchanged.ino, grown.ino);
  assert.equal(unchanged.mtimeMs, grown.mtimeMs);

  // Starting a new attempt under the same turn id drops the stale trace.
  startTurnTrace(topicDir, turnId);
  assert.equal(existsSync(target), false);
  assert.equal(readTurnTrace(topicDir, turnId), undefined);
});

test('trace reader tolerates an unfinished final line, rejects malformed records, and ignores legacy JSON snapshots', () => {
  const topicDir = testDirectory('trace-read-');
  const parts: Part[] = [{ type: 'text', text: 'one' }, { type: 'tool', id: 't1', name: 'shell', status: 'done', output: 'ok' }];

  writeTurnTrace(topicDir, 'turn_partial', parts);
  appendFileSync(traceFilePath(topicDir, 'turn_partial')!, '{"index":2,"part":{"type":"text"');
  assert.deepEqual(readTurnTrace(topicDir, 'turn_partial'), parts, 'an interrupted final line is ignored');
  const resumedPart: Part = { type: 'text', text: 'two' };
  appendTurnTrace(topicDir, 'turn_partial', [...parts, resumedPart]);
  assert.deepEqual(readTurnTrace(topicDir, 'turn_partial'), [...parts, resumedPart], 'appending after a crash replaces the unfinished tail cleanly');
  assert.equal(existsSync(traceFilePath(topicDir, 'turn_partial')!), true);

  writeTurnTrace(topicDir, 'turn_malformed', parts);
  appendFileSync(traceFilePath(topicDir, 'turn_malformed')!, 'not-json\n');
  assert.equal(readTurnTrace(topicDir, 'turn_malformed'), undefined);

  writeTurnTrace(topicDir, 'turn_skip', parts);
  appendFileSync(traceFilePath(topicDir, 'turn_skip')!, '{"index":9,"part":{"type":"text","text":"gap"}}\n');
  assert.equal(readTurnTrace(topicDir, 'turn_skip'), undefined, 'records may not skip positions');

  const legacyTarget = traceFilePath(topicDir, 'turn_legacy_snapshot')!.replace(/\.jsonl$/, '.json');
  writeFileSync(legacyTarget, JSON.stringify({ turnId: 'turn_legacy_snapshot', parts }));
  assert.equal(readTurnTrace(topicDir, 'turn_legacy_snapshot'), undefined, 'the reader only accepts the JSONL journal format');
});

test('one-off trace converter rewrites legacy JSON snapshots into JSONL journals and is idempotent', () => {
  const home = testDirectory('trace-convert-');
  const topicDir = join(home, 'topics', 'top_convert');
  mkdirSync(join(topicDir, 'traces'), { recursive: true });
  const simple: Part[] = [{ type: 'text', text: 'hello' }, { type: 'tool', id: 't1', name: 'shell', status: 'done', output: 'ok' }];
  const codexId = 'codex:External-Turn';
  const codexParts: Part[] = [{ type: 'thinking', text: 'external thought' }];
  const cleanupParts: Part[] = [{ type: 'text', text: 'already converted' }];
  const legacyPath = (dir: string, turnId: string) => traceFilePath(dir, turnId)!.replace(/\.jsonl$/, '.json');

  writeFileSync(legacyPath(topicDir, 'turn_one'), `${JSON.stringify({ turnId: 'turn_one', parts: simple })}\n`);
  writeFileSync(legacyPath(topicDir, codexId), JSON.stringify({ turnId: codexId, parts: codexParts }));
  // An existing identical target only needs its legacy snapshot removed.
  writeTurnTrace(topicDir, 'turn_clean', cleanupParts);
  writeFileSync(legacyPath(topicDir, 'turn_clean'), JSON.stringify({ turnId: 'turn_clean', parts: cleanupParts }));

  // A conflicting pre-existing target fails preflight before anything is changed.
  const conflictDir = join(home, 'topics', 'top_conflict');
  mkdirSync(join(conflictDir, 'traces'), { recursive: true });
  writeFileSync(legacyPath(conflictDir, 'turn_conflict'), JSON.stringify({ turnId: 'turn_conflict', parts: simple }));
  writeTurnTrace(conflictDir, 'turn_conflict', cleanupParts);
  assert.throws(() => convertTraceFormat(home), /already exists with different content/);
  assert.ok(existsSync(legacyPath(conflictDir, 'turn_conflict')));
  assert.equal(existsSync(traceFilePath(topicDir, 'turn_one')!), false, 'failed preflight converts nothing');
  unlinkSync(legacyPath(conflictDir, 'turn_conflict'));

  const expected = { converted: 2, cleaned: 1, parts: simple.length + codexParts.length + cleanupParts.length };
  const dry = convertTraceFormat(home, { dryRun: true });
  assert.deepEqual(dry, expected);
  assert.ok(existsSync(legacyPath(topicDir, 'turn_one')));
  assert.equal(existsSync(traceFilePath(topicDir, 'turn_one')!), false);

  const applied = convertTraceFormat(home);
  assert.deepEqual(applied, expected);
  for (const turnId of ['turn_one', codexId, 'turn_clean']) {
    assert.equal(existsSync(legacyPath(topicDir, turnId)), false);
  }
  assert.deepEqual(readTurnTrace(topicDir, 'turn_one'), simple);
  assert.deepEqual(readTurnTrace(topicDir, codexId), codexParts);
  assert.deepEqual(readTurnTrace(topicDir, 'turn_clean'), cleanupParts);

  assert.deepEqual(convertTraceFormat(home), { converted: 0, cleaned: 0, parts: 0 });

  // A legacy snapshot whose content points at another turn id is refused.
  writeFileSync(legacyPath(conflictDir, 'turn_conflict'), JSON.stringify({ turnId: 'turn_other', parts: simple }));
  assert.throws(() => convertTraceFormat(home), /does not match turn_conflict\.json|does not match/);
  assert.ok(existsSync(legacyPath(conflictDir, 'turn_conflict')));
});
