import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Events } from '../src/runtime/runtime.ts';
import { JobHistory } from '../src/plugins/background/history.ts';
import { assertExternalWatchCommand } from '../src/plugins/background/watch-guard.ts';
import type { Task } from '../src/plugins/schedule/index.ts';
import { liveProcess } from './fixtures/live-process.ts';
import { captureRegistrations, mention, pauseTurnInput, runSessionMcp, testDirectory, testHost, until, writePluginSettings } from './helpers.ts';
import type { RestartBusyCheck } from '../src/sdk/contracts.ts';

type Host = Awaited<ReturnType<typeof testHost>>;
type JobRow = {
  id: string;
  startedAt: number;
  endedAt?: number;
  messageId?: string;
  checkTaskId?: string;
  [field: string]: unknown;
};

const longCommand = `"${process.execPath}" -e "setTimeout(() => {}, 30000)"`;
const openJobs = (t: Host): { jobId: string; topicId: string; checkTaskId?: string }[] =>
  JSON.parse(readFileSync(join(t.home, 'data', 'background', 'open.json'), 'utf8'));
const checks = (t: Host, topic: string) =>
  t.host.runtime.get('entry').invoke('schedule.tasks', { topic }) as Promise<Task[]>;

async function jobs(t: Host, topicId?: string, history = false): Promise<JobRow[]> {
  const query = new URLSearchParams();
  if (topicId !== undefined) query.set('topic', topicId);
  if (history) query.set('history', 'true');
  const res = await fetch(`${t.host.url}/api/jobs?${query}`);
  assert.equal(res.status, 200);
  return res.json();
}

test('background history records process results, orders jobs, and locates visible completion messages', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'command history' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const background = t.host.runtime.get('background');
  const start = (command: string, note?: string) => background.start({ topicId: topic.id, memberId: ann.id, command, note });
  const file = join(topic.dir, 'background.jsonl');
  assert.equal(existsSync(file), false);

  const older = start(longCommand);
  const command = `"${process.execPath}" -e "console.log(['history', 'output'].join('-')); setTimeout(() => {}, 50)"`;
  const note = 'report back when done';
  const success = start(command, note);
  await until(() => !background.get(success), 'the successful command to finish');
  const failure = start('exit 7');
  await until(() => !background.get(failure), 'the failing command to finish');
  const newer = start(longCommand);

  const before = await jobs(t, topic.id, true);
  assert.deepEqual(before.map(({ id, status }) => [id, status]), [
    [newer, 'running'], [older, 'running'], [failure, 'failed'], [success, 'completed'],
  ]);
  assert.equal(typeof before[0]!.pid, 'number');
  assert.match(String(before[0]!.runningFor), /^\d+s$/);
  assert.equal(before[2]!.code, 7);
  assert.equal(before[2]!.signal, null);
  assert.equal(before[2]!.stopped, false);

  const completed = before[3]!;
  const { startedAt, endedAt, messageId, checkTaskId } = completed;
  assert.ok(endedAt !== undefined && endedAt >= startedAt);
  assert.ok(messageId);
  assert.ok(checkTaskId);
  const base = { id: success, topicId: topic.id, memberId: ann.id, command, note, startedAt, checkEvery: 30, timeout: 240, messageId };
  const scheduled = { ...base, checkTaskId };
  const terminal = { ...scheduled, endedAt, code: 0, signal: null, stopped: false, messageId };
  assert.deepEqual(completed, {
    ...terminal, status: 'completed', durationMs: endedAt - startedAt, address: `chat-${topic.id}/${messageId}`,
  });
  const message = t.messages.get(messageId)!;
  assert.equal(message.topicId, topic.id);
  assert.deepEqual(message.from, { kind: 'member', id: 'background' });
  assert.match(message.content, /history-output/);
  const raw = readFileSync(file, 'utf8');
  assert.doesNotMatch(raw, /history-output/);
  const records = raw.trimEnd().split('\n').map((line) => JSON.parse(line) as JobRow);
  assert.deepEqual(records.filter(({ id }) => id === success), [base, scheduled, terminal]);

  const stop = await fetch(`${t.host.url}/api/jobs/${older}/stop`, { method: 'POST' });
  assert.equal(stop.status, 200);
  await until(() => !background.get(older), 'the stopped command to finish');
  const after = await jobs(t, topic.id, true);
  assert.deepEqual(after.map(({ id, status }) => [id, status]), [
    [newer, 'running'], [older, 'canceled'], [failure, 'failed'], [success, 'completed'],
  ]);
  assert.equal(after[1]!.stopped, true);
  if (process.platform !== 'win32') {
    assert.equal(after[1]!.code, null);
    assert.equal(after[1]!.signal, 'SIGKILL');
  }
  assert.ok(after[1]!.messageId);
  const remaining = openJobs(t);
  assert.deepEqual(remaining.map(({ jobId }) => jobId), [newer]);
  assert.deepEqual((await checks(t, topic.id)).map(({ id }) => id), [remaining[0]!.checkTaskId]);

  const deleted = await fetch(`${t.host.url}/api/messages/${messageId}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  const updated = (await jobs(t, topic.id, true)).find(({ id }) => id === success)!;
  const { address: _address, ...withoutAddress } = completed;
  assert.deepEqual(updated, { ...withoutAddress, messageDeleted: true });
  await t.close();
});

test('job history uses bounded pages, pins live jobs once, and keeps a stable cursor across tied times and new completions', async () => {
  const t = await testHost();
  t.a2a.hold(true);
  const topic = t.topics.create({ title: 'paged job history' });
  const now = Date.now(), file = join(topic.dir, 'background.jsonl');
  const rows = Array.from({ length: 24 }, (_, i) => ({
    id: 'job_' + String(i).padStart(2, '0'), topicId: topic.id, memberId: 'owner', command: 'echo 測試', note: '',
    startedAt: now - 100, endedAt: now, code: 0,
  }));
  writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const entry = t.host.runtime.get('entry');
  const { id: live } = await entry.invoke('instances.job_start', { topicId: topic.id, command: longCommand, service: true }) as { id: string };
  const url = t.host.url + '/api/jobs?topic=' + topic.id;
  const page = async (args: string) => (await (await fetch(url + '&history=true' + args)).json()) as JobRow[];
  const ids = (items: JobRow[]) => items.map((item) => item.id);
  const first = await page('');
  assert.deepEqual(ids(first), [live, ...rows.slice(4).reverse().map((row) => row.id)]);
  assert.deepEqual(ids(await page('&limit=2')), [live, 'job_23', 'job_22']);
  const { id: added } = await entry.invoke('instances.job_start', { topicId: topic.id, command: 'exit 0' }) as { id: string };
  await until(() => !t.host.runtime.get('background').get(added), 'a completion between pages');
  assert.deepEqual(ids(await page('&limit=2&before=job_22')), ['job_21', 'job_20']);
  assert.deepEqual(ids(await page('&limit=5&before=job_02')), ['job_01', 'job_00']);
  assert.deepEqual(await page('&before=job_00'), []);
  assert.deepEqual(await page('&before=removed-job'), []);
  assert.deepEqual(await page('&before=' + live), []);
  for (const args of ['&limit=2', '&history=true&limit=0', '&history=true&limit=101', '&history=true&limit=1.5', '&history=true&before=']) {
    assert.equal((await fetch(url + args)).status, 400, args);
  }
  await entry.invoke('instances.job_stop', { id: live });
  await t.close();
});

test('opening and compacting an existing journal preserves concurrent appends and old records needed for recovery', async () => {
  const file = join(testDirectory('job-history-'), 'background.jsonl');
  const base = { id: 'old', topicId: 'topic', memberId: 'owner', command: 'echo 旧记录', note: '', startedAt: 1 };
  const open = { ...base, id: 'recover', checkTaskId: 'check' };
  writeFileSync(file, [base, open].map((row) => JSON.stringify(row)).join('\n') + '\n');
  const history = new JobHistory(file);
  const loading = history.load();
  const finished = { ...base, id: 'recent', endedAt: Date.now(), code: 0 };
  history.append(finished);
  await loading;
  assert.deepEqual(history.prune(1, 1, (id) => id === open.id), ['old']);
  assert.equal(history.get('old'), undefined);
  const restored = await new JobHistory(file).load();
  assert.deepEqual(restored.get(open.id), open);
  assert.deepEqual(restored.get(finished.id), finished);
});

test('retention compacts finished history by age and count, protects a service, and sweeps untouched topics on configuration changes', async () => {
  const t = await testHost();
  t.a2a.hold(true);
  const topic = t.topics.create({ title: 'history retention' });
  const cold = t.topics.create({ title: 'unopened history' });
  const message = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: 'original report' });
  const now = Date.now(), day = 86_400_000;
  const seed = (where: typeof topic, ages: number[]) => {
    const rows = ages.flatMap((days, i) => {
      const start = { id: 'job_' + i, topicId: where.id, memberId: 'owner', startedAt: now - (days + 1) * day, command: 'exit 0', note: '' };
      return [start, { ...start, endedAt: now - days * day, code: 0, messageId: message.id }];
    });
    const file = join(where.dir, 'background.jsonl');
    writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    return file;
  };
  const file = seed(topic, [1, 2, 3, 40]), otherFile = seed(cold, [4, 40]);
  const raw = (path: string): JobRow[] => readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const entry = t.host.runtime.get('entry');
  const removedPushes: Array<{ scope: string; ids: string[] }> = [];
  t.watchPush('background', (payload) => {
    const change = payload as { op: string; scope: string; ids?: string[] };
    if (change.op === 'remove') removedPushes.push({ scope: change.scope, ids: change.ids ?? [] });
  });
  const { id: service } = await entry.invoke('instances.job_start', { topicId: topic.id, command: longCommand, service: true }) as { id: string };
  async function configure(updates: Record<string, number>) {
    const response = await fetch(t.host.url + '/api/config', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'plugin:background', updates }),
    });
    assert.equal(response.status, 200);
  }
  await configure({ historyMaxJobs: 2 });
  await until(() => raw(otherFile).length === 1 && raw(file).length === 3, 'configuration sweep without opening either topic');
  assert.deepEqual(removedPushes.find((p) => p.scope === topic.id)?.ids.slice().sort(), ['job_2', 'job_3']);
  assert.deepEqual(removedPushes.find((p) => p.scope === cold.id)?.ids, ['job_1']);
  assert.deepEqual(raw(file).map((row) => row.id).sort(), [service, 'job_0', 'job_1'].sort());
  assert.equal(raw(otherFile)[0]!.id, 'job_0');
  assert.equal(t.messages.get(message.id)?.content, 'original report');
  assert.deepEqual((await jobs(t, topic.id, true)).map((row) => row.id), [service, 'job_0', 'job_1']);
  await configure({ historyKeepDays: 1, historyMaxJobs: 0 });
  await until(() => raw(file).length === 1 && raw(otherFile).length === 0, 'shorter retention, including the idle topic');
  assert.equal(raw(file)[0]!.id, service);
  assert.ok(t.host.runtime.get('background').get(service));
  await configure({ historyKeepDays: 0, historyMaxJobs: 1 });
  await entry.invoke('instances.job_stop', { id: service });
  await until(() => !t.host.runtime.get('background').get(service), 'the service to stop');
  const { id: another } = await entry.invoke('instances.job_start', { topicId: topic.id, command: 'exit 0' }) as { id: string };
  await until(() => raw(file).length === 1 && raw(file)[0]?.id === another && raw(file)[0]?.endedAt !== undefined, 'writes enforce the count cap');
  await t.close(true);
  const reopened = await testHost(t.home);
  assert.deepEqual((await jobs(reopened, topic.id, true)).map((row) => row.id), [another]);
  await reopened.close();
});

test('background reports keep shell text literal with inline code or matching fences', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'command formatting' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const background = t.host.runtime.get('background');
  t.a2a.hold(true);
  const report = async (command: string) => {
    const id = background.start({ topicId: topic.id, memberId: ann.id, command });
    await until(() => !background.get(id), 'the command to finish');
    const row = (await jobs(t, topic.id, true)).find((job) => job.id === id)!;
    assert.equal(row.code, 0);
    assert.ok(row.messageId);
    return t.messages.get(row.messageId)!.content;
  };

  assert.match(await report('exit 0'), /^后台任务结束（退出码 0，用时 \d+ 秒）：`exit 0`\n\n没有输出。$/);

  const windows = process.platform === 'win32';
  const script = (windows ? [
    '    rem script comment',
    '  rem line one',
    'rem line two',
    '',
    '  echo # heading',
    'echo - list item',
    'echo ^> quote',
    'echo $var and $x^^2$',
  ] : [
    '    # script comment',
    "  value='line one",
    "line two'",
    '',
    "  cat <<'SCRIPT'",
    '# heading',
    '- list item',
    '> quote',
    '$var and $x^2$',
    'SCRIPT',
  ]).join('\n');
  const multiline = '\n\t\n' + script.replace('comment\n', 'comment\r\n').replace('one\n', 'one\r') + '\n \t\n';
  const reported = await report(multiline);
  assert.match(reported, /^后台任务结束（退出码 0，用时 \d+ 秒）：\n/);
  assert.ok(reported.includes('\n```\n' + script + '\n```\n\n'));
  assert.doesNotMatch(reported, /\r/);

  writeFileSync(join(topic.dir, 'fixture-echo.cjs'), 'for (const line of process.argv.slice(2)) console.log(line);');
  const quote = windows ? '"' : "'";
  const echo = (...lines: string[]) => 'node fixture-echo.cjs ' + lines.map((line) => quote + line + quote).join(' ');
  const tick = echo('`literal`');
  assert.ok((await report(tick)).includes('\n```\n' + tick + '\n```\n\n'));

  const triple = echo('```', '```sh', 'https://example.net/output', 'last line');
  const fenced = await report(triple);
  assert.ok(fenced.includes('\n````\n' + triple + '\n````\n\n'));
  assert.ok(fenced.endsWith('输出（末尾部分）：\n````\n```\n```sh\nhttps://example.net/output\nlast line\n````'));
  await t.close();
});

test('people can query one topic, members can only query their own, and archived history remains readable', async () => {
  const t = await testHost();
  const here = t.topics.create({ title: 'here' });
  const other = t.topics.create({ title: 'other' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const { url, runtime } = t.host;
  const background = runtime.get('background');
  const start = (topicId: string, command: string) => background.start({ topicId, memberId: ann.id, command });
  assert.deepEqual(await jobs(t, here.id, true), []);
  const local = start(here.id, longCommand);
  const remote = start(other.id, longCommand);
  const remoteDone = start(other.id, 'exit 0');
  await until(() => !background.get(remoteDone), 'the other topic’s short command to finish');

  assert.deepEqual((await jobs(t)).map(({ id }) => id), [local, remote]);
  assert.deepEqual((await jobs(t, other.id)).map(({ id }) => id), [remote]);
  assert.deepEqual((await jobs(t, other.id, true)).map(({ id }) => id), [remote, remoteDone]);
  assert.deepEqual((await jobs(t, here.id, true)).map(({ id }) => id), [local]);
  assert.equal((await fetch(`${url}/api/jobs?history=true`)).status, 400);
  assert.equal((await fetch(`${url}/api/jobs?topic=top_missing&history=true`)).status, 404);

  const entry = runtime.get('entry');
  const caller = { member: ann, topicId: here.id };
  const memberJobs = async (args: { history?: boolean } = {}) => JSON.parse(String(await entry.say('instances.jobs', args, caller))) as JobRow[];
  assert.deepEqual((await memberJobs({ history: true })).map(({ id, memberId }) => [id, memberId]), [[local, '@ann']]);
  await assert.rejects(entry.invoke('instances.jobs', { topic: other.id, history: true }, caller), { status: 400 });
  await assert.rejects(entry.invoke('instances.job_stop', { id: remote }, caller), { status: 403 });

  const archived = await fetch(`${url}/api/topics/${here.id}/archive`, { method: 'POST' });
  assert.equal(archived.status, 200);
  await until(() => !background.get(local), 'archiving to stop the local command');
  assert.deepEqual(await jobs(t, here.id), []);
  const [canceled] = await jobs(t, here.id, true);
  assert.equal(canceled?.id, local);
  assert.equal(canceled?.status, 'canceled');
  assert.ok(canceled?.messageId);
  assert.equal(canceled.address, `chat-${here.id}/${canceled.messageId}`);
  assert.deepEqual(t.messages.get(canceled.messageId)!.to, []);
  assert.match(t.messages.get(canceled.messageId)!.content, /^后台任务被停止/);
  assert.deepEqual(await memberJobs(), []);
  assert.deepEqual((await memberJobs({ history: true })).map(({ id, status }) => [id, status]), [[local, 'canceled']]);
  assert.throws(() => start(here.id, 'exit 0'), { status: 409 });

  t.topics.remove(other.id);
  assert.equal((await fetch(`${url}/api/jobs?topic=${other.id}&history=true`)).status, 404);
  await t.close();
});

test('commands and services keep one positioned message and distinguish their caller from the notified member', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const topic = t.topics.create({ title: 'job messages' });
  const actor = t.members.save({ name: 'Operator', handle: 'operator', adapter: 'echo' });
  const caller = { member: actor, topicId: topic.id }, entry = t.host.runtime.get('entry');
  const count = () => t.topics.status.snapshot().operations.find(row => row.path.at(-1) === topic.id)?.values.runningJobs ?? 0;
  for (const service of [false, true]) {
    const { id } = await entry.invoke('instances.job_start', {
      memberId: '@me', command: longCommand, note: 'monitor', service,
    }, caller) as { id: string };
    const [live] = await jobs(t, topic.id);
    assert.ok(live?.messageId);
    const message = t.messages.get(live.messageId)!;
    assert.equal(live.address, `chat-${topic.id}/${message.id}`);
    assert.equal(live.startedBy, actor.id);
    assert.equal(live.memberId, 'owner');
    assert.equal(count(), 1);
    assert.deepEqual(message.to, []);
    const kind = service ? '常驻服务' : '后台命令';
    assert.ok(message.content.startsWith(`@operator 触发了${kind}\n\n备注：monitor\n\n${kind}运行中：\``));
    assert.equal(message.replyTo, null);
    if (service) t.members.save({ ...actor, enabled: false });
    t.messages.publish({ topicId: topic.id, from: { kind: 'system', id: 'fixture' }, content: 'another message takes the next position' });
    await entry.invoke('instances.job_stop', { id });
    await until(() => count() === 0, 'the topic indicator to clear');
    const final = (await jobs(t, topic.id, true)).find(job => job.id === id)!;
    assert.equal(final.messageId, message.id);
    assert.equal(final.address, live.address);
    const result = t.messages.get(message.id)!;
    assert.equal(result.seq, message.seq);
    assert.equal(result.createdAt, message.createdAt);
    assert.deepEqual(result.to, ['owner']);
    assert.ok(result.content.startsWith(`@operator 触发了${kind}\n\n备注：monitor\n\n${service ? '服务已停止' : '后台任务被停止'}（`));
    assert.ok(result.content.includes(longCommand));
    assert.deepEqual(t.inbox(actor.id), []);
  }
  assert.equal(t.messages.page(topic.id).filter(message => message.from.id === 'background').length, 2);
});

test('background cards link only to a positioned public source and keep it when replacing a deleted card', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  t.a2a.hold(true);
  const here = t.topics.create({ title: 'job sources' }), other = t.topics.create({ title: 'elsewhere' });
  const actor = t.members.save({ name: 'Operator', adapter: 'echo' });
  const author = { kind: 'member' as const, id: actor.id };
  const origin = t.messages.publish({ topicId: here.id, from: author, content: 'run this check' });
  const foreign = t.messages.publish({ topicId: other.id, from: author, content: 'other topic' });
  const privateSource = t.messages.publish({ topicId: here.id, from: author, visibility: [actor.id], content: 'private' });
  const deleted = t.messages.publish({ topicId: here.id, from: author, content: 'removed source' });
  t.messages.remove(deleted.id, actor.id);
  const silent = t.messages.openReply({ topicId: here.id, memberId: actor.id, turnId: 'pending', replyTo: origin.id });
  const unpositioned = t.messages.openReply({ topicId: here.id, memberId: actor.id, turnId: 'no_input' });
  const background = t.host.runtime.get('background');
  const start = (startedMessageId: string) => {
    const id = background.start({ topicId: here.id, memberId: actor.id, startedMessageId, command: 'exit 0' });
    return { id, card: t.messages.page(here.id).at(-1)! };
  };
  for (const [source, expected] of [[origin.id, origin.id], [foreign.id, null], [privateSource.id, null], [deleted.id, null], [unpositioned.id, null]] as const) {
    const shown = start(source).card;
    assert.equal(shown.replyTo, null);
    const ref = shown.parts.find((p) => p.type === 'reference');
    assert.equal(ref?.type === 'reference' ? ref.address : null, expected ? 'chat-' + here.id + '/' + expected : null);
  }
  const { id, card } = start(silent.id);
  assert.equal(card.replyTo, null);
  assert.ok(card.parts.some((p) => p.type === 'reference' && p.address.endsWith(origin.id)));
  t.messages.discardReply(silent.id);
  t.messages.remove(card.id, actor.id);
  await until(() => !background.get(id), 'deleted card to be replaced');
  const job = (await jobs(t, here.id, true)).find(row => row.id === id)!;
  assert.notEqual(job.messageId, card.id);
  const replacement = t.messages.get(job.messageId!)!;
  assert.deepEqual([replacement.replyTo, replacement.thread, replacement.to], [null, null, [actor.id]]);
  assert.ok(replacement.parts.some((p) => p.type === 'reference' && p.address.endsWith(origin.id)));
});

test('restart reconciles only open jobs, reports in the original thread, and wakes the recipient', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'restart history' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const background = t.host.runtime.get('background');
  const start = (command: string) => background.start({ topicId: topic.id, memberId: ann.id, command });
  const completed = start('exit 0');
  await until(() => !background.get(completed), 'the short command to finish before the restart');
  const [result] = await jobs(t, topic.id, true);
  const thread = t.messages.publish({
    topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: 'command thread', threadable: true,
  });
  const interrupted = background.start({ topicId: topic.id, memberId: ann.id, thread: thread.id, command: longCommand, note: 'restart fixture' });
  const { id: serviceId } = await t.host.runtime.get('entry').invoke('instances.job_start', {
    topicId: topic.id, memberId: ann.id, command: longCommand, note: 'preview service', service: true,
  }) as { id: string };
  const running = (await jobs(t)).find(({ id }) => id === interrupted)!;
  const serviceMessage = (await jobs(t)).find(({ id }) => id === serviceId)!.messageId;
  const later = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: 'later activity' });
  assert.ok(running.checkTaskId);
  assert.deepEqual(openJobs(t), [
    { jobId: interrupted, topicId: topic.id, checkTaskId: running.checkTaskId },
    { jobId: serviceId, topicId: topic.id },
  ]);
  const unrelated = t.topics.create({ title: 'history outside the open list' });
  const oldFile = join(unrelated.dir, 'background.jsonl');
  const oldRow = JSON.stringify({ id: 'job_before_open_list', startedAt: 1, memberId: ann.id, topicId: unrelated.id, command: 'exit 0', note: '' }) + '\n';
  writeFileSync(oldFile, oldRow);
  await t.close(true);

  const next = await testHost(t.home);
  assert.deepEqual(await jobs(next), []);
  const history = await jobs(next, topic.id, true);
  assert.equal(history.length, 3);
  const recovered = history.find(({ id }) => id === interrupted)!;
  assert.equal(recovered.status, 'failed');
  assert.equal(recovered.error, '宿主重启，命令中断');
  assert.equal(recovered.checkTaskId, running.checkTaskId);
  assert.ok(recovered.endedAt !== undefined && recovered.endedAt >= running.startedAt);
  assert.ok(recovered.messageId);
  assert.equal(recovered.messageId, running.messageId);
  const report = next.messages.get(recovered.messageId)!;
  assert.equal(report.thread, thread.id);
  assert.deepEqual(report.to, []);
  assert.match(report.content, /^备注：restart fixture\n\n后台任务中断（宿主重启，用时 \d+ 秒）：/);
  const service = history.find(({ id }) => id === serviceId)!;
  assert.equal(service.service, true);
  assert.equal(service.status, 'failed');
  assert.ok(service.endedAt !== undefined);
  assert.ok(service.messageId);
  assert.equal(service.messageId, serviceMessage);
  const serviceReport = next.messages.get(service.messageId)!;
  assert.deepEqual(serviceReport.to, []);
  assert.match(serviceReport.content, /^@me 触发了常驻服务\n\n备注：preview service\n\n服务已停止（宿主重启，用时 \d+ 秒）：/);
  assert.match(serviceReport.content, /原命令再次调用 `job_start`/);
  const notices = next.messages.page(topic.id).filter(m => m.from.id === 'background' && m.seq! > later.seq!);
  assert.equal(notices.length, 2);
  for (const [job, card, title] of [[recovered, report, '后台任务中断'], [service, serviceReport, '服务已停止']] as const) {
    const notice = notices.find(m => m.content.includes(job.id))!;
    assert.deepEqual([notice.thread, notice.replyTo, notice.to], [card.thread, card.thread ? card.id : null, [ann.id]]);
    const seconds = Math.round((job.endedAt! - job.startedAt) / 1000);
    assert.equal(notice.content, `@ann ${title}（宿主重启，用时 ${seconds} 秒） · [${job.id}](#chat-${topic.id}/${card.id})`);
    assert.equal(job.address, `chat-${topic.id}/${card.id}`);
    await until(() => next.messages.page(topic.id).some(({ from, read, status }) =>
      from.id === ann.id && read?.includes(notice.id) && status === 'completed'), 'the recipient to read the new notice', 6000);
  }
  assert.deepEqual(openJobs(next), []);
  assert.deepEqual(await checks(next, topic.id), []);
  assert.equal(readFileSync(oldFile, 'utf8'), oldRow);
  await next.host.runtime.get('entry').invoke('instances.job_check', { jobId: interrupted });
  assert.equal(next.messages.page(topic.id).filter(m => m.from.id === 'background' && m.seq! > later.seq!).length, 2);
  assert.deepEqual(history.find(({ id }) => id === completed), result);
  await next.close();
});

test('restart replaces a deleted job card once and leaves archived topics silent', async (test) => {
  const t = await testHost();
  const here = t.topics.create({ title: 'removed card' });
  const closed = t.topics.create({ title: 'archived during downtime' });
  const floor = t.say(here.id, 'source floor').message;
  const background = t.host.runtime.get('background');
  const id = background.start({ topicId: here.id, memberId: 'owner', fromThread: floor.id, command: longCommand, note: 'work in progress' });
  const original = t.messages.page(here.id).at(-1)!;
  t.messages.remove(original.id, 'owner');
  background.start({ topicId: closed.id, memberId: 'owner', command: longCommand });
  test.after(() => t.close());
  const entry = t.host.runtime.get('entry');
  await until(() => openJobs(t).every(j => j.checkTaskId), 'the check registrations');
  await entry.invoke('host.plugin_switch', { name: 'background', action: 'disable' });
  t.topics.archive(closed.id);
  await entry.invoke('host.plugin_switch', { name: 'background', action: 'enable' });
  const replacements = t.messages.page(here.id).filter(m => m.from.id === 'background');
  assert.equal(replacements.length, 1);
  const replacement = replacements[0]!;
  assert.notEqual(replacement.id, original.id);
  assert.deepEqual([replacement.thread, replacement.to], [null, ['owner']]);
  assert.ok(replacement.parts.some(p => p.type === 'reference' && p.address === `chat-${here.id}/${floor.id}`));
  for (const text of ['@me', id, longCommand, 'work in progress', '后台任务中断（宿主重启，用时']) assert.ok(replacement.content.includes(text), text);
  assert.equal((await jobs(t, here.id, true))[0]!.messageId, replacement.id);
  const archived = t.messages.page(closed.id);
  assert.equal(archived.length, 1);
  assert.match(archived[0]!.content, /后台任务中断（宿主重启，用时/);
  assert.deepEqual(archived[0]!.to, []);
  assert.deepEqual(openJobs(t), []);
});

const busyLines = async ({ registered }: { registered: Map<string, unknown[]> }) =>
  (await Promise.all([...registered.values()].flat().map((check) => (check as RestartBusyCheck)()))).flat().filter(Boolean);

test('a service skips checks and the restart wait list, and stops through the normal job operation', async () => {
  const t = await testHost();
  const busyChecks = await captureRegistrations(t.host.runtime, 'restart', 'registerBusy');
  const topic = t.topics.create({ title: 'temporary service' });
  const { runtime } = t.host;
  const entry = runtime.get('entry');
  const start = (options: { service: boolean; checkEvery?: number; timeout?: number }) =>
    fetch(t.host.url + '/api/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topicId: topic.id, command: longCommand, ...options }),
    });
  for (const setting of [{ checkEvery: 1 }, { timeout: 0 }]) {
    const invalid = await start({ service: true, ...setting });
    assert.equal(invalid.status, 400);
    assert.match((await invalid.json()).error, /常驻服务不能同时设置/);
  }
  assert.deepEqual(await jobs(t, topic.id, true), []);

  const started = await start({ service: true });
  assert.equal(started.status, 200);
  const { id } = await started.json() as { id: string };
  const [row] = await jobs(t, topic.id);
  assert.equal(row?.id, id);
  assert.equal(row?.service, true);
  assert.equal(row?.checkEvery, undefined);
  assert.equal(row?.timeout, undefined);
  assert.deepEqual(openJobs(t), [{ jobId: id, topicId: topic.id }]);
  assert.deepEqual(await checks(t, topic.id), []);
  await entry.invoke('instances.job_check', { jobId: id });
  assert.deepEqual(t.messages.page(topic.id).map(message => [message.id, message.to]), [[row.messageId, []]]);

  const task = await start({ service: false, checkEvery: 1 });
  assert.equal(task.status, 200);
  const { id: taskId } = await task.json() as { id: string };
  const busy = await busyLines(busyChecks);
  assert.equal(busy.length, 1);
  assert.ok(busy[0]?.includes(`?job=${taskId})`));
  assert.deepEqual((await checks(t, topic.id)).map(({ args }) => args?.jobId), [taskId]);

  await entry.invoke('instances.job_stop', { id });
  await until(() => !openJobs(t).some(({ jobId }) => jobId === id), 'the service to leave the open list');
  const stopped = (await jobs(t, topic.id, true)).find((job) => job.id === id)!;
  assert.deepEqual([stopped.status, stopped.service, stopped.stopped], ['canceled', true, true]);
  assert.match(t.messages.get(stopped.messageId!)!.content, /\n\n服务已停止（/);
  await t.close();
});

test('a service that exits by itself reports failure even with exit code zero', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'service exit' });
  const { runtime } = t.host;
  const entry = runtime.get('entry');
  const command = `"${process.execPath}" -e "console.log('preview ended'); setTimeout(() => {}, 50)"`;
  const { id } = await entry.invoke('instances.job_start', { topicId: topic.id, command, service: true }) as { id: string };
  await until(() => openJobs(t).length === 0, 'the service to finish');
  const [row] = await jobs(t, topic.id, true);
  assert.deepEqual([row?.id, row?.status, row?.service, row?.code], [id, 'failed', true, 0]);
  const report = t.messages.get(row!.messageId!)!.content;
  assert.match(report, /^@me 触发了常驻服务\n\n服务意外退出（退出码 0，/);
  assert.match(report, /输出（末尾部分）：\n```\npreview ended\n```$/);
  await t.close();
});

test('readiness waits for a usable HTTP service and wakes the recipient again on the same message when stopped', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const topic = t.topics.create({ title: 'delayed HTTP startup' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const entry = t.host.runtime.get('entry');
  const events: { status: string; readyAt?: number }[] = [];
  let legacyEvents = 0;
  t.watchPush('background', (payload) => {
    const change = payload as { op: string; scope: string; items?: { status: string; readyAt?: number }[] };
    if (change.op === 'upsert' && change.scope === topic.id) events.push(...(change.items ?? []));
  });
  t.watchPush('background.changed', () => void legacyEvents++);
  const file = (name: string) => join(topic.dir, name);
  writeFileSync(file('server.cjs'), `
    const fs = require('node:fs'), http = require('node:http');
    const server = http.createServer((req, res) => {
      res.statusCode = fs.existsSync('initialized') ? 200 : 503;
      res.end('preview');
    });
    server.listen(0, '127.0.0.1', () => fs.writeFileSync('port', String(server.address().port)));
  `);
  writeFileSync(file('probe.cjs'), `
    const fs = require('node:fs');
    if (!fs.existsSync('port')) process.exit(1);
    fetch('http://127.0.0.1:' + fs.readFileSync('port', 'utf8')).then(r => {
      fs.appendFileSync('attempts', r.status + '\\n');
      process.exit(r.ok ? 0 : 1);
    }).catch(() => process.exit(1));
  `);
  const result = await entry.invoke('instances.job_start', {
    topicId: topic.id, memberId: ann.id, service: true, command: 'node server.cjs', readyCommand: 'node probe.cjs',
  }) as { id: string; status: string };
  assert.equal(result.status, 'starting');
  const [start] = await jobs(t, topic.id);
  assert.equal(start!.status, 'starting');
  assert.equal(start!.readyAt, undefined);
  assert.equal(start!.readyTimeout, 60);
  const initial = t.messages.get(start!.messageId!)!;
  assert.match(initial.content, /常驻服务启动中/);
  assert.deepEqual(initial.to, []);
  await until(() => existsSync(file('attempts')), 'a live HTTP listener to respond before initialization');
  assert.match(readFileSync(file('attempts'), 'utf8'), /^(503\n)+$/);
  assert.deepEqual(t.inbox(ann.id), []);
  writeFileSync(file('initialized'), '');
  const reads = () => t.messages.page(topic.id).filter(m => m.from.id === ann.id && m.status === 'completed' && m.read?.includes(initial.id)).length;
  await until(() => reads() === 1, 'first member turn to read the ready revision');
  const [ready] = await jobs(t, topic.id);
  assert.equal(ready!.status, 'running');
  assert.equal(ready!.messageId, initial.id);
  assert.ok(typeof ready!.readyAt === 'number' && ready!.readyAt >= start!.startedAt);
  assert.deepEqual(t.messages.get(initial.id)!.to, [ann.id]);
  assert.match(t.messages.get(initial.id)!.content, /常驻服务运行中（已就绪，启动用时/);
  assert.equal((await fetch('http://127.0.0.1:' + readFileSync(file('port'), 'utf8'))).status, 200);
  await entry.invoke('instances.job_stop', { id: result.id });
  await until(() => reads() === 2, 'second member turn to read the terminal revision');
  const [end] = await jobs(t, topic.id, true);
  assert.deepEqual([end!.status, end!.readyAt, end!.address], ['canceled', ready!.readyAt, start!.address]);
  const final = t.messages.get(initial.id)!;
  assert.deepEqual([final.seq, final.createdAt, final.to], [initial.seq, initial.createdAt, [ann.id]]);
  assert.match(final.content, /服务已停止/);
  assert.equal(t.messages.page(topic.id).filter(m => m.from.id === 'background').length, 1);
  assert.deepEqual(events.map(e => [e.status, e.readyAt]), [['starting', undefined], ['running', ready!.readyAt], ['canceled', ready!.readyAt]]);
  assert.equal(legacyEvents, 0, 'legacy background.changed signal is no longer emitted');
});

test('readiness accepts split stdout or stderr text and cancels the competing probe tree', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const topic = t.topics.create({ title: 'output readiness' }), entry = t.host.runtime.get('entry');
  writeFileSync(join(topic.dir, 'probe.cjs'), `
    const fs = require('node:fs');
    fs.writeFileSync(process.argv[2], String(process.pid));
    setInterval(() => {}, 1000);
  `);
  writeFileSync(join(topic.dir, 'serve.cjs'), `
    const fs = require('node:fs'), name = process.argv[2], out = process[name];
    const timer = setInterval(() => {
      if (!fs.existsSync(name)) return;
      clearInterval(timer);
      out.write('list');
      setTimeout(() => out.write('ening:4096'), 30);
    }, 10);
    setInterval(() => {}, 1000);
  `);
  for (const stream of ['stdout', 'stderr']) {
    const { id } = await entry.invoke('instances.job_start', {
      topicId: topic.id, command: 'node serve.cjs ' + stream, service: true,
      readyCommand: 'node probe.cjs ' + stream, readyPattern: 'listening:',
    }) as { id: string };
    const [row] = await jobs(t, topic.id);
    const card = row!.messageId!;
    await until(() => t.messages.get(card)!.content.includes('已就绪'), 'a split, unterminated banner on ' + stream);
    assert.match(t.messages.get(card)!.content, /listening:4096/);
    const pid = Number(readFileSync(join(topic.dir, stream), 'utf8'));
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'competing probe to exit');
    await entry.invoke('instances.job_stop', { id });
    await until(() => !t.host.runtime.get('background').get(id), 'ready service to stop');
  }
});

test('readiness retries a bounded probe serially and retires the poller after success', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const topic = t.topics.create({ title: 'probe timeout' }), entry = t.host.runtime.get('entry');
  writeFileSync(join(topic.dir, 'probe.cjs'), `
    const fs = require('node:fs');
    if (!fs.existsSync('pid')) {
      fs.writeFileSync('pid', String(process.pid));
      setInterval(() => {}, 1000);
    } else {
      try { process.kill(Number(fs.readFileSync('pid')), 0); fs.writeFileSync('overlap', ''); process.exit(1); }
      catch { fs.appendFileSync('success', '1'); }
    }
  `);
  const { id } = await entry.invoke('instances.job_start', {
    topicId: topic.id, command: longCommand, service: true, readyCommand: 'node probe.cjs', readyTimeout: 15,
  }) as { id: string };
  const mid = t.messages.page(topic.id).at(-1)!.id;
  await until(() => t.messages.get(mid)!.content.includes('已就绪'), 'a fresh probe after a hanging probe is killed');
  assert.equal(existsSync(join(topic.dir, 'overlap')), false);
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(readFileSync(join(topic.dir, 'success'), 'utf8'), '1');
  await entry.invoke('instances.job_stop', { id });
});

test('readiness rejects invalid options before spawn and distinguishes early exit, deadline and deliberate stop', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const topic = t.topics.create({ title: 'startup failures' }), entry = t.host.runtime.get('entry');
  for (const options of [
    { readyCommand: 'exit 0' }, { readyPattern: 'ok' }, { readyTimeout: 1 }, { service: true, readyTimeout: 1 },
    { service: true, readyCommand: '  ' }, { service: true, readyPattern: '' }, { service: true, readyPattern: 'ok', readyTimeout: 0 },
  ]) {
    const res = await fetch(t.host.url + '/api/jobs', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topicId: topic.id, command: longCommand, ...options }) });
    assert.equal(res.status, 400, JSON.stringify(options));
  }
  assert.deepEqual(await jobs(t, topic.id, true), []);
  const run = async (command: string, readyTimeout: number) => {
    const { id } = await entry.invoke('instances.job_start', {
      topicId: topic.id, service: true, command, readyPattern: 'initialized', readyTimeout,
    }) as { id: string };
    const card = t.messages.page(topic.id).at(-1)!;
    return { id, card };
  };
  for (const [command, seconds, title, status] of [
    ['node -e "console.error(123)"', 20, '服务启动失败', 'failed'],
    [longCommand, 1, '服务启动超时', 'failed'],
    [longCommand, 20, '服务已停止', 'canceled'],
  ] as const) {
    const { id, card } = await run(command, seconds);
    if (status === 'canceled') await entry.invoke('instances.job_stop', { id });
    await until(() => !t.host.runtime.get('background').get(id), 'startup to finish');
    const [record] = await jobs(t, topic.id, true);
    assert.deepEqual([record!.status, record!.readyAt, record!.messageId], [status, undefined, card.id]);
    const result = t.messages.get(card.id)!;
    assert.ok(result.content.includes(title));
    assert.deepEqual(result.to, ['owner']);
    if (seconds === 1) assert.equal(record!.timedOut, true);
    if (record!.code === 0) assert.match(result.content, /输出（末尾部分）：\n```\n123\n```/);
  }
});

test('readiness restart reconciliation distinguishes startup from a ready service and releases the pending probe', async (test) => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'restart during startup' });
  const entry = t.host.runtime.get('entry');
  const pidFile = join(topic.dir, 'probe-pid');
  writeFileSync(join(topic.dir, 'pending.cjs'), "require('node:fs').writeFileSync('probe-pid', String(process.pid)); setInterval(() => {}, 1000);");
  const start = (readyCommand: string) => entry.invoke('instances.job_start', {
    topicId: topic.id, service: true, command: longCommand, readyCommand,
  }) as Promise<{ id: string }>;
  const pending = await start('node pending.cjs');
  const ready = await start('exit 0');
  await until(() => existsSync(pidFile) && t.messages.page(topic.id).some(m => m.content.includes('已就绪')), 'pending probe and ready service');
  const live = await jobs(t, topic.id);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  await t.close(true);
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'probe to exit with the host');
  const next = await testHost(t.home);
  test.after(() => next.close());
  assert.deepEqual(await jobs(next, topic.id), []);
  const history = await jobs(next, topic.id, true);
  for (const [id, title] of [[pending.id, '服务启动中断'], [ready.id, '服务已停止']] as const) {
    const before = live.find(j => j.id === id)!;
    const after = history.find(j => j.id === id)!;
    assert.deepEqual([after.status, after.messageId, after.readyAt], ['failed', before.messageId, before.readyAt]);
    assert.equal(typeof after.readyAt, id === ready.id ? 'number' : 'undefined');
    const card = next.messages.get(after.messageId!)!;
    assert.ok(card.content.includes(`${title}（宿主重启，用时`));
    assert.deepEqual(card.to, id === ready.id ? ['owner'] : []);
    const notices = next.messages.page(topic.id).filter(m => m.from.id === 'background' && m.content.includes(id));
    assert.equal(notices.length, 1);
    assert.ok(notices[0]!.content.startsWith(`@me ${title}（宿主重启，用时`));
    assert.deepEqual(notices[0]!.to, ['owner']);
  }
  assert.deepEqual(openJobs(next), []);
});

test('a recurring check refreshes job progress silently and reports the timeout on the original card', async ({ mock }) => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'scheduled checks' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const { runtime } = t.host;
  const entry = runtime.get('entry');
  const background = runtime.get('background');
  const changes: { op: string; scope: string; items?: Record<string, unknown>[] }[] = [];
  t.watchPush('background', (payload) => changes.push(payload as typeof changes[number]));
  t.a2a.hold(true);
  writePluginSettings(t.home, 'background', { checkEvery: 1, timeout: 0 });
  const thread = t.messages.publish({
    topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: 'build', threadable: true,
  });
  const command = `"${process.execPath}" -e "console.log('tail-123'); setTimeout(() => {}, 30000)"`;
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  try {
    const jobId = background.start({ topicId: topic.id, memberId: ann.id, thread: thread.id, command, note: 'check the build' });
    const job = background.get(jobId)!;
    const [start] = await jobs(t, topic.id);
    const initial = structuredClone(t.messages.page(topic.id));
    const card = initial.find(({ id }) => id === start?.messageId);
    assert.equal(card?.thread, thread.id);
    assert.deepEqual(card?.to, []);
    const { checkTaskId: _checkTaskId, ...startRow } = start!;
    assert.deepEqual(changes, [{ op: 'upsert', scope: topic.id, items: [startRow] }]);
    const [task] = await checks(t, topic.id);
    assert.equal(task?.op, 'instances.job_check');
    assert.deepEqual(task?.args, { jobId });
    assert.deepEqual(task?.when, { kind: 'every', from: job.startedAt, minutes: 1 });
    assert.equal(task?.about, command.slice(0, 60) + '…');
    assert.deepEqual(openJobs(t), [{ jobId, topicId: topic.id, checkTaskId: task.id }]);
    await assert.rejects(entry.invoke('instances.job_check', { jobId }, { member: ann, topicId: topic.id }), { status: 403 });
    assert.equal(runtime.get('tools').servers().some(({ tools }) => tools.some(({ name }) => name === 'job_check')), false);
    if (!job.output.includes('tail-123')) await once(job.child!.proc.stdout!, 'data');
    for (let n = 1; n <= 2; n++) {
      mock.timers.tick(60_000);
      await checks(t, topic.id);
      assert.equal(changes.length, n + 1);
      assert.deepEqual(t.messages.page(topic.id), initial);
      assert.deepEqual(t.inbox(ann.id), []);
      const [row] = await jobs(t, topic.id);
      assert.equal(row?.runningFor, `${60 * n}s`);
      assert.deepEqual(changes.at(-1), { op: 'upsert', scope: topic.id, items: [row] });
    }
    const limited = await entry.invoke('instances.job_start', {
      topicId: topic.id, memberId: ann.id, command: longCommand, checkEvery: 30, timeout: 1,
    }) as { id: string };
    const limitedTask = (await checks(t, topic.id)).find(({ args }) => args?.jobId === limited.id)!;
    assert.equal(limitedTask.when.kind === 'every' && limitedTask.when.minutes, 1);
    const child = background.get(limited.id)!.child!;
    const limitedStart = (await jobs(t, topic.id)).find(({ id }) => id === limited.id);
    assert.ok(limitedStart?.messageId);
    mock.timers.tick(60_000);
    // The scheduler reached the deadline. Let process exit, pipe draining and HTTP use real timers.
    const deadline = Date.now();
    mock.timers.reset();
    mock.timers.enable({ apis: ['Date'], now: deadline });
    await child.exited;
    await until(() => openJobs(t).every(({ jobId }) => jobId !== limited.id), 'the timed-out job to settle');
    const row = (await jobs(t, topic.id, true)).find(({ id }) => id === limited.id)!;
    assert.equal(row.checkEvery, 30);
    assert.equal(row.timeout, 1);
    assert.equal(row.status, 'failed');
    assert.equal(row.timedOut, true);
    assert.equal(row.messageId, limitedStart.messageId);
    const report = t.messages.get(row.messageId!)!;
    assert.match(report.content, /^@me 触发了后台命令\n\n后台任务超时/);
    assert.deepEqual(report.to, [ann.id]);
    assert.deepEqual((await checks(t, topic.id)).map(({ id }) => id), [task.id]);
    assert.deepEqual(openJobs(t).map(({ jobId }) => jobId), [jobId]);
  } finally {
    mock.timers.reset();
    await t.close();
  }
});

test('a job starts and stops with schedule disabled', async () => {
  const t = await testHost();
  const { runtime } = t.host;
  await runtime.disable('schedule');
  const topic = t.topics.create({ title: 'without a scheduler' });
  const entry = runtime.get('entry');
  const background = runtime.get('background');
  const { id } = await entry.invoke('instances.job_start', {
    topicId: topic.id, command: longCommand, timeout: 1,
  }) as { id: string };
  assert.ok(background.get(id));
  assert.deepEqual(openJobs(t), [{ jobId: id, topicId: topic.id }]);
  await entry.invoke('instances.job_stop', { id });
  await until(() => openJobs(t).length === 0, 'the stopped job to leave the open list');
  const [row] = await jobs(t, topic.id, true);
  assert.equal(row?.status, 'canceled');
  assert.equal(row?.checkTaskId, undefined);
  await t.close();
});

test('background changes reach SSE and disabling the plugin withdraws its registrations', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'background events' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const { url, runtime } = t.host;
  const stream = await fetch(`${url}/api/events`, { signal: AbortSignal.timeout(10000) });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  try {
    const frame = (payload: object) => `event: background\ndata: ${JSON.stringify(payload)}\n\n`;
    let events = '';
    const readUntil = async (match: string | RegExp) => {
      while (typeof match === 'string' ? !events.includes(match) : !match.test(events)) {
        const next = await reader.read();
        assert.equal(next.done, false);
        events += next.value;
      }
    };
    const run = async () => {
      const background = runtime.get('background');
      const jobId = background.start({ topicId: topic.id, memberId: ann.id, command: 'exit 0' });
      const startedPattern = new RegExp(`event: background\\ndata: \\{"op":"upsert","scope":"${topic.id}","items":\\[\\{[^\\n]*"id":"${jobId}"[^\\n]*"status":"running"[^\\n]*\\}\\]\\}\\n\\n`);
      await readUntil(startedPattern);
      const startedIndex = events.search(startedPattern);
      await until(() => !background.get(jobId), 'the command to finish');
      const result = (await jobs(t, topic.id, true)).find(({ id }) => id === jobId)!;
      assert.ok(result.messageId);
      const finished = frame({ op: 'upsert', scope: topic.id, items: [result] });
      await readUntil(finished);
      assert.ok(startedIndex >= 0 && startedIndex < events.indexOf(finished));
      assert.doesNotMatch(events, /event: background\.changed/);
      return result;
    };

    const result = await run();
    const toggle = (action: 'disable' | 'enable') => fetch(`${url}/api/plugins/background/switch`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }),
    });
    assert.equal((await toggle('disable')).status, 200);
    assert.equal((await fetch(`${url}/api/jobs`)).status, 404);
    assert.equal((await fetch(`${url}/api/jobs?topic=${topic.id}&history=true`)).status, 404);
    assert.equal((await fetch(`${url}/api/jobs/${result.id}/stop`, { method: 'POST' })).status, 404);
    assert.equal(runtime.has('background'), false);
    assert.equal(runtime.get('tools').servers().find(({ server }) => server === 'hostlet')?.tools.some((t) => t.name === 'job_start'), false);

    assert.equal((await toggle('enable')).status, 200);
    assert.deepEqual(await jobs(t, topic.id, true), [result]);
    await run();
  } finally {
    await reader.cancel();
  }
  await t.close();
});

test('a background job and its stop action settle even when a detached descendant keeps stdio open', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'detached stdio job' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const script = join(topic.dir, 'spawn-detached.mjs');
  writeFileSync(script, [
    "import { spawn } from 'node:child_process';",
    "import { writeFileSync } from 'node:fs';",
    'const [pidFile] = process.argv.slice(2);',
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', pidFile], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });",
    'writeFileSync(pidFile, String(child.pid));',
    'child.unref();',
    "console.log('leader-exited');",
  ].join('\n'));
  const pidFiles: string[] = [];
  const reapAll = () => {
    for (const file of pidFiles) {
      if (!existsSync(file)) continue;
      const pid = Number(readFileSync(file, 'utf8'));
      if (!pid) continue;
      if (process.platform !== 'win32' && !spawnSync('ps', ['-ww', '-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).stdout?.includes(file)) continue;
      try { process.kill(pid, 'SIGKILL'); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
  };
  try {
    const background = t.host.runtime.get('background');
    const holderAtExit = async (id: string, file: string) => {
      const { proc } = background.get(id)!.child!;
      await once(proc, 'exit');
      const pid = Number(readFileSync(file, 'utf8'));
      assert.ok(pid > 0);
      assert.doesNotThrow(() => process.kill(pid, 0));
      assert.equal(proc.stdout!.readableEnded, false, 'the descendant still holds stdout at leader exit');
      return pid;
    };
    const checkCleanup = async (pid: number) => {
      // POSIX reaps marked descendants; Windows taskkill needs the root to still exist.
      if (process.platform === 'win32') assert.doesNotThrow(() => process.kill(pid, 0));
      else await until(() => !liveProcess(pid), 'the watchdog to reap the detached stdio holder');
    };
    const autoPid = join(topic.dir, 'auto.pid');
    pidFiles.push(autoPid);
    const autoId = background.start({ topicId: topic.id, memberId: ann.id, command: `"${process.execPath}" "${script}" "${autoPid}"` });
    const [autoHolder] = await Promise.all([
      holderAtExit(autoId, autoPid),
      until(() => !background.get(autoId), 'job with detached stdio holder to settle automatically', 3000),
    ]);
    const autoRow = (await jobs(t, topic.id, true)).find(({ id }) => id === autoId)!;
    assert.equal(autoRow.status, 'completed');
    assert.equal(autoRow.code, 0);
    await checkCleanup(autoHolder);

    const stopPid = join(topic.dir, 'stop.pid');
    pidFiles.push(stopPid);
    const stopId = background.start({ topicId: topic.id, memberId: ann.id, command: `"${process.execPath}" "${script}" "${stopPid}"` });
    const stopHolder = await holderAtExit(stopId, stopPid);
    await t.host.runtime.get('entry').invoke('instances.job_stop', { id: stopId });
    await until(() => !background.get(stopId), 'stopped job with detached stdio holder to settle immediately', 1000);
    const stopRow = (await jobs(t, topic.id, true)).find(({ id }) => id === stopId)!;
    assert.equal(stopRow.status, 'canceled');
    await checkCleanup(stopHolder);
  } finally {
    reapAll();
    await t.close();
  }
});

test('background commands preserve quoted executable paths with spaces and quoted arguments', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  const topic = host.topics.create({ title: 'quoted command' });
  const ann = host.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const background = host.host.runtime.get('background');
  const dir = testDirectory('bg quoted ');
  const script = join(dir, 'echo arg.mjs');
  writeFileSync(script, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
  const tool = join(dir, process.platform === 'win32' ? 'run tool.cmd' : 'run tool');
  if (process.platform === 'win32') {
    writeFileSync(tool, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  } else {
    writeFileSync(tool, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  }
  const jobId = background.start({ topicId: topic.id, memberId: ann.id, command: `"${tool}" "fix bug" "two words"` });
  await until(() => !background.get(jobId), 'the quoted background command to finish');
  const row = (await jobs(host, topic.id, true)).find(({ id }) => id === jobId)!;
  assert.equal(row.status, 'completed');
  assert.equal(row.code, 0);
  const completion = host.messages.get(row.messageId!)!;
  assert.match(completion.content, /\["fix bug","two words"\]/);
});

const spinUntil = async (check: () => boolean, what: string, timeoutMs = 5_000) => {
  const start = performance.now();
  while (!check()) {
    if (performance.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
};
const watchTasks = async (t: Host, topicId: string, jobId: string) =>
  (await checks(t, topicId)).filter((task) => task.args?.jobId === jobId);
const timerOf = (job: unknown) => (job as { timer?: unknown } | undefined)?.timer;

test('a watch probes on its own timer without waking anyone until the condition is met', async ({ mock }) => {
  const t = await testHost();
  const busyChecks = await captureRegistrations(t.host.runtime, 'restart', 'registerBusy');
  const topic = t.topics.create({ title: 'external watch' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const entry = t.host.runtime.get('entry');
  const background = t.host.runtime.get('background');
  t.a2a.hold(true);
  writeFileSync(join(topic.dir, 'probe.cjs'), `
    const fs = require('node:fs');
    if (!fs.existsSync('done')) process.exit(1);
    console.log('finished');
  `);
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  try {
    const started = await entry.invoke('instances.job_start', {
      memberId: ann.id, command: `"${process.execPath}" probe.cjs`, watch: true, checkEvery: 1, timeout: 0,
    }, { member: ann, topicId: topic.id }) as { id: string; watch?: boolean; status?: string };
    assert.equal(started.watch, true);
    assert.equal(started.status, 'running');
    const id = started.id;
    const first = background.get(id)!.child!;
    await first.exited;
    await spinUntil(() => background.get(id)?.child === undefined, 'the first unmet probe to finish');
    const [row] = await jobs(t, topic.id);
    assert.equal(row?.id, id);
    assert.equal(row?.status, 'running');
    assert.equal(row?.watch, true);
    assert.equal(row?.pid, undefined);
    const cardId = row!.messageId!;
    assert.deepEqual(t.messages.get(cardId)!.to, []);
    assert.ok(t.messages.get(cardId)!.content.startsWith('@ann 触发了外部等待'));
    assert.match(t.messages.get(cardId)!.content, /外部等待中（每 1 分钟探测）/);
    assert.equal((await watchTasks(t, topic.id, id)).length, 0);
    assert.deepEqual(openJobs(t), [{ jobId: id, topicId: topic.id }]);
    assert.ok(timerOf(background.get(id)));
    const busy = await busyLines(busyChecks);
    assert.deepEqual(busy, []);

    const before = t.messages.page(topic.id).length;
    await entry.invoke('instances.job_check', { jobId: id });
    assert.equal(background.get(id)?.child, undefined);
    for (let n = 0; n < 2; n++) {
      mock.timers.tick(60_000);
      const probe = background.get(id)!.child!;
      await probe.exited;
      await spinUntil(() => background.get(id)?.child === undefined, 'an unmet probe to finish');
      assert.ok(timerOf(background.get(id)));
    }
    assert.equal(t.messages.page(topic.id).length, before);
    assert.deepEqual(t.messages.get(cardId)!.to, []);

    writeFileSync(join(topic.dir, 'done'), '');
    mock.timers.tick(60_000);
    const met = background.get(id)!.child!;
    await met.exited;
    await spinUntil(() => !background.get(id), 'the met probe to settle the watch');
    const [finished] = await jobs(t, topic.id, true);
    assert.equal(finished?.id, id);
    assert.equal(finished?.status, 'completed');
    assert.equal(finished?.code, 0);
    assert.equal(finished?.watch, true);
    assert.equal(finished?.messageId, cardId);
    const result = t.messages.get(cardId)!;
    assert.ok(result.content.startsWith('@ann 触发了外部等待'));
    assert.match(result.content, /外部等待结束（探测退出码 0，用时 \d+ 秒）/);
    assert.match(result.content, /finished/);
    assert.deepEqual(result.to, [ann.id]);
    assert.equal(t.messages.page(topic.id).length, before);
    assert.equal((await watchTasks(t, topic.id, id)).length, 0);
    assert.deepEqual(openJobs(t), []);
  } finally {
    mock.timers.reset();
    await t.close();
  }
});

test('a watch whose first probe is met completes without a schedule task', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'already done watch' });
  writeFileSync(join(topic.dir, 'done'), '');
  writeFileSync(join(topic.dir, 'probe.cjs'), `
    const fs = require('node:fs');
    if (!fs.existsSync('done')) process.exit(1);
    console.log('finished');
  `);
  const entry = t.host.runtime.get('entry');
  const { id } = await entry.invoke('instances.job_start', {
    topicId: topic.id, command: `"${process.execPath}" probe.cjs`, watch: true, checkEvery: 1, timeout: 0,
  }) as { id: string };
  assert.equal((await watchTasks(t, topic.id, id)).length, 0);
  await until(() => !t.host.runtime.get('background').get(id), 'the immediate probe to finish the watch');
  const [row] = await jobs(t, topic.id, true);
  assert.equal(row?.status, 'completed');
  assert.match(t.messages.get(row!.messageId!)!.content, /外部等待结束（探测退出码 0/);
  assert.equal((await watchTasks(t, topic.id, id)).length, 0);
  assert.deepEqual(openJobs(t), []);
  await t.close();
});

test('a watch timer fires at its deadline before the next probe cadence', async ({ mock }) => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'watch deadline' });
  const entry = t.host.runtime.get('entry');
  const background = t.host.runtime.get('background');
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  try {
    const { id } = await entry.invoke('instances.job_start', {
      topicId: topic.id, command: 'exit 1', watch: true, checkEvery: 1, timeout: 1.5,
    }) as { id: string };
    await background.get(id)!.child!.exited;
    await spinUntil(() => background.get(id)?.child === undefined, 'the first unmet probe to finish');
    const cards = t.messages.page(topic.id).length;
    mock.timers.tick(60_000);
    await background.get(id)!.child!.exited;
    await spinUntil(() => background.get(id)?.child === undefined, 'the second unmet probe to finish');
    mock.timers.tick(29_999);
    assert.ok(background.get(id));
    mock.timers.tick(1);
    await spinUntil(() => !background.get(id), 'the watch to time out at its deadline');
    const [row] = await jobs(t, topic.id, true);
    assert.equal(row?.status, 'failed');
    assert.equal(row?.timedOut, true);
    assert.match(t.messages.get(row!.messageId!)!.content, /外部等待超时（已达等待上限 1\.5 分钟，用时 90 秒）/);
    assert.equal(t.messages.page(topic.id).length, cards);
    assert.deepEqual(openJobs(t), []);
  } finally {
    mock.timers.reset();
    await t.close();
  }
});

test('a watch deadline preempts a hanging probe before the next cadence', async ({ mock }) => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'watch deadline during probe' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  writeFileSync(join(topic.dir, 'probe.cjs'), `
    const fs = require('node:fs');
    fs.appendFileSync('counter', '1');
    if (!fs.existsSync('hang')) process.exit(1);
    console.log('partial deadline output');
    setInterval(() => {}, 1000);
  `);
  const entry = t.host.runtime.get('entry');
  const background = t.host.runtime.get('background');
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  try {
    const { id } = await entry.invoke('instances.job_start', {
      topicId: topic.id, memberId: ann.id, command: `"${process.execPath}" probe.cjs`, watch: true, checkEvery: 2, timeout: 3,
    }) as { id: string };
    const cardId = (await jobs(t, topic.id)).find((row) => row.id === id)!.messageId!;
    await background.get(id)!.child!.exited;
    await spinUntil(() => background.get(id)?.child === undefined, 'the first unmet probe to finish');
    writeFileSync(join(topic.dir, 'hang'), '');
    mock.timers.tick(120_000);
    const hanging = background.get(id)?.child;
    assert.ok(hanging);
    await spinUntil(() => background.get(id)!.output.includes('partial deadline output'), 'the hanging probe output');
    mock.timers.tick(60_000);
    // Let the killed probe clear its timer before resetting this test's mock clock.
    await hanging.exited;
    await spinUntil(() => !background.get(id), 'the deadline to settle the hanging watch');

    const [row] = await jobs(t, topic.id, true);
    assert.equal(row?.status, 'failed');
    assert.equal(row?.timedOut, true);
    assert.equal(row?.durationMs, 180_000);
    assert.equal(row?.messageId, cardId);
    const card = t.messages.get(cardId)!;
    assert.match(card.content, /外部等待超时（已达等待上限 3 分钟，用时 180 秒）/);
    assert.ok(card.content.includes('partial deadline output'));
    assert.deepEqual(card.to, [ann.id]);
    assert.equal(t.messages.page(topic.id).length, 1);
    assert.deepEqual(openJobs(t), []);
  } finally {
    mock.timers.reset();
    await t.close();
  }
});

test('a resumed watch keeps its original deadline while a recovery probe is hanging', async ({ mock }) => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'watch resumed into deadline' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  writeFileSync(join(topic.dir, 'probe.cjs'), `
    const fs = require('node:fs');
    fs.appendFileSync('counter', '1');
    if (!fs.existsSync('hang')) process.exit(1);
    console.log('resumed partial output');
    console.error('resumed partial error');
    setInterval(() => {}, 1000);
  `);
  const entry = t.host.runtime.get('entry');
  const background = () => t.host.runtime.get('background');
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  try {
    const { id } = await entry.invoke('instances.job_start', {
      topicId: topic.id, memberId: ann.id, command: `"${process.execPath}" probe.cjs`, watch: true, checkEvery: 1, timeout: 1,
    }) as { id: string };
    const cardId = (await jobs(t, topic.id)).find((row) => row.id === id)!.messageId!;
    await background().get(id)!.child!.exited;
    await spinUntil(() => background().get(id)?.child === undefined, 'the first unmet probe to finish');
    await entry.invoke('host.plugin_switch', { name: 'background', action: 'disable' });
    writeFileSync(join(topic.dir, 'hang'), '');
    mock.timers.tick(35_000);
    await entry.invoke('host.plugin_switch', { name: 'background', action: 'enable' });
    await spinUntil(() => background().get(id)?.output.includes('resumed partial error') === true,
      'the resumed hanging probe output');
    const hanging = background().get(id)!.child!;
    mock.timers.tick(25_000);
    await hanging.exited;
    await spinUntil(() => !background().get(id), 'the original deadline to settle the resumed watch');

    const [row] = await jobs(t, topic.id, true);
    assert.equal(row?.status, 'failed');
    assert.equal(row?.timedOut, true);
    assert.equal(row?.durationMs, 60_000);
    assert.equal(row?.messageId, cardId);
    const card = t.messages.get(cardId)!;
    assert.ok(card.content.includes('resumed partial output'));
    assert.ok(card.content.includes('resumed partial error'));
    assert.deepEqual(card.to, [ann.id]);
    assert.equal(t.messages.page(topic.id).length, 1);
    assert.deepEqual(openJobs(t), []);
  } finally {
    mock.timers.reset();
    await t.close();
  }
});

test('a long watch cadence is chained without probing at the native timer limit', async ({ mock }) => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'long watch cadence' });
  writeFileSync(join(topic.dir, 'probe.cjs'), `
    require('node:fs').appendFileSync('counter', '1');
    process.exit(1);
  `);
  const count = () => existsSync(join(topic.dir, 'counter')) ? readFileSync(join(topic.dir, 'counter'), 'utf8').length : 0;
  const entry = t.host.runtime.get('entry');
  const background = t.host.runtime.get('background');
  const requestedMs = 40_000 * 60_000;
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  try {
    const { id } = await entry.invoke('instances.job_start', {
      topicId: topic.id, command: `"${process.execPath}" probe.cjs`, watch: true, checkEvery: 40_000, timeout: 0,
    }) as { id: string };
    await background.get(id)!.child!.exited;
    await spinUntil(() => background.get(id)?.child === undefined, 'the first unmet probe to finish');
    assert.equal(count(), 1);

    mock.timers.tick(0x7fff_ffff);
    await spinUntil(() => background.get(id)?.child === undefined, 'the timer carry boundary');
    assert.equal(count(), 1);
    const remaining = requestedMs - 0x7fff_ffff;
    mock.timers.tick(remaining - 1);
    assert.equal(background.get(id)?.child, undefined);
    assert.equal(count(), 1);
    mock.timers.tick(1);
    const second = background.get(id)!.child!;
    await second.exited;
    await spinUntil(() => count() === 2, 'the probe at the requested cadence');
    assert.equal(count(), 2);
    await entry.invoke('instances.job_stop', { id });
    await spinUntil(() => !background.get(id), 'the long-interval watch to stop');
  } finally {
    mock.timers.reset();
    await t.close();
  }
});

test('a hung watch probe is killed as unmet and the next probe is re-armed', async ({ mock }) => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'hung watch probe' });
  const entry = t.host.runtime.get('entry');
  const background = t.host.runtime.get('background');
  writeFileSync(join(topic.dir, 'hang.cjs'), 'setInterval(() => {}, 1000);');
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  try {
    const { id } = await entry.invoke('instances.job_start', {
      topicId: topic.id, command: `"${process.execPath}" hang.cjs`, watch: true, checkEvery: 1, timeout: 0,
    }) as { id: string };
    const first = background.get(id)!.child!;
    mock.timers.tick(60_000);
    await first.exited;
    await spinUntil(() => background.get(id)?.child === undefined, 'the killed probe to clear');
    assert.match(background.get(id)!.output, /（探测超过 1 分钟未结束，已终止）/);
    assert.ok(timerOf(background.get(id)));

    mock.timers.tick(60_000);
    const rearmed = background.get(id)?.child;
    assert.ok(rearmed);
    await entry.invoke('instances.job_stop', { id });
    await rearmed.exited;
    await spinUntil(() => !background.get(id), 'the re-armed watch to stop');
    assert.deepEqual(openJobs(t), []);
    assert.equal((await watchTasks(t, topic.id, id)).length, 0);
  } finally {
    mock.timers.reset();
    await t.close();
  }
});

test('stopping a waiting watch clears its timer and leaves no schedule task', async ({ mock }) => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'stopped waiting watch' });
  const entry = t.host.runtime.get('entry');
  const background = t.host.runtime.get('background');
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  try {
    const { id } = await entry.invoke('instances.job_start', {
      topicId: topic.id, command: 'exit 1', watch: true, checkEvery: 1, timeout: 0,
    }) as { id: string };
    await background.get(id)!.child!.exited;
    await spinUntil(() => background.get(id)?.child === undefined, 'the first unmet probe to finish');
    const job = background.get(id)!;
    assert.ok(timerOf(job));
    assert.equal((await watchTasks(t, topic.id, id)).length, 0);
    await entry.invoke('instances.job_stop', { id });
    await spinUntil(() => !background.get(id), 'the stopped watch to settle');
    assert.equal(timerOf(job), undefined);
    const [row] = await jobs(t, topic.id, true);
    assert.equal(row?.status, 'canceled');
    assert.match(t.messages.get(row!.messageId!)!.content, /外部等待已停止（用时 \d+ 秒）/);
    assert.deepEqual(openJobs(t), []);
    assert.equal((await watchTasks(t, topic.id, id)).length, 0);
  } finally {
    mock.timers.reset();
    await t.close();
  }
});

test('a watch runs end to end while schedule is disabled', async ({ mock }) => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'unscheduled watch' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const entry = t.host.runtime.get('entry');
  await entry.invoke('host.plugin_switch', { name: 'schedule', action: 'disable' });
  writeFileSync(join(topic.dir, 'probe.cjs'), `
    const fs = require('node:fs');
    if (!fs.existsSync('done')) process.exit(1);
    console.log('finished');
  `);
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  try {
    const { id } = await entry.invoke('instances.job_start', {
      topicId: topic.id, memberId: ann.id, command: `"${process.execPath}" probe.cjs`, watch: true, checkEvery: 1, timeout: 0,
    }) as { id: string };
    const background = t.host.runtime.get('background');
    await background.get(id)!.child!.exited;
    await spinUntil(() => background.get(id)?.child === undefined, 'the first unmet probe to finish');
    writeFileSync(join(topic.dir, 'done'), '');
    mock.timers.tick(60_000);
    await background.get(id)!.child!.exited;
    await spinUntil(() => !background.get(id), 'the unscheduled watch to finish');
    const [row] = await jobs(t, topic.id, true);
    assert.equal(row?.status, 'completed');
    assert.deepEqual(t.messages.get(row!.messageId!)!.to, [ann.id]);
    assert.deepEqual(openJobs(t), []);
  } finally {
    mock.timers.reset();
    await t.close();
  }
});

test('stopping a watch while schedule is disabled drops its open entry', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'stop with schedule disabled' });
  const entry = t.host.runtime.get('entry');
  await entry.invoke('host.plugin_switch', { name: 'schedule', action: 'disable' });
  const { id } = await entry.invoke('instances.job_start', {
    topicId: topic.id, command: 'exit 1', watch: true, checkEvery: 1, timeout: 0,
  }) as { id: string };
  const background = t.host.runtime.get('background');
  await until(() => background.get(id)?.child === undefined, 'the first unmet probe to finish');
  assert.deepEqual(openJobs(t), [{ jobId: id, topicId: topic.id }]);
  await entry.invoke('instances.job_stop', { id });
  await until(() => !background.get(id), 'the watch to stop');
  assert.deepEqual(openJobs(t), []);
  const [row] = await jobs(t, topic.id, true);
  assert.equal(row?.status, 'canceled');
  await t.close();
});

test('a restart silently resumes and re-arms a watch that completes on its original card', async ({ mock }) => {
  const first = await testHost();
  const topic = first.topics.create({ title: 'restarted watch' });
  const ann = first.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  writeFileSync(join(topic.dir, 'probe.cjs'), `
    const fs = require('node:fs');
    fs.appendFileSync('counter', '1');
    if (!fs.existsSync('done')) process.exit(1);
    console.log('finished');
  `);
  const count = () => existsSync(join(topic.dir, 'counter')) ? readFileSync(join(topic.dir, 'counter'), 'utf8').length : 0;
  const entry = first.host.runtime.get('entry');
  const { id } = await entry.invoke('instances.job_start', {
    topicId: topic.id, memberId: ann.id, command: `"${process.execPath}" probe.cjs`, watch: true, checkEvery: 1, timeout: 0,
  }) as { id: string };
  await until(() => count() === 1 && first.host.runtime.get('background').get(id)?.child === undefined,
    'the first unmet probe to finish');
  const cardId = (await jobs(first, topic.id)).find((row) => row.id === id)!.messageId!;
  const messagesBefore = first.messages.page(topic.id).length;
  const home = first.home;
  await first.close(true);

  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  let next: Host | undefined;
  try {
    next = await testHost(home);
    const background = next.host.runtime.get('background');
    await spinUntil(() => count() === 2 && background.get(id)?.child === undefined, 'the restored watch to probe once');
    assert.ok(timerOf(background.get(id)));
    assert.equal(next.messages.page(topic.id).length, messagesBefore);
    assert.equal(next.messages.page(topic.id).some((message) => message.content.includes('宿主重启')), false);
    const [row] = await jobs(next, topic.id);
    assert.equal(row?.id, id);
    assert.equal(row?.status, 'running');
    assert.equal(row?.watch, true);
    assert.deepEqual(openJobs(next), [{ jobId: id, topicId: topic.id }]);
    assert.equal((await watchTasks(next, topic.id, id)).length, 0);

    writeFileSync(join(topic.dir, 'done'), '');
    mock.timers.tick(60_000);
    await background.get(id)!.child!.exited;
    await spinUntil(() => !background.get(id), 'the resumed watch to complete');
    const [finished] = await jobs(next, topic.id, true);
    assert.equal(finished?.status, 'completed');
    assert.equal(finished?.messageId, cardId);
    assert.match(next.messages.get(cardId)!.content, /外部等待结束（探测退出码 0/);
    assert.deepEqual(next.messages.get(cardId)!.to, [ann.id]);
  } finally {
    mock.timers.reset();
    if (next) await next.close();
  }
});

test('an archived topic settles a watch without resuming its probe when background returns', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'archived while background disabled' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  writeFileSync(join(topic.dir, 'probe.cjs'), `
    require('node:fs').appendFileSync('counter', '1');
    process.exit(1);
  `);
  const count = () => existsSync(join(topic.dir, 'counter')) ? readFileSync(join(topic.dir, 'counter'), 'utf8').length : 0;
  const entry = t.host.runtime.get('entry');
  const background = t.host.runtime.get('background');
  const { id } = await entry.invoke('instances.job_start', {
    topicId: topic.id, memberId: ann.id, command: `"${process.execPath}" probe.cjs`, watch: true, checkEvery: 1, timeout: 0,
  }) as { id: string };
  await until(() => count() === 1 && background.get(id)?.child === undefined && openJobs(t).some((open) => open.jobId === id),
    'the first unmet probe');
  const cardId = (await jobs(t, topic.id)).find((row) => row.id === id)!.messageId!;
  await entry.invoke('host.plugin_switch', { name: 'background', action: 'disable' });
  t.topics.archive(topic.id);
  await entry.invoke('host.plugin_switch', { name: 'background', action: 'enable' });
  await until(() => openJobs(t).length === 0, 'the archived watch to settle');

  const [row] = await jobs(t, topic.id, true);
  assert.equal(row?.id, id);
  assert.equal(row?.status, 'canceled');
  assert.equal(row?.stopped, true);
  assert.equal(count(), 1);
  assert.equal(t.host.runtime.get('background').get(id), undefined);
  const card = t.messages.get(cardId)!;
  assert.match(card.content, /外部等待已停止（用时/);
  assert.deepEqual(card.to, []);
  assert.equal(t.messages.page(topic.id).length, 1);
  await t.close();
});

for (const disabled of [false, true] as const) {
  test(`a soft-deleted topic settles a watch silently on its original card (background ${disabled ? 'disabled' : 'enabled'})`, async () => {
    const t = await testHost();
    const topic = t.topics.create({ title: `deleted watch ${disabled}` });
    const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
    writeFileSync(join(topic.dir, 'probe.cjs'), `
      require('node:fs').appendFileSync('counter', '1');
      process.exit(1);
    `);
    const count = () => existsSync(join(topic.dir, 'counter')) ? readFileSync(join(topic.dir, 'counter'), 'utf8').length : 0;
    const entry = t.host.runtime.get('entry');
    const background = t.host.runtime.get('background');
    const { id } = await entry.invoke('instances.job_start', {
      topicId: topic.id, memberId: ann.id, command: `"${process.execPath}" probe.cjs`, watch: true, checkEvery: 1, timeout: 0,
    }) as { id: string };
    await until(() => count() === 1 && background.get(id)?.child === undefined && openJobs(t).some((open) => open.jobId === id),
      'the first unmet probe');
    const cardId = (await jobs(t, topic.id)).find((row) => row.id === id)!.messageId!;
    if (disabled) await entry.invoke('host.plugin_switch', { name: 'background', action: 'disable' });
    t.topics.remove(topic.id);
    if (disabled) await entry.invoke('host.plugin_switch', { name: 'background', action: 'enable' });
    await until(() => openJobs(t).length === 0, 'the deleted watch to settle');

    t.topics.restore(topic.id);
    const [row] = (await jobs(t, topic.id, true)).filter((item) => item.id === id);
    assert.equal(row?.status, 'canceled');
    assert.equal(row?.messageId, cardId);
    assert.equal(row?.address, `chat-${topic.id}/${cardId}`);
    assert.equal(row?.error, undefined);
    const card = t.messages.get(cardId)!;
    assert.match(card.content, /外部等待已停止（用时/);
    assert.deepEqual(card.to, []);
    assert.equal(count(), 1);
    assert.equal(t.messages.page(topic.id).length, 1);
    await t.close();
  });
}

for (const action of ['stop', 'timeout'] as const) {
  test(`a watch keeps the active probe output when it is ${action === 'stop' ? 'stopped' : 'timed out'}`, async ({ mock }) => {
    const t = await testHost();
    const topic = t.topics.create({ title: `watch probe output ${action}` });
    const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
    const marker = `current-probe-evidence-${action}`;
    writeFileSync(join(topic.dir, 'hang.cjs'), `
      setTimeout(() => console.log(${JSON.stringify(marker)}), 40);
      setInterval(() => {}, 1000);
    `);
    if (action === 'timeout') mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    try {
      const entry = t.host.runtime.get('entry');
      const background = t.host.runtime.get('background');
      const { id } = await entry.invoke('instances.job_start', {
        topicId: topic.id, memberId: ann.id, command: `"${process.execPath}" hang.cjs`, watch: true,
        checkEvery: 1, timeout: action === 'timeout' ? 1 : 0,
      }) as { id: string };
      const cardId = (await jobs(t, topic.id)).find((row) => row.id === id)!.messageId!;
      const child = background.get(id)!.child!;
      const [chunk] = await once(child.proc.stdout!, 'data');
      assert.ok(String(chunk).includes(marker));
      if (action === 'stop') await entry.invoke('instances.job_stop', { id });
      else {
        mock.timers.tick(60_000);
        await child.exited;
        await spinUntil(() => background.get(id)?.child === undefined, 'the killed probe to clear');
        mock.timers.tick(1);
      }
      await spinUntil(() => !background.get(id), `the ${action} watch to settle`);
      const [row] = await jobs(t, topic.id, true);
      assert.equal(row?.status, action === 'stop' ? 'canceled' : 'failed');
      assert.equal(row?.messageId, cardId);
      const card = t.messages.get(cardId)!;
      assert.match(card.content, action === 'stop' ? /外部等待已停止（用时/ : /外部等待超时（已达等待上限 1 分钟/);
      assert.ok(card.content.includes(marker));
      assert.deepEqual(card.to, [ann.id]);
      assert.equal(t.messages.page(topic.id).length, 1);
      assert.deepEqual(openJobs(t), []);
    } finally {
      mock.timers.reset();
      await t.close();
    }
  });
}

test('a watch keeps stderr from an earlier command in a shell list', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const topic = t.topics.create({ title: 'watch compound stderr' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  writeFileSync(join(topic.dir, 'emit.cjs'), `process.stderr.write('stderr-check-z9\\n');`);
  const entry = t.host.runtime.get('entry');
  const background = t.host.runtime.get('background');
  const separator = process.platform === 'win32' ? '&' : ';';
  const { id } = await entry.invoke('instances.job_start', {
    topicId: topic.id, memberId: ann.id, command: `"${process.execPath}" emit.cjs ${separator} exit 0`, watch: true, checkEvery: 1, timeout: 0,
  }) as { id: string };
  const cardId = (await jobs(t, topic.id)).find((row) => row.id === id)!.messageId!;
  await until(() => !background.get(id), 'the compound probe to complete');
  const [row] = await jobs(t, topic.id, true);
  assert.equal(row?.status, 'completed');
  assert.equal(row?.messageId, cardId);
  const card = t.messages.get(cardId)!;
  assert.match(card.content, /外部等待结束（探测退出码 0/);
  assert.ok(card.content.includes('stderr-check-z9'));
  assert.deepEqual(card.to, [ann.id]);
  assert.equal(t.messages.page(topic.id).length, 1);
  assert.deepEqual(openJobs(t), []);
});

test('watch validation rejects services and readiness probes', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'watch validation' });
  const post = (body: object) => fetch(t.host.url + '/api/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ topicId: topic.id, command: 'exit 0', ...body }),
  });
  const both = await post({ watch: true, service: true });
  assert.equal(both.status, 400);
  assert.match((await both.json()).error, /外部等待不能与 service 同传/);
  const ready = await post({ watch: true, readyCommand: 'exit 0' });
  assert.equal(ready.status, 400);
  assert.match((await ready.json()).error, /就绪探测只适用于常驻服务/);
  assert.deepEqual(await jobs(t, topic.id, true), []);
  await t.close();
});

test('job_start from a floor turn lands on main line with source floor link by default and honors explicit replyTo', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const topic = t.topics.create({ title: 'job_start floor routing' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const background = t.host.runtime.get('background');
  const resume = pauseTurnInput(t);
  ctx.after(resume);
  const root = t.say(topic.id, `${mention('ann')} 跑个后台命令\n!say NO_REPLY`).message;
  const servers = await runSessionMcp(t.host.runtime, { topicId: topic.id, member: t.members.get(ann.id)! });
  const { url, headers } = servers.find((s) => s.name === 'hostlet')!;
  const callJobStart = async (args: Record<string, unknown>) => {
    const res = await fetch(url!, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'job_start', arguments: args } }),
    });
    const { result } = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
    assert.notEqual(result.isError, true, result.content[0]?.text);
    return result.content[0]!.text.match(/job_[a-z0-9]+/)![0];
  };

  // Default: lands on main line with source floor capsule, and preserves the capsule after completion revision.
  const defaultId = await callJobStart({ command: 'echo main-ok', note: '默认落主线' });
  assert.equal(background.running(topic.id).some((item) => item.memberId === ann.id && item.thread === root.id), true);
  // Explicit replyTo: lands inside the requested floor.
  const floorId = await callJobStart({ command: 'echo floor-ok', note: '显式进楼', replyTo: root.id });
  resume();
  await until(() => !background.get(defaultId) && !background.get(floorId), 'both jobs to finish');
  const history = await jobs(t, topic.id, true);
  const defaultCard = t.messages.get(history.find((row) => row.id === defaultId)!.messageId!)!;
  assert.deepEqual([defaultCard.thread, defaultCard.replyTo, defaultCard.threadable], [null, null, false]);
  assert.ok(defaultCard.parts.some((part) => part.type === 'reference' && part.dir === 'in' && part.address === `chat-${topic.id}/${root.id}`));
  assert.match(defaultCard.content, /main-ok/);

  const floorCard = t.messages.get(history.find((row) => row.id === floorId)!.messageId!)!;
  assert.deepEqual([floorCard.thread, floorCard.replyTo, floorCard.threadable], [root.id, root.id, false]);
  assert.match(floorCard.content, /floor-ok/);
});

test('instances.job_get returns live and historical job status with member topic isolation', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const topicA = t.topics.create({ title: 'job_get A' });
  const topicB = t.topics.create({ title: 'job_get B' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const entry = t.host.runtime.get('entry');
  const background = t.host.runtime.get('background');
  const marker = join(topicA.dir, 'done.flag');

  const { id: jobId } = (await entry.invoke('instances.job_start', {
    watch: true, checkEvery: 60,
    command: `node -e "process.exit(require('node:fs').existsSync(${JSON.stringify(marker)}) ? 0 : 1)"`,
  }, { topicId: topicA.id, member: t.members.get(ann.id)! })) as { id: string };

  // Live query by owner (HTTP) and by agent in topicA.
  const ownerLiveRes = await fetch(`${t.host.url}/api/jobs/${jobId}`);
  assert.equal(ownerLiveRes.status, 200);
  const ownerLive = (await ownerLiveRes.json()) as { id: string; status: string; watch?: boolean };
  assert.equal(ownerLive.id, jobId);
  assert.equal(ownerLive.status, 'running');
  assert.equal(ownerLive.watch, true);

  const memberLive = (await entry.invoke('instances.job_get', { id: jobId }, { topicId: topicA.id, member: t.members.get(ann.id)! })) as { status: string };
  assert.equal(memberLive.status, 'running');

  // Agent in topicB cannot read topicA's job.
  await assert.rejects(
    () => Promise.resolve(entry.invoke('instances.job_get', { id: jobId }, { topicId: topicB.id, member: t.members.get(ann.id)! })),
    /没有这个任务/,
  );

  // Stop the watch and confirm historical read via both owner (without topic) and member in topicA.
  await entry.invoke('instances.job_stop', { id: jobId }, { topicId: topicA.id, member: t.members.get(ann.id)! });
  await until(() => !background.get(jobId), 'watch to settle into history');

  const ownerHistRes = await fetch(`${t.host.url}/api/jobs/${jobId}`);
  assert.equal(ownerHistRes.status, 200);
  const ownerHist = (await ownerHistRes.json()) as { id: string; status: string };
  assert.equal(ownerHist.id, jobId);
  assert.equal(ownerHist.status, 'canceled');

  const memberHist = (await entry.invoke('instances.job_get', { id: jobId }, { topicId: topicA.id, member: t.members.get(ann.id)! })) as { status: string };
  assert.equal(memberHist.status, 'canceled');

  const missingRes = await fetch(`${t.host.url}/api/jobs/job_missing`);
  assert.equal(missingRes.status, 404);
});

test('watch rejects polling Hostlet internal state files and own loopback API while allowing topic tmp scripts and external probes', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const topicA = t.topics.create({ title: 'watch guard A' });
  const topicB = t.topics.create({ title: 'watch guard B' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const entry = t.host.runtime.get('entry');
  const ownPort = new URL(t.host.url).port;
  const otherPort = String(Number(ownPort) + 1);
  const prefixPort = `${ownPort}0`;

  const blockedCommands = [
    // Actual incident command reading plans.json via absolute path inside node -e
    `node -e 'const fs=require("node:fs"); JSON.parse(fs.readFileSync(${JSON.stringify(join(topicB.dir, 'plans.json'))},"utf8"))'`,
    // Relative topic internal state files (current & sibling topic)
    'grep -q done plans.json',
    'cat ./channel.jsonl',
    `cat ../${topicB.id}/plans.json`,
    `cat ../${topicB.id}/channel.jsonl`,
    'cat background.jsonl',
    'cat topic.json',
    'cat works.json',
    'cat works.jsonl',
    'cat annotations.json',
    'cat notes.jsonl',
    'ls traces/turn_1.jsonl',
    'ls traces/',
    'test -d traces/',
    'ls handoff/',
    'cat ./handoff/note.md',
    // Explicit host-scoped path is still blocked even when command also uses cd
    `cd /tmp && cat ${JSON.stringify(join(topicB.dir, 'plans.json'))}`,
    // Host DB and named background/schedule plugin state files via relative, env var, tilde, SQLite URI, and path.join
    'sqlite3 ../../hostlet.db "select 1"',
    'sqlite3 "file:../../hostlet.db?mode=ro" "select 1"',
    'cat ~/.hostlet/topics/top_abc/plans.json',
    'cat $HOME/.hostlet/hostlet.db',
    'cat ${HOME}/.hostlet/data/background/open.json',
    'cat "$HOSTLET_HOME/data/schedule/tasks.json"',
    `cat ${JSON.stringify(join(t.home, 'data', 'background', 'open.json'))}`,
    'node -e \'const p=require("node:path"); p.join(require("node:os").homedir(), ".hostlet", "hostlet.db")\'',
    // Own host loopback internal plans/jobs/topics APIs (with and without scheme, IPv4/localhost/IPv6)
    `curl -fsS http://127.0.0.1:${ownPort}/api/plans/plan_123`,
    `curl -fsS http://localhost:${ownPort}/api/jobs`,
    `curl -fsS http://[::1]:${ownPort}/api/topics/${topicB.id}/messages`,
    `curl -fsS 127.0.0.1:${ownPort}/api/plans`,
  ];

  for (const command of blockedCommands) {
    await assert.rejects(
      () => Promise.resolve(entry.invoke('instances.job_start', {
        watch: true, checkEvery: 1, command,
      }, { topicId: topicA.id, member: ann })),
      (error: unknown) => {
        assert.equal((error as { status?: number }).status, 400, `expected 400 for: ${command}`);
        assert.match(String((error as Error).message), /外部等待（watch: true）.*不允许轮询/, command);
        return true;
      },
    );
  }
  assert.deepEqual(await jobs(t, topicA.id, true), [], 'rejected watch commands leave no job records');

  // Dynamically registered topic-root records (via works.registerTopicRecords) are blocked automatically,
  // while owner-configured storage topicWhitelist entries remain allowed.
  const disposeCustomRecord = t.host.runtime.get('works').registerTopicRecords([
    { name: 'custom-plugin.state.json', about: '测试插件内部状态文件' },
    { name: 'custom-state-dir', about: '测试插件内部目录' },
  ]);
  try {
    for (const cmd of [
      'cat custom-plugin.state.json',
      `cat ${JSON.stringify(join(topicB.dir, 'custom-plugin.state.json'))}`,
      'ls custom-state-dir/item.json',
      `cat ${JSON.stringify(join(t.home, 'plugins', 'any-custom-plugin', 'state.json'))}`,
      'cat ~/.hostlet/data/member-health/pending.json',
      'cat ../../plugins/custom/runtime.jsonl',
      'cat ../../data/custom/runtime.jsonl',
    ]) {
      await assert.rejects(
        () => Promise.resolve(entry.invoke('instances.job_start', {
          watch: true, checkEvery: 1, command: cmd,
        }, { topicId: topicA.id, member: ann })),
        (error: unknown) => {
          assert.equal((error as { status?: number }).status, 400, `expected 400 for: ${cmd}`);
          assert.match(String((error as Error).message), /不允许轮询/, cmd);
          return true;
        },
      );
    }
  } finally {
    disposeCustomRecord();
  }

  // Guard helper allows legitimate external/ops probes, topic tmp/artifacts scripts, cd + relative paths, and jq `..`.
  const topicRecords = await t.host.runtime.get('storage.topicResources').systemRecords();
  const guardCtx = {
    home: { root: t.home, bootstrapRoot: t.home, topicsDir: join(t.home, 'topics') },
    entryUrl: t.host.url,
    topicRecords,
  };
  const allowedCommands = [
    'python3 -B tmp/monitor-hidden-a.py job_9741e0f4195c',
    `python3 ${JSON.stringify(join(topicA.dir, 'tmp', 'candidate', 'watch_benchsite.py'))} job_1`,
    `node ${JSON.stringify(join(topicA.dir, 'artifacts', 'check.mjs'))}`,
    `cd ${JSON.stringify(topicA.dir)} && test -f tmp/done.flag`,
    // Real-world regressions caught by 4170 history replay:
    'set -euo pipefail; cd "$PWD/tmp/run-dir" && shasum -a 256 -c ../../artifacts/release-gates.zip',
    'ls -d ~/.hostlet/cards/a5_97_32-[0-7].d 2>/dev/null || ssh host check-npu',
    'python3 -c \'import json; tok=json.load(open("/Users/lang/.hostlet/secrets/mcp.json")); print(tok)\' && curl -fsS https://cannbench.com/api/jobs/1',
    'grep -q "\\[console\\] MARK" ~/.hostlet/logs/host.log',
    'test -d ~/.hostlet/data/memory-atlas && cmp -s ~/.hostlet/plugins/memory-atlas/plugin.yaml tmp/plugin.yaml',
    'cat ~/.hostlet/plugins/memory-atlas/package.json && cat ~/.hostlet/plugins/github/console/pdl.json',
    'cat .git/HEAD',
    `curl -fsS http://127.0.0.1:${ownPort}/api/host/status`,
    `curl -fsS http://127.0.0.1:${ownPort}/api/plugins`,
    `curl -fsS http://127.0.0.1:${ownPort}/api/console/about`,
    `curl -fsS http://127.0.0.1:${ownPort}/api/memory`,
    `curl -fsS http://127.0.0.1:${ownPort}/api/adapters`,
    'curl -fsS https://example.com/status | jq ".. | .ready? // empty"',
    'cd /tmp/external-repo && test -s plans.json',
    'curl -fsS https://example.com/api/plans.json | jq ".traces | length > 0"',
    `curl -fsS http://127.0.0.1:${otherPort}/api/plans`,
    `curl -fsS http://127.0.0.1:${prefixPort}/api/plans`,
    'cd /tmp/external-repo && test -f summary.md',
    'cat /tmp/external-repo/plans.json',
    'echo handoff',
    'ls traces',
    'ls handoff',
  ];
  for (const command of allowedCommands) {
    assert.doesNotThrow(() => assertExternalWatchCommand(command, guardCtx), `should allow: ${command}`);
  }
  // Storage user whitelist entries (`owner: 'storage'`) are user retention rules, not host internal state.
  assert.doesNotThrow(() => assertExternalWatchCommand('cat user-keep.json', {
    ...guardCtx,
    topicRecords: [...topicRecords, { name: 'user-keep.json', owner: 'storage' }],
  }));

  // Hosts mounted under `/tmp/...` (such as Linux CI) still block internal state files while allowing topic `tmp/` scripts.
  const tmpMountedCtx = {
    home: { root: '/tmp/hostlet-ci-home', bootstrapRoot: '/tmp/hostlet-ci-home', topicsDir: '/tmp/hostlet-ci-home/topics' },
    entryUrl: 'http://127.0.0.1:4199',
    topicRecords,
  };
  assert.throws(() => assertExternalWatchCommand('cat /tmp/hostlet-ci-home/topics/top_abc/plans.json', tmpMountedCtx), /不允许轮询/);
  assert.throws(() => assertExternalWatchCommand('sqlite3 /tmp/hostlet-ci-home/hostlet.db "select 1"', tmpMountedCtx), /不允许轮询/);
  assert.doesNotThrow(() => assertExternalWatchCommand('python3 /tmp/hostlet-ci-home/topics/top_abc/tmp/probe.py', tmpMountedCtx));

  // Non-watch one-shot background commands may still inspect host files, and watch in tmp/ runs & reports anti-polling text.
  mkdirSync(join(topicA.dir, 'tmp'), { recursive: true });
  writeFileSync(join(topicA.dir, 'tmp', 'ok.cjs'), 'process.exit(0);\n');
  const watchText = await entry.say('instances.job_start', {
    watch: true, checkEvery: 1, command: `"${process.execPath}" tmp/ok.cjs`,
  }, { topicId: topicA.id, member: ann });
  assert.match(String(watchText), /已登记外部等待，任务号 job_\w+.*本轮请直接收尾，勿在当前回合继续轮询/);
  const watchJobId = /job_\w+/.exec(String(watchText))![0];
  await until(() => !t.host.runtime.get('background').get(watchJobId), 'allowed tmp watch to finish');

  const normalJob = await entry.invoke('instances.job_start', {
    command: `"${process.execPath}" -e "process.exit(require('node:fs').existsSync('topic.json') ? 0 : 1)"`,
  }, { topicId: topicA.id, member: ann }) as { id: string };
  await until(() => !t.host.runtime.get('background').get(normalJob.id), 'non-watch job reading topic.json to finish');
  const history = await jobs(t, topicA.id, true);
  assert.equal(history.find((row) => row.id === normalJob.id)?.status, 'completed');
});

test('instances.job_stop supports cross-topic owner approval standalone and in multi-step option cards alongside channel.stop', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const hub = t.topics.create({ title: 'hub' });
  const remote = t.topics.create({ title: 'remote work' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const entry = t.host.runtime.get('entry');
  const background = t.host.runtime.get('background');
  const servers = await runSessionMcp(t.host.runtime, { topicId: hub.id, member: ann });
  const { url, headers } = servers.find((s) => s.name === 'hostlet')!;
  const callHostlet = async (name: string, args: Record<string, unknown>) => {
    const res = await fetch(url!, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const { result } = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
    return { text: result.content[0]?.text ?? '', isError: result.isError === true };
  };
  const answerCard = async (cardId: string, body: Record<string, unknown>) => {
    const res = await fetch(`${t.host.url}/api/cards/${cardId}/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: t.host.url },
      body: JSON.stringify({ rev: 0, ...body }),
    });
    assert.equal(res.status, 200, await res.text());
  };

  // 1) Standalone cross-topic job_stop requires why; with why it opens an approval card and stops the remote watch upon owner approval.
  const { id: remoteWatch1 } = await entry.invoke('instances.job_start', {
    topicId: remote.id, memberId: bob.id, watch: true, checkEvery: 60, command: 'exit 1',
  }) as { id: string };
  await until(() => background.get(remoteWatch1)?.child === undefined, 'first watch probe to settle');

  const noWhy = await callHostlet('host_invoke', { name: 'instances.job_stop', args: { id: remoteWatch1 } });
  assert.equal(noWhy.isError, true);
  assert.match(noWhy.text, /超出你的直接操作范围.*why/);
  assert.ok(background.get(remoteWatch1), 'unapproved cross-topic stop must not stop the job');

  const missing = await callHostlet('host_invoke', { name: 'instances.job_stop', args: { id: 'job_missing' }, why: '清理不存在任务' });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /没有这个任务/);

  const asked = await callHostlet('host_invoke', { name: 'instances.job_stop', args: { id: remoteWatch1 }, why: '停掉远端空转等待' });
  assert.equal(asked.isError, false, asked.text);
  const cardId1 = /msg_\w+/.exec(asked.text)![0];
  const cardMsg1 = t.messages.get(cardId1)!;
  const cardPart1 = cardMsg1.parts[0] as { type: string; title?: string; items?: { fields?: { label: string; value: string }[] }[] };
  assert.equal(cardPart1.title, '停止后台任务');
  assert.match(cardPart1.items?.[0]?.fields?.find((f) => f.label === '目标')?.value ?? '', new RegExp(`外部等待 ${remoteWatch1}（主题「remote work」`));

  await answerCard(cardId1, { approved: true });
  await until(() => !background.get(remoteWatch1), 'approved cross-topic job_stop to settle the remote watch');
  const afterCard1 = t.messages.get(cardId1)!.parts[0] as { outcome?: { ok: boolean; text?: string } };
  assert.equal(afterCard1.outcome?.ok, true, afterCard1.outcome?.text);

  // 2) Multi-step option card combining channel.stop + instances.job_stop (the incident scenario) succeeds end-to-end.
  t.config.set('settings', 'a2a.autoAllow', false);
  t.a2a.send({ topicId: remote.id, from: { kind: 'member', id: ann.id }, targets: [bob.id], content: '!ask' });
  await until(() => t.a2a.live(remote.id).some((turn) => turn.memberId === bob.id), 'bob live turn in remote topic');
  const liveTurn = t.a2a.live(remote.id).find((turn) => turn.memberId === bob.id)!;
  const { id: remoteWatch2 } = await entry.invoke('instances.job_start', {
    topicId: remote.id, memberId: bob.id, watch: true, checkEvery: 60, command: 'exit 1',
  }) as { id: string };
  await until(() => background.get(remoteWatch2)?.child === undefined, 'second watch probe to settle');

  const multiAsked = await callHostlet('host_invoke', {
    title: '止血：停掉远端空转回合与外部等待',
    why: '远端回合与外部等待正在空转',
    options: [
      {
        label: '一键止血',
        steps: [
          { name: 'channel.stop', args: { id: remote.id, memberId: '@bob', turnId: liveTurn.turnId } },
          { name: 'instances.job_stop', args: { id: remoteWatch2 } },
        ],
      },
      { label: '暂不干预', steps: [] },
    ],
  });
  assert.equal(multiAsked.isError, false, multiAsked.text);
  const cardId2 = /msg_\w+/.exec(multiAsked.text)![0];
  await answerCard(cardId2, { approved: true, picked: ['1'] });
  // The stopped watch reports to bob, which may start another turn: only the turn named on the card has to be gone.
  await until(() => t.a2a.turns(remote.id, { turnId: liveTurn.turnId })[0]?.status === 'canceled' && !background.get(remoteWatch2),
    'both channel.stop and cross-topic job_stop to complete');
  const afterCard2 = t.messages.get(cardId2)!.parts[0] as { outcome?: { ok: boolean; text?: string } };
  assert.equal(afterCard2.outcome?.ok, true, afterCard2.outcome?.text);

  // 3) If the job already ended before owner approval, replay reports a clean 404 failure rather than target mismatch.
  const { id: remoteWatch3 } = await entry.invoke('instances.job_start', {
    topicId: remote.id, memberId: bob.id, watch: true, checkEvery: 60, command: 'exit 1',
  }) as { id: string };
  await until(() => background.get(remoteWatch3)?.child === undefined, 'third watch probe to settle');
  const asked3 = await callHostlet('host_invoke', { name: 'instances.job_stop', args: { id: remoteWatch3 }, why: '停掉第三个远端等待' });
  assert.equal(asked3.isError, false, asked3.text);
  const cardId3 = /msg_\w+/.exec(asked3.text)![0];
  await entry.invoke('instances.job_stop', { id: remoteWatch3 });
  await until(() => !background.get(remoteWatch3), 'third watch stopped before approval');
  await answerCard(cardId3, { approved: true });
  await until(() => {
    const part = t.messages.get(cardId3)!.parts[0] as { outcome?: { ok: boolean; text?: string } };
    return part.outcome !== undefined;
  }, 'stale job_stop approval card to record failure');
  const afterCard3 = t.messages.get(cardId3)!.parts[0] as { outcome?: { ok: boolean; text?: string } };
  assert.equal(afterCard3.outcome?.ok, false);
  assert.match(afterCard3.outcome?.text ?? '', /没有这个任务/);
});

test('instances.job_check removes orphan check tasks for that jobId only and leaves live or unrelated tasks intact', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const topic = t.topics.create({ title: 'orphan check cleanup' });
  const entry = t.host.runtime.get('entry');
  const background = t.host.runtime.get('background');

  const { id: liveId } = await entry.invoke('instances.job_start', {
    topicId: topic.id, command: longCommand, checkEvery: 30,
  }) as { id: string };
  await until(() => openJobs(t).some((j) => j.jobId === liveId && j.checkTaskId), 'live job check registered');
  const liveCheckId = openJobs(t).find((j) => j.jobId === liveId)!.checkTaskId!;

  const { id: doneId } = await entry.invoke('instances.job_start', {
    topicId: topic.id, command: 'exit 0', checkEvery: 30,
  }) as { id: string };
  await until(() => !background.get(doneId) && openJobs(t).every((j) => j.jobId !== doneId), 'completed job settled');

  const orphan1 = await entry.invoke('schedule.create', {
    when: { kind: 'every', minutes: 4 },
    op: 'instances.job_check', args: { jobId: doneId }, topicId: topic.id, about: 'completed orphan',
  }) as { id: string };
  const orphan2 = await entry.invoke('schedule.create', {
    when: { kind: 'every', minutes: 4 },
    op: 'instances.job_check', args: { jobId: 'job_missing_other' }, topicId: topic.id, about: 'other orphan',
  }) as { id: string };
  const reminder = await entry.invoke('schedule.create', {
    when: { kind: 'every', minutes: 60 },
    op: 'schedule.remind', args: { id: topic.id, content: 'unrelated reminder' }, topicId: topic.id, about: 'keep me',
  }) as { id: string };

  // Running the orphan task itself through schedule.run cleans it up cleanly and returns completed.
  const ran = await entry.invoke('schedule.run', { id: orphan1.id }) as { outcome?: string };
  assert.equal(ran.outcome, 'completed');
  const afterFirst = (await checks(t, topic.id)).map((task) => task.id);
  assert.equal(afterFirst.includes(orphan1.id), false, 'orphan1 should be removed by job_check');
  assert.equal(afterFirst.includes(orphan2.id), true, 'job_check(doneId) should only remove checks matching doneId');
  assert.equal(afterFirst.includes(liveCheckId), true, 'live job check must stay');
  assert.equal(afterFirst.includes(reminder.id), true, 'unrelated schedule task must stay');

  // Direct instances.job_check removes orphan2 as well.
  await entry.invoke('instances.job_check', { jobId: 'job_missing_other' });
  const afterSecond = (await checks(t, topic.id)).map((task) => task.id);
  assert.deepEqual(new Set(afterSecond), new Set([liveCheckId, reminder.id]));

  await entry.invoke('instances.job_stop', { id: liveId });
  await until(() => openJobs(t).length === 0, 'live job stopped');
});

test('startup reconciliation sweeps orphan job_check tasks including crash-window and disabled checks', async (test) => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'startup orphan sweep' });
  const entry = t.host.runtime.get('entry');
  const background = t.host.runtime.get('background');

  const { id: completedId } = await entry.invoke('instances.job_start', {
    topicId: topic.id, command: 'exit 0', checkEvery: 30,
  }) as { id: string };
  await until(() => !background.get(completedId) && openJobs(t).every((j) => j.jobId !== completedId), 'completed job settled');

  const { id: crashWindowId } = await entry.invoke('instances.job_start', {
    topicId: topic.id, command: longCommand, checkEvery: 30,
  }) as { id: string };
  await until(() => openJobs(t).some((j) => j.jobId === crashWindowId && j.checkTaskId), 'crashWindow check registered');

  const orphanEnabled = await entry.invoke('schedule.create', {
    when: { kind: 'every', minutes: 4 },
    op: 'instances.job_check', args: { jobId: completedId }, topicId: topic.id, about: 'stale enabled check',
  }) as { id: string };
  const orphanDisabled = await entry.invoke('schedule.create', {
    when: { kind: 'every', minutes: 10 },
    op: 'instances.job_check', args: { jobId: 'job_disabled_orphan' }, topicId: topic.id, about: 'stale disabled check',
  }) as { id: string };
  await entry.invoke('schedule.update', { id: orphanDisabled.id, enabled: false });
  const reminder = await entry.invoke('schedule.create', {
    when: { kind: 'every', minutes: 60 },
    op: 'schedule.remind', args: { id: topic.id, content: 'keep across restart' }, topicId: topic.id,
  }) as { id: string };

  // Simulate crash between schedule.create and writing checkTaskId back to open.json.
  const openFile = join(t.home, 'data', 'background', 'open.json');
  writeFileSync(openFile, JSON.stringify([{ jobId: crashWindowId, topicId: topic.id }]));
  await t.close(true);

  const next = await testHost(t.home);
  test.after(() => next.close());
  assert.deepEqual(openJobs(next), []);
  const remaining = await checks(next, topic.id);
  assert.deepEqual(remaining.map((task) => task.id), [reminder.id]);
  assert.equal(remaining.some((task) => task.id === orphanEnabled.id || task.id === orphanDisabled.id), false);
});

test('re-enabling schedule reconciles pending open checks and sweeps orphan job_check tasks', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const topic = t.topics.create({ title: 'schedule re-enable sweep' });
  const entry = t.host.runtime.get('entry');
  const background = t.host.runtime.get('background');

  const { id: stoppedWhileDisabled } = await entry.invoke('instances.job_start', {
    topicId: topic.id, command: longCommand, checkEvery: 30,
  }) as { id: string };
  await until(() => openJobs(t).some((j) => j.jobId === stoppedWhileDisabled && j.checkTaskId), 'check registered');
  const orphan = await entry.invoke('schedule.create', {
    when: { kind: 'every', minutes: 30 },
    op: 'instances.job_check', args: { jobId: 'job_preexisting_orphan' }, topicId: topic.id, about: 'orphan before disable',
  }) as { id: string };
  const reminder = await entry.invoke('schedule.create', {
    when: { kind: 'every', minutes: 60 },
    op: 'schedule.remind', args: { id: topic.id, content: 'stay after re-enable' }, topicId: topic.id,
  }) as { id: string };

  await entry.invoke('host.plugin_switch', { name: 'schedule', action: 'disable' });
  await entry.invoke('instances.job_stop', { id: stoppedWhileDisabled });
  await until(() => !background.get(stoppedWhileDisabled), 'stopped job exited while schedule disabled');
  assert.equal(openJobs(t).some((j) => j.jobId === stoppedWhileDisabled), true, 'open entry waits for schedule recovery');

  await entry.invoke('host.plugin_switch', { name: 'schedule', action: 'enable' });
  const tasksFile = join(t.home, 'data', 'schedule', 'tasks.json');
  await until(() => {
    if (openJobs(t).length !== 0) return false;
    const saved = JSON.parse(readFileSync(tasksFile, 'utf8')) as Task[];
    return saved.filter((task) => task.topicId === topic.id).length === 1;
  }, 'pending and orphan checks swept on schedule enable');
  const remaining = await checks(t, topic.id);
  assert.deepEqual(remaining.map((task) => task.id), [reminder.id]);
  assert.equal(remaining.some((task) => task.id === orphan.id), false);
});
