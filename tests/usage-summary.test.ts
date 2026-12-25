import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Usage } from '../src/core/types.ts';
import { runSessionMcp, testHost, until } from './helpers.ts';

test('usage groups ended attempts by the host calendar, includes missing fields and uses saved client attribution', async (test) => {
  const previousZone = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  test.after(() => {
    if (previousZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousZone;
  });
  const t = await testHost();
  test.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'plain' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const first = t.topics.create({ title: 'First topic' });
  const second = t.topics.create({ title: 'Second topic' });
  const db = t.host.runtime.get('store').db;
  const session = db.prepare('INSERT INTO sessions (topic_id, member_id, session_id, adapter, updated_at) VALUES (?, ?, ?, ?, ?)');
  // The recorded adapter remains authoritative even after the current member changes clients.
  // Two different topic/member pairs may have an identical string supplied by their respective clients.
  session.run(first.id, ann.id, 'client-session', 'echo', 1);
  session.run(second.id, bob.id, 'client-session', 'plain', 2);
  const bill = db.prepare(`INSERT INTO a2a_turns
    (id, topic_id, member_id, status, origin, reply_id, started_at, ended_at, session_id, model, trace, usage)
    VALUES (?, ?, ?, ?, 'host', ?, ?, ?, ?, ?, ?, ?)`);
  let id = 0;
  function attempt(at: string | null, usage: Usage, {
    topicId = first.id, memberId = ann.id, clientSession = 'client-session', model = 'actual-A', status = 'completed', replyId = 'reply',
  }: { topicId?: string; memberId?: string; clientSession?: string | null; model?: string | null; status?: string; replyId?: string } = {}) {
    bill.run('bill-' + ++id, topicId, memberId, status, replyId, Date.parse('2026-03-08T07:00:00Z'), at && Date.parse(at),
      clientSession, model, JSON.stringify({ parts: [], read: [] }), JSON.stringify(usage));
  }
  attempt('2026-03-08T07:59:59.999Z', { inputTokens: 9999 });
  attempt('2026-03-08T08:00:00Z', { inputTokens: 100, outputTokens: 30, cachedReadTokens: 90, cachedWriteTokens: 0 }, { status: 'failed' });
  attempt('2026-03-08T09:00:00Z', { inputTokens: 900, outputTokens: 10, cachedReadTokens: 90 });
  attempt('2026-03-08T10:10:00Z', { inputTokens: 500, outputTokens: 0 }, { clientSession: 'old-session', model: null, replyId: 'silent' });
  attempt('2026-03-08T11:00:00Z', { cachedReadTokens: 25, cachedWriteTokens: 3 }, { clientSession: null, model: 'actual-B', status: 'interrupted' });
  attempt('2026-03-08T12:00:00Z', { totalTokens: 100000, contextUsed: 999 }, { topicId: second.id, clientSession: 'client-session' });
  attempt('2026-03-09T06:59:59.999Z', { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 },
    { topicId: second.id, memberId: bob.id, status: 'canceled' });
  attempt('2026-03-09T07:00:00Z', { inputTokens: 99999 });
  attempt(null, { inputTokens: 999999 }, { status: 'running' });

  const date = 'from=2026-03-08&to=2026-03-08';
  const entry = t.host.runtime.get('entry');
  const url = t.host.url + '/api/ops/usage';
  const read = async (filters = '') => {
    const reply = await fetch(url + '?' + date + filters);
    assert.equal(reply.status, 200, await reply.clone().text());
    return reply.json();
  };
  const report = await read();
  assert.deepEqual(report.range, {
    from: '2026-03-08', to: '2026-03-08', since: Date.parse('2026-03-08T08:00:00Z'),
    until: Date.parse('2026-03-09T07:00:00Z'), timeZone: 'America/Los_Angeles',
  });
  assert.deepEqual(report.total, {
    turns: 6, inputTokens: 1500, outputTokens: 40, cachedReadTokens: 205, cachedWriteTokens: 3, cacheHitRate: 0.18,
    coverage: { any: 5, inputTokens: 4, outputTokens: 4, cachedReadTokens: 4, cachedWriteTokens: 3, cacheHitRate: 2 },
  });
  assert.deepEqual(report.groups.map(({ id, turns }: { id: string; turns: number }) => [id, turns]), [['', 3], ['echo', 2], ['plain', 1]]);
  assert.deepEqual(report.unrecordedClient, { turns: 3, lastDay: '2026-03-08' });
  assert.deepEqual((await read('&client=echo')).unrecordedClient, { turns: 0, lastDay: null });
  const zero = report.groups[2];
  assert.deepEqual([zero.inputTokens, zero.outputTokens, zero.cachedReadTokens, zero.cachedWriteTokens, zero.cacheHitRate], [0, 0, 0, 0, null]);
  const unknown = (await read('&client=&model=&groupBy=member')).groups[0];
  assert.deepEqual([unknown.id, unknown.label, unknown.turns, unknown.cachedReadTokens], [ann.id, 'Ann', 1, null]);
  assert.deepEqual((await read('&groupBy=topic')).groups.map(({ label }: { label: string }) => label), ['First topic', 'Second topic']);
  assert.equal((await read('&groupBy=day&day=2026-03-08&model=actual-A&memberId=' + ann.id + '&topicId=' + first.id)).groups[0].turns, 2);
  assert.equal((await read('&day=2026-03-09')).total.turns, 0);
  assert.deepEqual((await read('&client=echo&groupBy=model')).groups.map(({ id }: { id: string }) => id), ['actual-A']);
  const cutoff = await read('&before=' + Date.parse('2026-03-08T09:00:00Z'));
  assert.equal(cutoff.total.turns, 1);
  assert.equal(cutoff.total.cachedWriteTokens, 0);
  const window = await read('&after=' + Date.parse('2026-03-08T09:00:00Z') + '&before=' + Date.parse('2026-03-08T11:00:00Z'));
  assert.deepEqual([window.total.turns, window.total.inputTokens, window.total.outputTokens], [2, 1400, 10]);
  assert.equal(window.range.since, Date.parse('2026-03-08T09:00:00Z'));
  assert.equal(window.range.until, Date.parse('2026-03-08T11:00:00Z'));
  const emptyWindow = await read('&after=' + Date.parse('2026-03-09T08:00:00Z'));
  assert.equal(emptyWindow.total.turns, 0);
  assert.equal((await fetch(url + '?' + date + '&after=2000&before=2000')).status, 400);
  assert.equal((await fetch(url + '?' + date + '&after=3000&before=2000')).status, 400);
  assert.equal((await fetch(url + '?' + date + '&scope=subtree')).status, 400);
  assert.equal((await fetch(url + '?' + date + '&scope=subtree&topicId=' + first.id)).status, 400);
  assert.equal((await fetch(url + '?from=2026-02-30&to=2026-03-08')).status, 400);
  assert.equal((await fetch(url + '?from=2026-03-09&to=2026-03-08')).status, 400);
  const filters = { from: '2026-03-08', to: '2026-03-08', client: '', model: '', groupBy: 'member' };
  assert.deepEqual(await entry.invoke('ops.usage', filters), await read('&client=&model=&groupBy=member'));

  const ancestor = t.topics.create({ title: 'Ancestor' });
  t.topics.update(first.id, { parentId: ancestor.id });
  const child = t.topics.create({ title: 'Child', parentId: first.id });
  const grandchild = t.topics.create({ title: 'Grandchild', parentId: child.id });
  for (const [topic, tokens] of [[ancestor, 1000], [child, 40], [grandchild, 60]] as const) {
    attempt('2026-03-08T12:00:00Z', { inputTokens: tokens }, { topicId: topic.id });
  }
  const scope = '&groupBy=topic&scopeTopicId=' + first.id;
  const current = await read(scope);
  assert.deepEqual([current.total.turns, current.total.inputTokens], [4, 1500]);
  assert.deepEqual(current.choices.topic.map(({ id }: { id: string }) => id), [first.id]);
  const subtree = await read(scope + '&scope=subtree');
  assert.deepEqual([subtree.total.turns, subtree.total.inputTokens], [6, 1600]);
  assert.deepEqual(subtree.groups.map(({ id }: { id: string }) => id), [child.id, first.id, grandchild.id]);
  assert.equal((await read(scope + '&scope=subtree&topicId=' + grandchild.id)).total.inputTokens, 60);
  assert.equal((await read(scope + '&scope=subtree&topicId=' + ancestor.id)).total.turns, 0);
  assert.deepEqual(await read(scope + '&scope=all'), await read('&groupBy=topic'));

  // Members can discover and call ops.usage via MCP host_invoke, using @handles and current-topic defaults without UI choices payload.
  const mcpServers = await runSessionMcp(t.host.runtime, { topicId: first.id, member: ann });
  const hostletMcp = mcpServers.find((s) => s.name === 'hostlet')!;
  const callTool = async (name: string, args: unknown = {}) => {
    const res = await fetch(hostletMcp.url!, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...hostletMcp.headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const { result } = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
    return { text: result.content[0]!.text, isError: result.isError === true };
  };
  const opsGroup = await callTool('host_apis', { group: 'ops' });
  assert.equal(opsGroup.isError, false);
  assert.match(opsGroup.text, /ops\.usage/);
  const usageInfo = await callTool('host_api_info', { name: 'ops.usage' });
  assert.equal(usageInfo.isError, false);
  assert.match(usageInfo.text, /GET \/api\/ops\/usage/);
  const selfSubtree = await callTool('host_invoke', {
    name: 'ops.usage',
    args: { from: '2026-03-08', to: '2026-03-08', scope: 'subtree', groupBy: 'topic' },
  });
  assert.equal(selfSubtree.isError, false, selfSubtree.text);
  const selfSubtreeJson = JSON.parse(selfSubtree.text);
  assert.equal('choices' in selfSubtreeJson, false, 'member text output omits console dropdown choices');
  assert.deepEqual([selfSubtreeJson.total.turns, selfSubtreeJson.total.inputTokens], [6, 1600]);
  assert.deepEqual(selfSubtreeJson.groups.map(({ id }: { id: string }) => id), [child.id, first.id, grandchild.id]);
  const selfTopic = await callTool('host_invoke', {
    name: 'ops.usage',
    args: { from: '2026-03-08', to: '2026-03-08', scope: 'topic', memberId: '@ann', groupBy: 'member' },
  });
  assert.equal(selfTopic.isError, false, selfTopic.text);
  const selfTopicJson = JSON.parse(selfTopic.text);
  assert.deepEqual([selfTopicJson.total.turns, selfTopicJson.total.inputTokens], [4, 1500]);
  assert.deepEqual(selfTopicJson.groups.map(({ id, label }: { id: string; label: string }) => [id, label]), [['@ann', 'Ann']]);
  const badSubtree = await callTool('host_invoke', {
    name: 'ops.usage',
    args: { from: '2026-03-08', to: '2026-03-08', topicId: first.id, scope: 'subtree' },
  });
  assert.equal(badSubtree.isError, true);
  assert.match(badSubtree.text, /scopeTopicId/);

  const before = await read();
  const catalog = join(t.home, 'verified-clients.json');
  const exact = { turnId: 'bill-4', topicId: first.id, memberId: ann.id, sessionId: 'old-session', adapter: 'claude' };
  writeFileSync(catalog, JSON.stringify({ recoverable: [
    exact, exact,
    { ...exact, turnId: 'bill-5' },
    { ...exact, turnId: 'bill-3', sessionId: 'client-session' },
    { ...exact, turnId: 'bill-6', topicId: second.id, sessionId: 'client-session' },
    { ...exact, turnId: 'bill-6', topicId: second.id, sessionId: 'client-session', adapter: 'plain' },
  ] }));
  const script = fileURLToPath(new URL('../scripts/import-turn-clients.mjs', import.meta.url));
  const runImport = (...args: string[]) =>
    JSON.parse(execFileSync(process.execPath, [script, join(t.home, 'hostlet.db'), catalog, ...args], { encoding: 'utf8' }));
  const preview = runImport();
  assert.deepEqual([preview.eligible, preview.written, preview.alreadyRecorded], [1, 0, 0]);
  assert.deepEqual(preview.skipped, [{ turnId: 'bill-5', reason: 'identity mismatch' }]);
  assert.deepEqual(preview.conflicts, [
    { turnId: 'bill-6', source: 'catalog' },
    { turnId: 'bill-3', source: 'recorded', existing: 'echo', proposed: 'claude' },
  ]);
  assert.deepEqual(await read(), before);
  assert.equal(runImport('--apply').written, 1);
  const after = await read();
  assert.deepEqual(after.total, before.total);
  assert.equal(after.unrecordedClient.turns, before.unrecordedClient.turns - 1);
  assert.deepEqual(after.groups.filter(({ id }: { id: string }) => id === 'claude').map(({ inputTokens }: { inputTokens: number }) => inputTokens), [500]);
  const repeated = runImport('--apply');
  assert.deepEqual([repeated.eligible, repeated.written, repeated.alreadyRecorded], [0, 0, 1]);
  writeFileSync(catalog, JSON.stringify({ recoverable: [{ ...exact, adapter: 'plain' }] }));
  const conflict = runImport('--apply');
  assert.equal(conflict.written, 0);
  assert.deepEqual(conflict.conflicts, [{ turnId: exact.turnId, source: 'recorded', existing: 'claude', proposed: 'plain' }]);
  assert.deepEqual(await read(), after);

  t.members.remove(bob.id);
  const removed = await read('&groupBy=member&memberId=' + bob.id);
  assert.deepEqual(removed.choices.member.find((member: { id: string }) => member.id === bob.id), { id: bob.id, label: '' });
  assert.deepEqual(removed.groups.map(({ label, turns }: { label: string; turns: number }) => [label, turns]), [['', 1]]);

  // Deleted historical members keep their original IDs and can be drilled into via MCP;
  // non-member dimensions whose raw ID matches a member/owner ID are never rewritten.
  const ownerId = t.members.people()[0]!.id;
  const drillTopic = t.topics.create({ title: 'Historical drill' });
  const former = t.members.save({ name: 'Former', handle: 'former', adapter: 'echo' });
  attempt('2026-03-08T13:00:00Z', { inputTokens: 450, outputTokens: 25 }, {
    topicId: drillTopic.id, memberId: former.id, model: ownerId,
  });
  t.members.remove(former.id);
  const memberGroups = JSON.parse((await callTool('host_invoke', {
    name: 'ops.usage', args: { from: '2026-03-08', to: '2026-03-08', topicId: drillTopic.id, groupBy: 'member' },
  })).text);
  assert.deepEqual(memberGroups.groups.map(({ id, turns, inputTokens, outputTokens }: { id: string; turns: number; inputTokens: number; outputTokens: number }) => [id, turns, inputTokens, outputTokens]), [[former.id, 1, 450, 25]]);
  const drillDeleted = await callTool('host_invoke', {
    name: 'ops.usage', args: { from: '2026-03-08', to: '2026-03-08', topicId: drillTopic.id, memberId: memberGroups.groups[0].id },
  });
  assert.equal(drillDeleted.isError, false, drillDeleted.text);
  const drillDeletedJson = JSON.parse(drillDeleted.text);
  assert.deepEqual([drillDeletedJson.total.turns, drillDeletedJson.total.inputTokens, drillDeletedJson.total.outputTokens], [1, 450, 25]);
  const modelGroups = JSON.parse((await callTool('host_invoke', {
    name: 'ops.usage', args: { from: '2026-03-08', to: '2026-03-08', topicId: drillTopic.id, groupBy: 'model' },
  })).text);
  assert.equal(modelGroups.groups[0].id, ownerId);
  const drillModel = await callTool('host_invoke', {
    name: 'ops.usage', args: { from: '2026-03-08', to: '2026-03-08', topicId: drillTopic.id, model: modelGroups.groups[0].id },
  });
  assert.equal(drillModel.isError, false, drillModel.text);
  assert.deepEqual(JSON.parse(drillModel.text).total.turns, 1);
  const missingHandle = await callTool('host_invoke', {
    name: 'ops.usage', args: { from: '2026-03-08', to: '2026-03-08', memberId: '@missing' },
  });
  assert.equal(missingHandle.isError, true);
  assert.match(missingHandle.text, /没有 @missing/);
});

test('a settled attempt retains the executing client when the member seals and replaces the session', async () => {
  const first = await testHost();
  const member = first.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = first.topics.create({ title: 'Client history', defaultMember: member.id });
  first.say(topic.id, '@ann first attempt');
  await until(() => first.a2a.turns(topic.id)[0]?.status === 'completed', 'first attempt to settle');
  const old = first.a2a.turns(topic.id)[0]!;
  assert.ok(old.sessionId);
  await first.instances.seal(topic.id, member.id);
  assert.equal(first.instances.storedSessionAdapter(topic.id, member.id, old.sessionId), undefined);
  first.members.save({ ...member, adapter: 'plain' });
  first.say(topic.id, '@ann second attempt');
  await until(() => first.a2a.turns(topic.id).filter(turn => turn.status === 'completed').length === 2, 'second attempt to settle');
  const next = first.a2a.turns(topic.id).find(turn => turn.id !== old.id)!;
  assert.notEqual(next.sessionId, old.sessionId);
  await first.close(true);

  const reopened = await testHost(first.home);
  const bills = [...reopened.a2a.settledUsage(0, Number.MAX_SAFE_INTEGER)];
  assert.deepEqual(new Map(bills.map(bill => [bill.id, bill.client])), new Map([[old.id, 'echo'], [next.id, 'plain']]));
  const report = await (await fetch(reopened.host.url + '/api/ops/usage')).json();
  assert.deepEqual(report.groups.map(({ id, turns }: { id: string; turns: number }) => [id, turns]), [['echo', 1], ['plain', 1]]);
  assert.equal(report.unrecordedClient.turns, 0);
  await reopened.close();
});

test('usage batches hold one snapshot and omit diagnostics while fresh usage rereads current bills', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Batch usage' });
  const db = t.host.runtime.get('store').db;
  const at = Date.now();
  const usage = JSON.stringify({ inputTokens: 1, model: 'fallback-model' });
  const trace = JSON.stringify({ read: [], delivered: [], deferred: [], failure: 'session', modelMismatch: 'configured-model' });
  const insert = db.prepare(`INSERT INTO a2a_turns
    (id, topic_id, member_id, status, origin, reply_id, started_at, ended_at, session_id, model, trace, usage)
    VALUES (?, ?, ?, 'completed', 'host', ?, ?, ?, ?, NULL, ?, ?)`);
  t.host.runtime.get('store').tx(() => {
    for (let index = 1; index <= 513; index++) {
      insert.run('bill-' + index, topic.id, member.id, 'reply-' + index, at - 1, at, 'session-' + index, trace, usage);
    }
  });

  const batches = t.a2a.usageBatches(at, at + 1)[Symbol.asyncIterator]();
  const first = await batches.next();
  assert.equal(first.done, false);
  const firstBatch = first.value!;
  assert.ok(firstBatch.length > 0 && firstBatch.length < 513);
  assert.equal(firstBatch[0]!.model, 'fallback-model');
  assert.deepEqual(Object.keys(firstBatch[0]!).sort(), ['client', 'endedAt', 'id', 'memberId', 'model', 'sessionId', 'topicId', 'usage'].sort());

  db.prepare(`UPDATE a2a_turns SET usage = '{"inputTokens":2}' WHERE ended_at = ?`).run(at);
  insert.run('bill-514', topic.id, member.id, 'reply-514', at - 1, at, 'session-514', trace, JSON.stringify({ inputTokens: 1, model: 'fallback-model' }));
  const second = await batches.next();
  assert.equal(second.done, false);
  const rows = [...firstBatch, ...second.value!];
  while (true) {
    const next = await batches.next();
    if (next.done) break;
    rows.push(...next.value);
  }
  assert.equal(rows.length, 513);
  assert.equal(new Set(rows.map((row) => row.id)).size, 513);
  assert.ok(rows.every((row) => row.usage?.inputTokens === 1));
  assert.ok(!rows.some((row) => row.id === 'bill-514'));

  const fresh = await t.host.runtime.get('entry').invoke('ops.usage', { after: at, before: at + 1 }) as {
    total: { turns: number; inputTokens: number };
  };
  assert.equal(fresh.total.turns, 514);
  assert.equal(fresh.total.inputTokens, 1027);
  const settled = [...t.a2a.settledUsage(at, at + 1)];
  const diagnostic = settled.find((row) => row.id === 'bill-1');
  assert.equal(diagnostic?.failure, 'session');
  assert.equal(diagnostic?.modelMismatch, 'configured-model');
});

test('usage batches give way to other work by the time they and their reader hold, not after every batch', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const topic = t.topics.create({ title: 'Slices' });
  const { db, tx } = t.host.runtime.get('store');
  const at = Date.now();
  const insert = db.prepare(`INSERT INTO a2a_turns (id, topic_id, member_id, status, origin, reply_id, started_at, ended_at)
    VALUES (?, ?, 'ann', 'completed', 'host', ?, ?, ?)`);
  tx(() => { for (let index = 0; index < 128 * 5; index++) insert.run('bill-' + index, topic.id, 'reply-' + index, at - 1, at); });

  // Reading a batch takes 3 ms by this clock, and every pass of the event loop spends 15 ms on something else.
  let clock = 0, passes = 0, busy = true;
  const pass = () => { if (busy) { passes++; clock += 15; setImmediate(pass); } };
  test.mock.method(performance, 'now', () => clock);
  test.after(() => { busy = false; });
  const seen: number[] = [];
  setImmediate(pass);
  for await (const batch of t.a2a.usageBatches(at, at + 1)) {
    assert.equal(batch.length, 128);
    seen.push(passes);
    clock += 3;
  }
  busy = false;
  const [, , third, fourth, fifth] = seen;
  assert.deepEqual(seen.slice(0, 3), [seen[0], seen[0], seen[0]], 'three batches fit in one slice');
  assert.ok(fourth! > third!, 'then other work gets its turn');
  assert.equal(fifth, fourth, 'and what that work took is not counted against the next slice');
});

test('the usage panel reads again when its question changes, not when another topic asks the same one', async (test) => {
  const source = readFileSync(new URL('../src/plugins/ops/console/view.mjs', import.meta.url), 'utf8');
  const usageView = new Function(source.split('export default function')[0] + '\nreturn usageView;')();
  const reads: string[] = [], answers: { resolve(data: unknown): void; reject(error: Error): void }[] = [];
  const filters: Record<string, { conds: { type: string; id: string }[]; q: string }> = {};
  const stop = new AbortController();
  test.after(() => stop.abort());
  let shown: { topicId: string; tab: string; key: string } | null = null;
  const view = usageView({
    key: (name: string) => name, vm: () => shown, shown: () => Boolean(shown), signal: stop.signal, render() {}, lang: () => 'en', t: (name: string) => name,
    identity: () => undefined, topicById: () => undefined,
    search: { value: (key: string) => filters[key] ??= { conds: [], q: '' }, clear: (key: string) => { filters[key] = { conds: [], q: '' }; }, pick() {} },
    request: (_method: string, path: string) => {
      reads.push(new URL(path, 'http://host').search);
      return new Promise((resolve, reject) => answers.push({ resolve, reject }));
    },
  });
  const show = (topicId: string | null, tab = 'usage') => { shown = topicId === null ? null : { topicId, tab, key: topicId }; view.update(); };
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  const summary = () => { const { loading, error, empty } = view.models.summary(); return { loading, error, empty }; };
  const report = { groups: [], choices: {}, range: { from: '2026-12-01', to: '2026-12-07', timeZone: 'UTC' } };
  const ready = { loading: false, error: '', empty: true };

  show('one');
  show('two');
  assert.equal(reads.length, 1, 'the read under way answers the next topic too');
  assert.equal(summary().loading, true);
  answers[0]!.resolve(report);
  await settled();
  assert.deepEqual(summary(), ready);
  show('three');
  assert.equal(reads.length, 1);
  assert.deepEqual(summary(), ready, 'the report stays on screen');

  filters.topicFilters!.conds.push({ type: 'topic', id: 'topic' });
  view.actions.filters();
  show('four');
  assert.deepEqual(reads.slice(1).map((search) => new URLSearchParams(search).get('scopeTopicId')), ['three', 'four'], 'a report on the topic follows it');
  answers[1]!.resolve(report);
  await settled();
  assert.equal(summary().loading, true, 'the previous topic does not answer for this one');
  answers[2]!.reject(new Error('offline'));
  await settled();
  assert.equal(summary().error, 'offline');

  filters.topicFilters!.conds.length = 0;
  view.actions.filters();
  answers[3]!.reject(new Error('offline'));
  await settled();
  show('five');
  assert.equal(reads.length, 5, 'a failed read is tried again');
  answers[4]!.resolve(report);
  await settled();
  view.actions.reload();
  assert.equal(reads.length, 6);
  show(null);
  show('five');
  assert.equal(reads.length, 7, 'opening the panel always reads');
});
