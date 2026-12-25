import { ArgsError, describeCondition, evaluateCondition, HttpError, type When } from 'hostlet/sdk';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { address } from '../src/core/address.ts';
import { object } from '../src/core/ops.ts';
import type { CalendarEvent, Run, Task } from '../src/plugins/schedule/index.ts';
import { combineDaySpan, describeEventSpan, eventCoversDay, readEventReminder, readEventSpan } from '../src/plugins/schedule/events.ts';
import {
  formatOpArgsSummary, formatResultExcerpt, formatStepsSummary, readTaskNotify, readTaskSteps,
} from '../src/plugins/schedule/notify.ts';
import { between, describe, lastDue, nextAfter, readWhen } from '../src/plugins/schedule/when.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import { mention, pauseTurnInput, runSessionMcp, testHost, until } from './helpers.ts';

type Host = Awaited<ReturnType<typeof testHost>>;
type RunView = Run & { title?: string; outcome: string; late: boolean };

async function api(t: Host, method: string, path: string, body?: unknown) {
  const response = await fetch(t.host.url + path, { method, headers: body === undefined ? undefined : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
const taskURL = '/api/schedule/tasks';
const at = (text: string) => new Date(text).getTime();
const ymd = (day: Date) => [day.getFullYear(), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0')].join('-');
const dayURL = (date: Date | number = Date.now()) => '/api/schedule/day?date=' + ymd(new Date(date));
const scheduleDir = (home: string) => join(home, 'plugins', 'schedule');
const tasksFile = (home: string) => join(scheduleDir(home), 'tasks.json');
const readTasks = (home: string): Task[] => JSON.parse(readFileSync(tasksFile(home), 'utf8'));
const runsFile = (home: string) => join(scheduleDir(home), 'runs.jsonl');
const runRows = (home: string): Run[] => existsSync(runsFile(home)) ? readFileSync(runsFile(home), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
const message = (id: string, content: string, target = 'owner') => ({ topicId: id, op: 'schedule.remind',
  args: { id, content, targets: [target] } });
const nextHour = (): When => ({ kind: 'once', at: Date.now() + 3_600_000 });

async function create(t: Host, fields: object, when = nextHour()): Promise<Task> {
  const result = await api(t, 'POST', taskURL, { when, ...fields });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

async function wake(t: Host, topicId: string, memberId: string, minutes: number) {
  const [server] = (await runSessionMcp(t.host.runtime, { topicId, member: t.members.get(memberId)! })).filter((one) => one.name === 'hostlet');
  const { body } = await apiWithToken(server!.url!, server!.headers!, { minutes, note: 'check again' });
  const text = body.result.content[0].text;
  assert.match(text, /已约定/);
  return /task_\w+/.exec(text)![0];
}

async function apiWithToken(url: string, headers: Record<string, string>, args: object) {
  const response = await fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wake_later', arguments: args } }) });
  return { body: await response.json() };
}

test('a reminder with no explicit recipient uses the topic default', async (suite) => {
  const t = await testHost();
  suite.after(() => t.close());
  const member = t.members.save({ name: 'Default', handle: 'default', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Reminder conversation', defaultMember: member.id });
  t.a2a.hold(true);
  const { status } = await api(t, 'POST', '/api/schedule/remind', { id: topic.id, content: 'Take a look when ready' });
  assert.equal(status, 200);
  const [reminder] = t.messages.page(topic.id, { limit: 1 });
  assert.deepEqual([reminder?.from.id, reminder?.to], ['schedule:reminder', [member.id]]);
  const explicitEmpty = await api(t, 'POST', '/api/schedule/remind', { id: topic.id, content: 'Another reminder', targets: [] });
  assert.equal(explicitEmpty.status, 200);
  assert.deepEqual(t.messages.page(topic.id, { limit: 1 })[0]?.to, [member.id]);
});

test('when a task is due next follows from its rule: once, every so many minutes, a time of day on every day or on some days of the week', () => {
  assert.equal(nextAfter({ kind: 'once', at: 1000 }, 999), 1000);
  assert.equal(nextAfter({ kind: 'once', at: 1000 }, 1000), null, 'a single time that has passed is not due again');

  const every: When = { kind: 'every', minutes: 30, from: at('2026-11-23T10:00') };
  assert.equal(nextAfter(every, at('2026-11-23T10:00')), at('2026-11-23T10:30'));
  assert.equal(nextAfter(every, at('2026-11-23T10:29:59')), at('2026-11-23T10:30'));
  assert.equal(nextAfter(every, at('2026-11-23T10:30')), at('2026-11-23T11:00'));
  assert.equal(nextAfter(every, at('2026-11-23T08:00')), at('2026-11-23T10:30'), 'not before one step after where it starts');
  assert.equal(between(every, at('2026-11-23T00:00'), at('2026-11-24T00:00')).length, 27, '10:30 … 23:30');
  assert.deepEqual(lastDue(every, at('2026-11-23T10:30'), at('2026-11-23T12:10')), { due: at('2026-11-23T12:00'), missed: 3 });
  assert.deepEqual(lastDue(every, at('2026-11-23T10:30'), at('2026-11-23T10:30:20')), { due: at('2026-11-23T10:30'), missed: 0 });

  const daily: When = { kind: 'daily', time: '09:00' };
  assert.equal(nextAfter(daily, at('2026-11-23T08:00')), at('2026-11-23T09:00'));
  assert.equal(nextAfter(daily, at('2026-11-23T09:00')), at('2026-11-24T09:00'));
  assert.deepEqual(lastDue(daily, at('2026-11-20T09:00'), at('2026-11-23T08:00')), { due: at('2026-11-22T09:00'), missed: 2 });

  const weekly: When = { kind: 'daily', time: '09:00', days: [1, 3] };   // 2026-11-23 is a Monday
  assert.equal(nextAfter(weekly, at('2026-11-23T09:00')), at('2026-11-25T09:00'));
  assert.equal(nextAfter(weekly, at('2026-11-25T09:00')), at('2026-11-30T09:00'));
  assert.equal(between(weekly, at('2026-11-01T00:00'), at('2026-12-01T00:00')).length, 9, 'five Mondays and four Wednesdays');

  const now = at('2026-11-23T12:00');
  assert.deepEqual(readWhen({ kind: 'once', at: '2026-11-23T18:00' }, now), { kind: 'once', at: at('2026-11-23T18:00') });
  assert.deepEqual(readWhen({ kind: 'every', minutes: 5 }, now), { kind: 'every', minutes: 5, from: now });
  assert.deepEqual(readWhen({ kind: 'daily', time: '09:00', days: [3, 1, 1] }, now), { kind: 'daily', time: '09:00', days: [1, 3] });
  assert.deepEqual(readWhen({ kind: 'daily', time: '09:00', days: [0, 1, 2, 3, 4, 5, 6] }, now), { kind: 'daily', time: '09:00' });
  for (const bad of [{ kind: 'once', at: now - 1 }, { kind: 'once' }, { kind: 'every', minutes: 0 }, { kind: 'daily', time: '9:00' }, { kind: 'daily', time: '09:00', days: [7] }, { kind: 'daily', time: '09:00', days: [] }, { kind: 'cron', expression: '* * * * *' }, undefined]) {
    assert.throws(() => readWhen(bad, now), `refused: ${JSON.stringify(bad)}`);
  }
  assert.equal(describe({ kind: 'every', minutes: 120, from: 0 }), '每隔 2 小时');
  assert.equal(describe({ kind: 'every', minutes: 45, from: 0 }), '每隔 45 分钟');
  assert.equal(describe(daily), '每天 09:00');
  assert.equal(describe(weekly), '每周一、三 09:00');
});

test('scheduled operations may be global and both the task and calendar searches use operation metadata', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Reports' });
  const global = await create(t, { op: 'host.status', about: 'Host health', ref: 'system' });
  const local = await create(t, { ...message(topic.id, 'check the reports'), about: 'Report reminder' });
  assert.equal(global.topicId, undefined);
  assert.deepEqual(global.args, {});
  assert.deepEqual((await api(t, 'GET', taskURL + '?q=host%20health')).body.map((task: Task) => task.id), [global.id]);
  assert.deepEqual((await api(t, 'GET', taskURL + '?topic=' + topic.id)).body.map((task: Task) => task.id), [local.id]);
  const date = ymd(new Date(local.next));
  assert.deepEqual((await api(t, 'GET', '/api/schedule/day?date=' + date + '&q=check%20the%20reports')).body.due.map((run: Run) => run.taskId), [local.id]);
  assert.deepEqual((await api(t, 'GET', '/api/schedule/days?from=' + date + '&to=' + date + '&topic=' + topic.id)).body, [{ date, tasks: 1 }]);
  assert.equal((await api(t, 'POST', taskURL, { when: nextHour(), op: 'unknown.op' })).status, 400);
  assert.equal((await api(t, 'POST', taskURL, { when: nextHour(), op: 'host.status', args: [] })).status, 400);
  assert.equal((await api(t, 'POST', taskURL, { when: nextHour(), topicId: topic.id, memberId: 'owner', text: 'old action' })).status, 400);
  await t.close();
});

test('calendar day counts are enabled distinct tasks still due that day', async () => {
  const t = await testHost();
  await create(t, { op: 'host.status', about: 'count-fixture every ten minutes' }, { kind: 'every', minutes: 10, from: Date.now() });
  const daily = await create(t, { op: 'host.status', about: 'count-fixture daily' }, { kind: 'daily', time: '09:00' });
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const daysURL = (day: Date) => '/api/schedule/days?from=' + ymd(day) + '&to=' + ymd(day) + '&q=count-fixture';
  assert.deepEqual((await api(t, 'GET', daysURL(tomorrow))).body, [{ date: ymd(tomorrow), tasks: 2 }]);
  assert.deepEqual((await api(t, 'GET', daysURL(yesterday))).body, [{ date: ymd(yesterday), tasks: 0 }]);
  const update = await api(t, 'PATCH', taskURL + '/' + daily.id, { enabled: false });
  assert.equal(update.status, 200, JSON.stringify(update.body));
  assert.deepEqual((await api(t, 'GET', daysURL(tomorrow))).body, [{ date: ymd(tomorrow), tasks: 1 }]);
  await t.close();
});

test('wake_later uses a built-in message operation and reaches the requesting member', async () => {
  const t = await testHost();
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Reminder' });
  const id = await wake(t, topic.id, member.id, 0);
  await until(() => runRows(t.home).some(({ taskId, ok }) => taskId === id && ok), 'the reminder to dispatch');
  const dispatched = runRows(t.home).find(({ taskId, ok }) => taskId === id && ok)!;
  const run = (await api(t, 'GET', dayURL(dispatched.at))).body.ran.find((row: Run) => row.taskId === id) as RunView;
  assert.deepEqual([run.by, run.op, run.args!.targets, run.outcome], [member.id, 'schedule.remind', [member.id], 'completed']);
  assert.equal(run.args!.from, undefined);
  assert.match(run.open!, new RegExp('^chat-' + topic.id + '/msg_'));
  assert.equal(t.history(topic.id)[0], 'reminder: check again', 'the note comes back as it was written');
  assert.deepEqual([run.about, run.title], [undefined, 'check again']);
  await t.close();
});

test('a task is called by its own name, else the first line of what it sends, else what it runs', async (suite) => {
  const t = await testHost();
  suite.after(() => t.close());
  const topic = t.topics.create({ title: 'Titles' });
  const long = '🔔'.repeat(61);
  const titles = [
    [{ ...message(topic.id, '开会了\n带上电脑'), about: '晨会' }, '晨会'],
    [message(topic.id, '\n  开会了  吧\n带上电脑'), '开会了 吧'],
    [message(topic.id, long), '🔔'.repeat(60) + '…'],
    [{ topicId: topic.id, op: 'topics.list', args: {}, notify: { content: '列完了\n看一眼' } }, '列完了'],
    [{ topicId: topic.id, op: 'topics.list', args: {} }, undefined],
  ] as const;
  for (const [fields, title] of titles) {
    const task = await create(t, fields as never) as Task & { title?: string };
    assert.equal(task.title, title);
    assert.equal('title' in readTasks(t.home).find((one) => one.id === task.id)!, false, 'the title is worked out, not stored');
  }
});

test('wake_later lands on main line with source floor link by default, breaks chain inheritance, and supports explicit replyTo', async (test) => {
  const t = await testHost();
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Floor reminder' });
  const resume = pauseTurnInput(t);
  test.after(resume);
  const root = t.say(topic.id, `${mention('ann')} 之后继续\n!say NO_REPLY`).message;
  const id = await wake(t, topic.id, member.id, 60);
  const defaultTask = readTasks(t.home).find((task) => task.id === id);
  assert.equal(defaultTask?.args?.thread, undefined);
  assert.equal(defaultTask?.args?.fromThread, root.id);
  // Explicit replyTo puts the reminder inside the target floor.
  const server = (await runSessionMcp(t.host.runtime, { topicId: topic.id, member: t.members.get(member.id)! })).find((s) => s.name === 'hostlet')!;
  const callWake = async (args: Record<string, unknown>) => {
    const res = await fetch(server.url!, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...server.headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wake_later', arguments: args } }),
    });
    const { result } = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
    assert.notEqual(result.isError, true, result.content[0]?.text);
    return result.content[0]!.text.match(/task_[a-z0-9]+/)![0];
  };
  const explicitId = await callWake({ minutes: 60, note: '回原楼汇报', replyTo: root.id });
  resume();
  await until(() => t.a2a.live(topic.id).length === 0, 'the originating turn to finish');
  await t.close(true);

  const restarted = await testHost(t.home);
  const run = await api(restarted, 'POST', taskURL + '/' + id + '/run');
  assert.equal(run.status, 200, JSON.stringify(run.body));
  const reminder = restarted.messages.page(topic.id).find((m) => m.from.id === 'schedule:reminder');
  assert.deepEqual([reminder?.thread, reminder?.to, reminder?.threadable], [null, [member.id], false]);
  assert.ok(reminder?.parts.some((part) => part.type === 'reference' && part.dir === 'in' && part.address === `chat-${topic.id}/${root.id}`));
  await until(() => restarted.a2a.live(topic.id).length === 0, 'the reminder turn to finish');
  const reply = restarted.messages.page(topic.id).at(-1)!;
  assert.deepEqual([reply.thread, reply.replyTo, reply.read], [null, null, [reminder!.id]]);

  // Re-scheduling from a main-line reminder turn does NOT inherit any source floor.
  const resumeSecond = pauseTurnInput(restarted);
  test.after(resumeSecond);
  const secondRun = await api(restarted, 'POST', taskURL + '/' + id + '/run');
  assert.equal(secondRun.status, 200);
  const secondId = await wake(restarted, topic.id, member.id, 60);
  assert.equal(readTasks(restarted.home).find((task) => task.id === secondId)?.args?.fromThread, undefined);
  resumeSecond();
  await until(() => restarted.a2a.live(topic.id).length === 0, 'second reminder turn to finish');

  // Explicit replyTo task delivers into the requested floor.
  const explicitRun = await api(restarted, 'POST', taskURL + '/' + explicitId + '/run');
  assert.equal(explicitRun.status, 200, JSON.stringify(explicitRun.body));
  const explicitReminder = restarted.messages.page(topic.id).find((m) => m.from.id === 'schedule:reminder' && m.content.includes('回原楼汇报'));
  assert.deepEqual([explicitReminder?.thread, explicitReminder?.to], [root.id, [member.id]]);
  await until(() => restarted.a2a.live(topic.id).length === 0, 'explicit reminder turn to finish');
  const explicitReply = restarted.messages.page(topic.id).at(-1)!;
  assert.deepEqual([explicitReply.thread, explicitReply.replyTo], [root.id, explicitReminder!.id]);
  await restarted.close();
});

test('a member-owned task uses the member operation permissions when an owner edits its binding', async () => {
  const calls: unknown[] = [];
  const fixture: Plugin = {
    name: 'scheduled-member-identity',
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.effect(entry.group('identity_fixture', 'schedule test'));
      ctx.effect(entry.op({
        name: 'identity_fixture.capture', about: 'Capture the caller', agent: true, topic: 'id',
        input: object({ id: { type: 'string' } }, ['id']),
        http: ['POST', '/api/plugins/identity_fixture/capture'],
        run({ id }, caller) { calls.push([id, caller.member?.id, caller.topicId]); },
      }));
    },
  };
  const t = await testHost(undefined, [fixture]);
  const topic = t.topics.create({ title: 'Here' });
  const other = t.topics.create({ title: 'Elsewhere' });
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const id = await wake(t, topic.id, member.id, 60);
  const path = taskURL + '/' + id;
  assert.equal((await api(t, 'PATCH', path, { op: 'identity_fixture.capture', args: {} })).status, 200);
  assert.equal((await api(t, 'POST', path + '/run')).status, 200);
  assert.deepEqual(calls, [[topic.id, member.id, topic.id]]);
  assert.equal((await api(t, 'PATCH', path, { args: { id: other.id } })).status, 200);
  assert.match((await api(t, 'POST', path + '/run')).body.error, /不带 id/);
  assert.equal(calls.length, 1);
  await t.close();
});

test('an asynchronous operation records its start and completion, keeps its next time, and refuses overlap', async () => {
  let finish!: (result: { open: string }) => void;
  const work = new Promise<{ open: string }>((resolve) => { finish = resolve; });
  const fixture: Plugin = {
    name: 'scheduled-async-operation',
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.effect(entry.group('async_fixture', 'schedule test'));
      ctx.effect(entry.op({ name: 'async_fixture.run', about: 'Run async work', http: ['POST', '/api/plugins/async_fixture/run'], run: () => work }));
    },
  };
  const t = await testHost(undefined, [fixture]);
  await t.host.runtime.disable('signals');
  const task = await create(t, { op: 'async_fixture.run' }, { kind: 'every', minutes: 20, from: Date.now() });
  const path = taskURL + '/' + task.id;
  assert.equal((await api(t, 'PATCH', path, { enabled: false })).status, 200);
  const running = api(t, 'POST', path + '/run');
  const taskRuns = () => runRows(t.home).filter(({ taskId }) => taskId === task.id);
  await until(() => taskRuns().length > 0, 'start record');
  const started = taskRuns()[0]!;
  const startedId = started.id;
  // Running state appears on the task row above; the day's run history lists only finished records.
  const activeTask = (await api(t, 'GET', taskURL)).body.find((one: Task & { running?: boolean }) => one.id === task.id);
  assert.equal(activeTask.running, true);
  assert.deepEqual((await api(t, 'GET', dayURL(started.at))).body.ran, []);
  assert.equal((await api(t, 'DELETE', '/api/schedule/runs/' + startedId)).status, 409);
  assert.equal((await api(t, 'POST', path + '/run')).status, 409);
  finish({ open: 'schedule' });
  const result = await running;
  assert.deepEqual([result.status, result.body.id, result.body.outcome, result.body.open], [200, startedId, 'completed', 'schedule']);
  const [finished] = (await api(t, 'GET', dayURL(started.at))).body.ran as RunView[];
  assert.deepEqual([finished!.id, finished!.manual, finished!.outcome, finished!.open], [startedId, true, 'completed', 'schedule']);
  assert.deepEqual(taskRuns().map(({ id, ok }) => [id, ok]), [[startedId, undefined], [startedId, true]]);
  const taskAfter = readTasks(t.home).find(({ id }) => id === task.id)!;
  assert.deepEqual([taskAfter.enabled, taskAfter.next], [false, task.next]);
  const taskViewAfter = (await api(t, 'GET', taskURL)).body.find((one: Task & { running?: boolean; last?: RunView }) => one.id === task.id);
  assert.equal(taskViewAfter.running, false);
  assert.equal(taskViewAfter.last?.id, startedId);
  await t.close();
});

test('scheduled background commands record dispatch and keep their process result in the background history', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Command output' });
  const command = `node -e "console.log(['hello', 'from', 'the', 'topic'].join(' '))"`;
  const task = await create(t, { op: 'instances.job_start', args: { topicId: topic.id, command }, topicId: topic.id });
  const dispatched = await api(t, 'POST', taskURL + '/' + task.id + '/run');
  assert.deepEqual([dispatched.status, dispatched.body.ok, dispatched.body.open], [200, true, address.topic(topic.id)]);
  await until(() => t.history(topic.id).some((line) => line.includes('hello from the topic')), 'background completion');
  const { body: [job] } = await api(t, 'GET', '/api/jobs?topic=' + topic.id + '&history=true');
  assert.deepEqual([job.status, job.code, job.memberId], ['completed', 0, 'owner']);
  assert.equal(runRows(t.home).filter(({ taskId }) => taskId === task.id).length, 2);
  await t.close();
});

test('automatic failure disables the task and notifies the owner, while manual failure is recorded quietly', async ({ mock }) => {
  const t = await testHost();
  await t.host.runtime.disable('signals');
  const now = Date.now();
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const topic = t.topics.create({ title: 'Removed recipient' });
  const task = await create(t, { ...message(topic.id, 'test failure', 'removed-member'), about: 'Notification setup' }, { kind: 'every', minutes: 1, from: now });
  const path = taskURL + '/' + task.id;
  assert.equal((await api(t, 'POST', path + '/run')).status, 400);
  const notices = t.host.runtime.get('notices');
  assert.equal(notices.list().some((n) => n.key === 'schedule:' + task.id), false);
  mock.timers.tick(60_000);
  const tasks = (await api(t, 'GET', taskURL)).body;
  assert.equal(tasks.find(({ id }: Task) => id === task.id).enabled, false);
  assert.match(notices.list().find((n) => n.key === 'schedule:' + task.id)!.text, /执行失败.*成员已经不在了.*已停用.*Notification setup/);
  assert.equal(t.history(topic.id).length, 0);
  t.topics.archive(topic.id);
  assert.equal(notices.list().some((n) => n.key === 'schedule:' + task.id), false);
  assert.equal(readTasks(t.home).find((row) => row.id === task.id)!.enabled, false);
  mock.timers.reset();
  await t.close();
});

test('archiving a subtree cancels its pending work immediately and preserves calendar and run history', async (suite) => {
  const t = await testHost();
  suite.after(() => t.close());
  // Advancing across 09:00 must not run the unrelated daily feed sync in this fixture.
  await t.host.runtime.disable('signals');
  const parent = t.topics.create({ title: 'Closing project' });
  const child = t.topics.create({ title: 'Child', parentId: parent.id });
  const elsewhere = t.topics.create({ title: 'Other project' });
  const now = Date.now();
  suite.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const repeat = await create(t, message(parent.id, 'from parent'), { kind: 'every', minutes: 1, from: now });
  const once = await create(t, message(child.id, 'from child'), { kind: 'once', at: now + 10_000 });
  const other = await create(t, message(elsewhere.id, 'outside'));
  const global = await create(t, { op: 'host.status' });
  const run = await api(t, 'POST', taskURL + '/' + repeat.id + '/run');
  assert.equal(run.body.ok, true);

  const entry = t.host.runtime.get('entry');
  const reminder = (title: string, at: number, topicId?: string) => entry.invoke('schedule.event_create', {
    title, start: now + 120_000, remind: { at }, topicId,
  }) as Promise<CalendarEvent>;
  const pending = await reminder('Child event', now + 30_000, child.id);
  const delivered = await reminder('Earlier reminder', now + 1_000, child.id);
  const globalEvent = await reminder('Global event', now + 3_600_000);
  suite.mock.timers.tick(1_000);
  const eventRows = () => entry.invoke('schedule.events', {}) as Promise<CalendarEvent[]>;
  const sent = (await eventRows()).find((event) => event.id === delivered.id)!;
  assert.ok(sent.remind?.sentAt);
  const rowsBeforeArchive = runRows(t.home);
  const notices = t.host.runtime.get('notices');
  for (const task of [repeat, other]) notices.add({ from: { kind: 'member', id: 'schedule' }, key: 'schedule:' + task.id, text: '上次执行失败' });

  t.topics.archive(parent.id);
  const ids = () => readTasks(t.home).map((task) => task.id);
  assert.ok(!ids().includes(repeat.id) && !ids().includes(once.id));
  assert.ok(ids().includes(other.id) && ids().includes(global.id));
  assert.equal(notices.list().some((n) => n.key === 'schedule:' + repeat.id), false);
  assert.ok(notices.list().some((n) => n.key === 'schedule:' + other.id));
  const events = await eventRows();
  assert.equal(events.find((event) => event.id === pending.id)!.remind, undefined);
  assert.deepEqual(events.find((event) => event.id === delivered.id)!.remind, sent.remind);
  assert.ok(events.find((event) => event.id === globalEvent.id)!.remind);
  assert.ok((await api(t, 'GET', dayURL(run.body.at) + '&topic=' + parent.id)).body.ran.some((row: Run) => row.id === run.body.id));
  assert.equal((await api(t, 'POST', taskURL, { ...message(child.id, 'archived'), when: nextHour() })).status, 400);
  t.topics.unarchive(parent.id);
  suite.mock.timers.tick(120_000);
  assert.deepEqual(runRows(t.home), rowsBeforeArchive);
  assert.equal(t.messages.page(child.id).filter((m) => m.from.id === 'schedule:reminder').length, 1);
});

test('clear_pending requires an exact topic and applies member ownership to tasks and event reminders', async (suite) => {
  const t = await testHost();
  suite.after(() => t.close());
  const topic = t.topics.create({ title: 'Standby' });
  const child = t.topics.create({ title: 'Child stays active', parentId: topic.id });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const own = await wake(t, topic.id, ann.id, 60);
  const other = await wake(t, topic.id, bob.id, 60);
  const separate = await wake(t, child.id, ann.id, 60);
  const paused = await create(t, message(topic.id, 'intentionally paused'));
  await api(t, 'PATCH', taskURL + '/' + paused.id, { enabled: false });
  const entry = t.host.runtime.get('entry');
  const at = Date.now() + 3_600_000;
  const event = (member: typeof ann) => entry.invoke('schedule.event_create', {
    title: member.name, start: at, remind: { at },
  }, { member, topicId: topic.id }) as Promise<CalendarEvent>;
  const annEvent = await event(ann);
  const bobEvent = await event(bob);
  const caller = { member: ann, topicId: topic.id };
  const clear = (args: object) => entry.invoke('schedule.clear_pending', args, caller);
  await assert.rejects(() => clear({}), /topicId/);
  await assert.rejects(() => clear({ topicId: child.id }), /批准|范围/);
  assert.deepEqual(await clear({ topicId: topic.id }), { tasks: 1, reminders: 1 });
  assert.deepEqual(await clear({ topicId: topic.id }), { tasks: 0, reminders: 0 });
  const tasks = readTasks(t.home).map((task) => task.id);
  assert.equal(tasks.includes(own), false);
  assert.ok(tasks.includes(other) && tasks.includes(separate) && tasks.includes(paused.id));
  const events = await entry.invoke('schedule.events', {}) as CalendarEvent[];
  assert.equal(events.find((one) => one.id === annEvent.id)!.remind, undefined);
  assert.equal(events.find((one) => one.id === bobEvent.id)!.remind?.at, at);
  const owner = await api(t, 'DELETE', '/api/schedule/topics/' + topic.id + '/pending');
  assert.deepEqual(owner, { status: 200, body: { tasks: 1, reminders: 1 } });
  assert.equal(t.topics.isArchived(topic.id), false);
  assert.ok(readTasks(t.home).some((task) => task.id === paused.id && !task.enabled));
});

test('schedule clears a topic archived while the plugin was stopped before catching up overdue work', async (suite) => {
  const t = await testHost();
  suite.after(() => t.close());
  const topic = t.topics.create({ title: 'Archived offline' });
  const runtime = t.host.runtime;
  await runtime.disable('signals');
  const now = Date.now();
  suite.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const task = await create(t, message(topic.id, 'overdue wake'), { kind: 'once', at: now + 1_000 });
  const input = { title: 'Archived offline', start: now + 1_000, topicId: topic.id, remind: { at: now + 1_000 } };
  const event = await runtime.get('entry').invoke('schedule.event_create', input) as CalendarEvent;
  await runtime.disable('schedule');
  t.topics.archive(topic.id);
  suite.mock.timers.tick(5_000);
  await runtime.enable('schedule');
  assert.ok(!readTasks(t.home).some((row) => row.id === task.id));
  const events = await runtime.get('entry').invoke('schedule.events', {}) as CalendarEvent[];
  assert.equal(events.find((row) => row.id === event.id)!.remind, undefined);
  suite.mock.timers.tick(5_000);
  assert.deepEqual(runRows(t.home), []);
  assert.equal(t.messages.page(topic.id).length, 0);
});

test('disabling schedule stops a pending run before the next operation or any late writes', async (suite) => {
  const t = await testHost();
  await t.host.runtime.disable('signals');
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  let followups = 0;
  const entry = t.host.runtime.get('entry');
  const unregisterWait = entry.op({
    name: 'schedule.test_wait', about: '等待测试释放', input: object({}), http: ['POST', '/api/schedule/test-wait'],
    run: () => {
      started.resolve();
      return pending.promise;
    },
  });
  const unregisterNext = entry.op({
    name: 'schedule.test_next', about: '记录后续步骤', input: object({}), http: ['POST', '/api/schedule/test-next'],
    run: () => {
      followups++;
    },
  });
  suite.after(async () => {
    pending.resolve();
    unregisterWait();
    unregisterNext();
    await t.close();
  });

  const task = await create(t, {
    steps: [
      { as: 'first', op: 'schedule.test_wait', args: {} },
      { as: 'next', op: 'schedule.test_next', args: {} },
    ],
  });
  const result = entry.invoke('schedule.run', { id: task.id });
  await started.promise;
  const before = runRows(t.home);
  assert.deepEqual(before.map(({ taskId }) => taskId), [task.id]);
  let interrupted = false;
  const rejected = assert.rejects(result, /宿主重启，操作中断/).then(
    () => {
      interrupted = true;
      return true;
    },
    (error) => error,
  );
  await t.host.runtime.disable('schedule');
  await new Promise<void>((resolve) => setImmediate(resolve));
  const interruptedAtDisable = interrupted;
  const tasksAfterDisable = readFileSync(tasksFile(t.home), 'utf8');
  pending.resolve();
  const rejection = await rejected;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(interruptedAtDisable, true);
  assert.equal(rejection, true);
  assert.equal(followups, 0);
  assert.deepEqual(runRows(t.home), before);
  assert.equal(readFileSync(tasksFile(t.home), 'utf8'), tasksAfterDisable);
});

test('failure after archive or bulk cancellation finishes the existing run without reopening a notice', async (suite) => {
  const pending = Promise.withResolvers<void>();
  const t = await testHost();
  suite.after(() => t.close());
  const runtime = t.host.runtime;
  // Advancing across 09:00 must not run the unrelated daily feed sync in this fixture.
  await runtime.disable('signals');
  const entry = runtime.get('entry');
  const unregister = entry.op({
    name: 'schedule.test_wait', about: '等待测试释放', input: object({}), http: ['POST', '/api/schedule/test-wait'],
    run: () => pending.promise,
  });
  suite.after(unregister);
  const archived = t.topics.create({ title: 'Archive during run' });
  const active = t.topics.create({ title: 'Cancel next occurrence' });
  const now = Date.now();
  suite.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const once = await create(t, { topicId: archived.id, op: 'schedule.test_wait' }, { kind: 'once', at: now + 60_000 });
  const recurring = await create(t, { topicId: active.id, op: 'schedule.test_wait' }, { kind: 'every', minutes: 1, from: now });
  suite.mock.timers.tick(60_000);
  const before = runRows(t.home);
  assert.deepEqual(before.map((run) => run.taskId).sort(), [once.id, recurring.id].sort());
  t.topics.archive(archived.id);
  assert.deepEqual(await entry.invoke('schedule.clear_pending', { topicId: active.id }), { tasks: 1, reminders: 0 });
  pending.reject(new Error('late failure'));
  const day = (await api(t, 'GET', dayURL(before[0]!.at))).body;
  for (const run of before) {
    assert.ok(day.ran.some((row: Run) => row.id === run.id && row.error === 'late failure'));
    assert.equal(runtime.get('notices').list().some((notice) => notice.key === 'schedule:' + run.taskId), false);
  }
});

test('restart reports unfinished operations and makes up the most recent overdue occurrence', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Make up a reminder' });
  const now = Date.now();
  const task = await create(t, message(topic.id, 'scheduled reminder'), { kind: 'every', minutes: 1, from: now - 5 * 60_000 });
  const stored = readTasks(t.home);
  stored.find(({ id }) => id === task.id)!.next = now - 4 * 60_000;
  const interrupted: Run = { ...message(topic.id, 'previous run'), by: 'owner', id: 'run_unfinished', taskId: task.id, at: now, due: now };
  await t.close(true);
  writeFileSync(tasksFile(t.home), JSON.stringify(stored));
  writeFileSync(runsFile(t.home), JSON.stringify(interrupted) + '\n');

  const reopened = await testHost(t.home);
  const { body } = await api(reopened, 'GET', dayURL(now));
  const interruptedRun = body.ran.find((row: Run) => row.id === interrupted.id);
  assert.deepEqual([interruptedRun?.outcome, interruptedRun?.error], ['failed', '宿主重启，操作中断']);
  await until(() => runRows(t.home).some(({ taskId, ok }) => taskId === task.id && ok), 'one overdue invocation', 6000);
  const sent = runRows(t.home).filter(({ taskId, ok }) => taskId === task.id && ok);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.missed, 4);
  assert.equal(reopened.history(topic.id).length, 1);
  await reopened.close();
});

test('a registered operation hangs off its plugin and keeps the saved schedule through both plugins restarting', async () => {
  const t = await testHost();
  const registered = async (host: Host) => (await api(host, 'GET', taskURL)).body.find((task: Task) => task.key === 'plugin:signals:refresh') as Task | undefined;
  const task = (await registered(t))!;
  assert.deepEqual(task.when, { kind: 'daily', time: '09:00' });
  const [system] = t.topics.children(null);
  assert.equal(system?.title, '系统');
  assert.equal(system?.system, true);
  const inbox = t.topics.children(system.id).find(({ plugin }) => plugin === 'signals')!;
  assert.equal(inbox?.title, '信号');
  assert.equal(inbox.pinned, true);
  assert.deepEqual(inbox.view, { main: 'signals.inbox', panel: 'chat', args: { defaultScope: 'all' } });
  assert.deepEqual([task.op, task.about, task.ref, task.topicId, task.args], ['signals.refresh', '定时刷新信号源', `chat-${inbox.id}`, undefined, {}]);
  t.topics.update(inbox.id, { title: '订阅' });
  const patch = await api(t, 'PATCH', taskURL + '/' + task.id, { when: { kind: 'every', minutes: 120 }, enabled: false });
  assert.equal(patch.status, 200);
  const verify = async (host: Host) => {
    const row = (await registered(host))!;
    assert.deepEqual([row.id, row.when, row.next, row.enabled], [task.id, patch.body.when, patch.body.next, false]);
    assert.equal(row.ref, task.ref);
    assert.equal(readTasks(host.home).filter(({ key }) => key === task.key).length, 1);
    assert.deepEqual(host.topics.children(system.id).filter(({ plugin }) => plugin === 'signals').map(({ id, title }) => ({ id, title })), [{ id: inbox.id, title: '订阅' }]);
  };
  await t.host.runtime.disable('signals');
  assert.equal(await registered(t), undefined);
  await t.host.runtime.enable('signals');
  await verify(t);
  const { runtime } = t.host;
  await runtime.disable('schedule');
  const signals = runtime.list().find(({ name }) => name === 'signals')!;
  assert.equal(signals.state, 'started');
  assert.equal(runtime.get('entry').ops().ops.some(({ name }) => name === 'signals.refresh'), true);
  await runtime.enable('schedule');
  assert.equal(runtime.list().find(({ name }) => name === 'signals')!.state, 'started');
  assert.equal(runtime.get('entry').ops().ops.some(({ name }) => name === 'signals.refresh'), true);
  await verify(t);
  await t.close(true);
  const reopened = await testHost(t.home);
  await verify(reopened);
  await reopened.close();
});

test('the schedule uses shared search and a mode select, with tasks above the selected day', () => {
  const fragment = JSON.parse(readFileSync(new URL('../src/plugins/schedule/console/pdl.json', import.meta.url), 'utf8'));
  const blocks = fragment.views['hl.schedule'].blocks;
  const bar = blocks[0];
  assert.equal(bar.type, 'toolbar');
  assert.deepEqual([bar.items[0].type, bar.items[0].use, bar.items[0].props], ['component', 'labelSearch', '$.search']);
  const modes = blocks[1].items.find((item: { id?: string }) => item.id === 'hl-sched-mode');
  assert.equal(modes.type, 'select');
  assert.equal(modes.options, '$.modes');
  assert.equal(modes.value, '$.mode');
  const [tasks, day] = blocks.filter((block: { type: string }) => block.type === 'section');
  assert.deepEqual([tasks.blocks[0].id, day.title], ['hl-sched-tasks', '$.dayTitle']);
  // The unified section keeps selected-day events and tasks in one list with aligned status and conditional switch.
  const taskRow = tasks.blocks[0].row;
  assert.equal(taskRow.inline, undefined);
  assert.equal(taskRow.swap, undefined);
  assert.ok(taskRow.aside[0].some((p: { text?: string }) => p.text === '@state'));
  assert.deepEqual(taskRow.cols.map((c: { w?: string; when?: string }) => [c.w, c.when]), [['ctl', '@canTask']]);
  assert.deepEqual(
    taskRow.acts.map((a: { icon: string; when?: string }) => [a.icon, a.when]),
    [['jump', '@go'], ['play', '@canTask'], ['edit', '@canEvent'], ['edit', '@canTask'], ['delete', '@canEvent'], ['delete', '@canTask']],
  );
  // Day history uses the same aside and keeps only the twisty inline.
  const dayRow = day.blocks[1].row;
  assert.equal(dayRow.cols, undefined);
  assert.equal(dayRow.swap, undefined);
  assert.deepEqual(dayRow.inline.map((p: { variant?: string }) => p.variant), ['twisty']);
  assert.ok(dayRow.aside[0].some((p: { text?: string }) => p.text === '@state'));
  assert.deepEqual(dayRow.acts.map((a: { icon: string }) => a.icon), ['jump', 'delete']);
  assert.ok(Array.isArray(dayRow.expand) && dayRow.expand.some((b: { type: string }) => b.type === 'kv'));
  // Run panel upcoming schedule row puts its openTab action in hover acts too
  const runRow = fragment.views['hl.schedule.run'].blocks[1].row;
  assert.equal(runRow.cols, undefined);
  assert.deepEqual(runRow.acts.map((a: { act: string }) => a.act), ['openTab']);
  // Plans expanded trail/mentions rows and Trash rows also keep icon actions in hover acts
  const plans = JSON.parse(readFileSync(new URL('../src/plugins/plans/console/pdl.json', import.meta.url), 'utf8'));
  const planRow = plans.rows[plans.views['hl.plans'].blocks.find((block: { id?: string }) => block.id === 'hl-plans')?.row];
  assert.ok(planRow);
  assert.ok(planRow.aside[0].some((p: { text?: string }) => p.text === '@state'));
  const planExpand = planRow.expand;
  const trail = planExpand.find((block: { from?: string }) => block.from === '@trail');
  const mentions = planExpand.find((block: { key?: string }) => block.key === '@mentionKey');
  assert.ok(trail && mentions);
  assert.equal(trail.row.cols, undefined);
  assert.deepEqual(trail.row.acts.map((a: { icon: string }) => a.icon), ['jump']);
  assert.equal(mentions.blocks[0].row.cols, undefined);
  assert.deepEqual(mentions.blocks[0].row.acts.map((a: { icon: string }) => a.icon), ['jump']);
  const theme = JSON.parse(readFileSync(new URL('../console/theme/theme.json', import.meta.url), 'utf8'));
  const trashRow = theme.pdl.views['page.trash'].blocks.find((block: { id?: string }) => block.id === 'hl-trash')?.row;
  assert.ok(trashRow);
  assert.equal(trashRow.cols, undefined);
  assert.deepEqual(trashRow.acts.map((a: { icon: string }) => a.icon), ['undo', 'delete']);
});

/** The console's scoped resources, as far as a view mounted alone needs them: read per scope, held as read. */
function scopedResources() {
  return (_name: string, spec: { read: (scope: string) => Promise<unknown[]> }) => {
    const held = new Map<string, unknown[]>(), listeners = new Set<(items: unknown[], change: unknown, scope: string) => void>();
    return {
      load: async (scope: string) => {
        const items = await spec.read(scope);
        held.set(scope, items);
        listeners.forEach((fn) => fn(items, { op: 'replace', items }, scope));
      },
      list: (scope: string) => held.get(scope) ?? [],
      on: (fn: (items: unknown[], change: unknown, scope: string) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
      hold: () => () => {},
    };
  };
}

/** Lightweight keyed store & lazy keyed list matching console/pdl/engine/core.js for isolated view.mjs tests. */
function scheduleKeyedUi(hooks?: { beforeRender?: (() => void)[]; onSet?: (name: string, key: string) => void }) {
  return {
    beforeRender(fn: () => void) { hooks?.beforeRender?.push(fn); },
    keyed(name: string) {
      const data = new Map<string, unknown>();
      return {
        get: (k: string) => data.get(String(k)),
        peek: (k: string) => data.get(String(k)),
        has: (k: string) => data.has(String(k)),
        set: (k: string, v: unknown) => {
          const sk = String(k);
          if (data.has(sk) && Object.is(data.get(sk), v)) return false;
          data.set(sk, v);
          hooks?.onSet?.(name, sk);
          return true;
        },
        delete: (k: string) => data.delete(String(k)),
      };
    },
    keyedList<T>(keys: string[], readItem: (key: string) => T) {
      const ks = keys.map(String);
      return new Proxy(ks.slice(), {
        get(t, prop, recv) {
          if (typeof prop === 'string' && prop.length > 0) {
            const n = Number(prop);
            if (Number.isInteger(n) && n >= 0 && n < ks.length && String(n) === prop) return readItem(ks[n]!);
          }
          return Reflect.get(t, prop, recv);
        },
      }) as unknown as T[];
    },
  };
}

test('the selected day shows finished runs while the task list shows the next execution', async () => {
  const source = readFileSync(new URL('../src/plugins/schedule/console/view.mjs', import.meta.url), 'utf8');
  const install = runInNewContext('(' + source.replace(/^export default /, '') + ')', {
    document: { addEventListener() {} }, URLSearchParams,
  });
  const now = Date.now(), date = ymd(new Date(now));
  const operation = { op: 'channel.send', at: now, due: now };
  const schedule = install({
    ...scheduleKeyedUi(),
    t: (key: string) => key,
    key: (action: string) => action,
    fail: assert.fail,
    render() {},
    shown: () => true,
    store: { get: (_key: string, value: string) => value, set() {} },
    search: { value: () => ({}), clear() {}, pick() {} },
    formatHm: () => '09:00', topicCatalog: () => [], away: () => '', cant: () => '',
    topicRef: () => null,
    route: () => ({ route: 'schedule', tab: null, topicId: null, param: null, navSeq: 0, panelWide: false }),
    resource: scopedResources(), signal: new AbortController().signal,
    async request(_method: string, path: string) {
      if (path.startsWith('/api/schedule/tasks?')) {
        return [{ ...operation, id: 'task_1', enabled: true, next: now + 3_600_000, when: { kind: 'once' } }];
      }
      if (path.startsWith('/api/schedule/day?')) {
        return {
          date,
          events: [{ id: 'evt_1', title: '华山行程', allDay: true, startDate: date, endDate: date, spanText: date, remindState: 'none' }],
          ran: ['completed', 'failed'].map((outcome) => ({ ...operation, id: outcome, outcome })),
          due: [{ ...operation, taskId: 'task_1' }],
          more: 4,
        };
      }
      return [];
    },
  });
  schedule.actions.hlSchedDay({ v: now });
  await new Promise<void>((resolve) => setImmediate(resolve));

  const view = schedule.models.hlSchedule();
  assert.deepEqual(Array.from(view.items, (row: { id: string; state: string }) => [row.id, row.state]), [
    ['completed', 'outcompleted'], ['failed', 'outfailed'],
  ]);
  assert.deepEqual(
    Array.from(view.tasks, (row: { id: string; canEvent: boolean; canTask: boolean; state: string }) => [row.id, row.canEvent, row.canTask, row.state]),
    [['evt_1', true, false, 'evtNoRemind'], ['task_1', false, true, 'waitingNext']],
  );
});

test('beside the schedule of this host stands that of each topic on another one that shows it, to be changed as far as it is open there', async () => {
  const FAR = 'share:f1/topic/top_far', source = readFileSync(new URL('../src/plugins/schedule/console/view.mjs', import.meta.url), 'utf8');
  const install = runInNewContext('(' + source.replace(/^export default /, '') + ')', { document: { addEventListener() {} }, URLSearchParams });
  const now = Date.now(), date = ymd(new Date(now)), row = { op: 'schedule.remind', enabled: true, when: { kind: 'once' } }, asked: string[] = [], failed: unknown[] = [];
  let open = ['schedule.tasks', 'schedule.update', 'schedule.create'], answers = true, scope: string | undefined, title = 'as it was';
  const written: string[] = [];
  const schedule = install({
    ...scheduleKeyedUi({ onSet: (_name, key) => written.push(key) }),
    t: (key: string) => key, key: (action: string) => action, fail: (error: unknown) => { failed.push(error); }, render() {}, topicPath: () => [], topicAddress: (id: string) => id,
    store: { get: (_key: string, value: string) => value, set() {} }, search: { value: () => ({ conds: scope ? [{ type: 'scope', id: scope }] : [] }) }, formatHm: () => '09:00', shown: (id: string) => id === 'schedule',
    topicRef: (id: string) => ({ title: id }), route: () => ({ route: 'chat', topicId: FAR, navSeq: 0 }), resource: scopedResources(), signal: new AbortController().signal,
    topicCatalog: () => [{ id: 'top_here' }, { id: FAR }], away: (id: string) => id === FAR ? FAR : '', cant: (id: string, op: string) => id === FAR && !open.includes(op) ? 'no' : '',
    async request(method: string, path: string) {
      asked.push(`${method} ${path}`);
      const far = path.includes('topic=');
      if (far && !answers) throw new Error('gone');
      if (path.startsWith('/api/schedule/tasks?')) return far ? [{ ...row, id: 'theirs', topicId: FAR, next: now + 1000 }, { ...row, id: 'mine', title, topicId: FAR, next: now + 3000 }] : [{ ...row, id: 'here', next: now + 2000 }];
      if (path.startsWith('/api/schedule/day?')) return { date, events: far ? [{ id: 'evt', title: 'E', topicId: FAR }] : [], ran: [{ ...row, id: far ? 'ran_there' : 'ran_here', at: now, due: now, ...(far ? { topicId: FAR } : {}) }], due: [], more: 0 };
      return [{ date, tasks: far ? 2 : 1, ...(far ? { events: 1, span: 'single' } : {}) }];
    },
  });
  const look = async () => { schedule.update(); await new Promise<void>((resolve) => setImmediate(resolve)); return schedule.models.hlSchedule(); };
  const rows = (list: { id: string }[], can: string) => Array.from(list, (one) => [one.id, (one as Record<string, unknown>)[can]]);
  let view = await look();
  assert.deepEqual(rows(view.tasks, 'canTask'), [['evt', false], ['theirs', true], ['here', true], ['mine', true]]);
  assert.equal(view.tasks[0].canEvent, false, 'events are not to be changed there');
  assert.deepEqual(rows(view.items, 'canRemove'), [['ran_here', true], ['ran_there', false]]);
  assert.deepEqual([view.calendar.marks.length, view.calendar.highlights[0].count], [3, 1]);

  written.length = 0;
  title = 'another';
  schedule.actions.hlSchedDay({ v: now });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual([written, schedule.models.hlSchedule().tasks[3].title], [['task:mine'], 'another'], 'of all that is shown, only what changed over there is drawn again');

  scope = 'topic';
  view = await look();
  assert.deepEqual(rows(view.tasks, 'canTask'), [['evt', false], ['theirs', true], ['mine', true]], 'narrowed to the topic, it is asked for alone');
  scope = undefined;
  open = [];
  asked.length = 0;
  view = await look();
  assert.deepEqual([rows(view.tasks, 'canTask'), asked.filter((one) => one.includes('topic='))], [[['here', true]], []]);
  open = ['schedule.tasks'];
  view = await look();
  assert.deepEqual(rows(view.tasks, 'canTask'), [['evt', false], ['theirs', false], ['here', true], ['mine', false]], 'only to be looked at');
  [open, answers] = [['schedule.tasks', 'schedule.update'], false];
  view = await look();
  assert.ok(rows(view.tasks, 'canTask').some(([id]) => id === 'here'));
  assert.deepEqual(failed, [], 'one that does not answer takes nothing from what is here');
  schedule.actions.hlSchedRun({ id: `${FAR}/schedule/task_1` });
  assert.equal(asked.at(-1), `POST /api/schedule/tasks/${encodeURIComponent(`${FAR}/schedule/task_1`)}/run`);
});

test('finished schedule runs can be deleted, follow updated plugin task refs, and expire via schedule.runKeepDays', async () => {
  const t = await testHost();
  const signalTask = (await api(t, 'GET', taskURL)).body.find((task: Task) => task.key === 'plugin:signals:refresh') as Task;
  // Keep signals registered for liveRef inheritance while preventing a 09:00 auto-run during reopen.
  assert.equal((await api(t, 'PATCH', taskURL + '/' + signalTask.id, { enabled: false })).status, 200);
  const now = Date.now();
  const dayMs = 24 * 60 * 60_000;
  const todayStart = new Date(new Date(now).getFullYear(), new Date(now).getMonth(), new Date(now).getDate()).getTime();
  const staleAt = Math.max(todayStart, now - 60_000);
  // Seed one stale-ref historical run from today, one 40-day-old run, and one run with its own open link
  const staleToday: Run = { id: 'run_stale_today', taskId: signalTask.id, op: 'signals.refresh', args: {}, about: '定时刷新信号源', ref: 'plugins/signals', by: 'plugin:signals', due: staleAt, at: staleAt, ok: true };
  const expiredOld: Run = { id: 'run_expired_old', taskId: signalTask.id, op: 'signals.refresh', args: {}, about: '定时刷新信号源', ref: 'plugins/signals', by: 'plugin:signals', due: now - 40 * dayMs, at: now - 40 * dayMs, ok: true };
  const recentManual: Run = { id: 'run_recent_del', taskId: signalTask.id, op: 'signals.refresh', args: {}, about: '定时刷新信号源', ref: 'plugins/signals', open: 'chat-custom/msg_1', by: 'plugin:signals', due: now - 10 * dayMs, at: now - 10 * dayMs, ok: true };
  await t.close(true);
  writeFileSync(runsFile(t.home), [staleToday, expiredOld, recentManual].map((r) => JSON.stringify(r)).join('\n') + '\n');

  // Reopen with default schedule.runKeepDays = 30: 40-day-old run is purged automatically on startup
  const reopened = await testHost(t.home);
  assert.deepEqual(runRows(reopened.home).map((r) => r.id).sort(), ['run_recent_del', 'run_stale_today']);

  // Historical plugin run without its own open link inherits the plugin's live task ref (signals topic, not stale plugins/signals)
  const todayRan = (await api(reopened, 'GET', dayURL(staleAt))).body.ran as RunView[];
  const inherited = todayRan.find((r) => r.id === 'run_stale_today')!;
  assert.equal(inherited.ref, signalTask.ref);
  assert.notEqual(inherited.ref, 'plugins/signals');

  // A run with its own open link keeps its ref/open intact; lowering runKeepDays to 7 purges the 10-day-old run immediately
  const tenDayDate = ymd(new Date(recentManual.at));
  const tenDayRan = (await api(reopened, 'GET', '/api/schedule/day?date=' + tenDayDate)).body.ran as RunView[];
  assert.equal(tenDayRan.find((r) => r.id === 'run_recent_del')?.open, 'chat-custom/msg_1');
  const badRes = await api(reopened, 'PUT', '/api/config', { scope: 'plugin:schedule', updates: { runKeepDays: '-1' } });
  assert.equal(badRes.status, 400);
  const cfgRes = await api(reopened, 'PUT', '/api/config', { scope: 'plugin:schedule', updates: { runKeepDays: '7' } });
  assert.equal(cfgRes.status, 200);
  assert.deepEqual(runRows(reopened.home).map((r) => r.id), ['run_stale_today']);

  // Deleting a finished run removes it from memory and disk; deleting missing returns 404
  assert.equal((await api(reopened, 'DELETE', '/api/schedule/runs/run_stale_today')).status, 200);
  assert.deepEqual((await api(reopened, 'GET', dayURL(staleAt))).body.ran, []);
  assert.deepEqual(runRows(reopened.home), []);
  assert.equal((await api(reopened, 'DELETE', '/api/schedule/runs/run_stale_today')).status, 404);
  await reopened.close();
});

test('members can request schedule.create, update, run and run_remove for owner approval while preserving G1 boundaries', async (suite) => {
  let t = await testHost();
  suite.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: '托业备考' });
  const other = t.topics.create({ title: '其他主题' });
  const restricted = t.topics.create({ title: '限定主题' });
  t.topics.update(restricted.id, { members: [bob.id] });
  const entry = t.host.runtime.get('entry');
  const cards = t.host.runtime.get('cards');
  const ask = (op: string, args: object, topicId = topic.id) =>
    entry.say(op, args, { member: ann, topicId, why: '按机主要求设置日程' }) as Promise<string>;
  const approveLatest = async () => {
    const pending = cards.pending({ topicId: topic.id }).at(-1)!;
    const card = pending.parts[0] as { rev: number; quorum?: unknown; title: string; items?: { fields?: { label: string; value: string }[] }[] };
    assert.equal(card.quorum, undefined, 'schedule approval is owner-only (never co-signed)');
    cards.answer(pending.id, 'owner', { rev: card.rev, approved: true });
    await until(() => !!(cards.get(pending.id)!.parts[0] as { outcome?: { ok: boolean } }).outcome, 'approval outcome');
    return cards.get(pending.id)!.parts[0] as { outcome: { ok: boolean; text?: string }; title: string; items?: { fields?: { label: string; value: string }[] }[] };
  };

  // Upfront validation blocks disallowed ops, global tasks, mismatched topic, restricted topic, and bad targets before sending a card.
  await assert.rejects(ask('schedule.create', { when: { kind: 'daily', time: '05:00' }, op: 'channel.send', args: { id: topic.id, content: 'spoof' } }), /只能由人在控制台执行/);
  await assert.rejects(ask('schedule.create', { when: { kind: 'daily', time: '05:00' }, op: 'schedule.remind', topicId: null, args: { id: topic.id, content: '打卡' } }), /必须归属一个主题/);
  await assert.rejects(ask('schedule.create', { when: { kind: 'daily', time: '05:00' }, op: 'schedule.remind', args: { id: other.id, content: '打卡' } }), /必须与任务归属主题 topicId 一致/);
  await assert.rejects(ask('schedule.create', { when: { kind: 'daily', time: '05:00' }, op: 'schedule.remind', topicId: restricted.id, args: { id: restricted.id, content: '打卡' } }), /不在该主题的成员里/);
  await assert.rejects(ask('schedule.create', { when: { kind: 'daily', time: '05:00' }, op: 'schedule.remind', args: { id: topic.id, content: '打卡', targets: ['@nobody'] } }), /没有 @nobody/);
  await assert.rejects(ask('schedule.create', { when: { kind: 'daily', time: '5:00' }, op: 'schedule.remind', args: { id: topic.id, content: '打卡' } }), /HH:MM/);
  assert.equal(cards.pending({ topicId: topic.id }).length, 0, 'invalid requests never emit approval cards');

  // Valid daily reminder request omits topicId (defaults to caller topic) and uses @handle target; owner approves.
  const ownerHandle = `@${t.members.people()[0]!.handle}`;
  const receipt = await ask('schedule.create', {
    when: { kind: 'daily', time: '05:00' },
    op: 'schedule.remind',
    args: { id: topic.id, content: '早上 05:00 托业阅读打卡', targets: [ownerHandle] },
    about: '每日 05:00 托业打卡',
  });
  assert.match(receipt, /已提请审批/);
  const createdOutcome = await approveLatest();
  assert.equal(createdOutcome.outcome.ok, true);
  assert.match(createdOutcome.title, /新建定时任务/);
  const fields = createdOutcome.items?.[0]?.fields ?? [];
  assert.ok(fields.some((f) => f.label === '目标' && /每天 05:00.*每日 05:00 托业打卡/.test(f.value)));
  assert.ok(fields.some((f) => f.label === '影响' && /早上 05:00 托业阅读打卡/.test(f.value)));

  const created = readTasks(t.home).find((task) => task.about === '每日 05:00 托业打卡')!;
  assert.deepEqual([created.by, created.topicId, created.args?.targets], [ann.id, topic.id, ['owner']]);

  // Member proposes schedule.update -> owner approves -> schedule updated.
  await ask('schedule.update', { id: created.id, when: { kind: 'daily', time: '05:30' } });
  assert.equal((await approveLatest()).outcome.ok, true);
  assert.deepEqual(readTasks(t.home).find((task) => task.id === created.id)!.when, { kind: 'daily', time: '05:30' });

  // Member proposes schedule.run -> owner approves -> reminder message is delivered in the topic.
  await ask('schedule.run', { id: created.id });
  assert.equal((await approveLatest()).outcome.ok, true);
  assert.ok(t.messages.page(topic.id).some((m) => m.from.id === 'schedule:reminder' && m.content.includes('早上 05:00 托业阅读打卡') && m.to.includes('owner')));

  // Member proposes schedule.run_remove -> owner approves -> finished run record deleted.
  const finishedRun = runRows(t.home).find((r) => r.taskId === created.id && r.ok)!;
  await ask('schedule.run_remove', { id: finishedRun.id });
  assert.equal((await approveLatest()).outcome.ok, true);
  assert.equal(runRows(t.home).some((r) => r.id === finishedRun.id), false);

  // Member cannot rebind op, args or topicId of an owner-created task (preserves G1), but can propose toggling enabled/when.
  const ownerTask = await create(t, { topicId: topic.id, op: 'channel.send', args: { id: topic.id, content: 'owner msg' }, about: '机主发消息' });
  await assert.rejects(ask('schedule.update', { id: ownerTask.id, args: { id: topic.id, content: 'tampered' } }), /不能修改他人或机主任务的执行操作/);
  const ownerJobTask = await create(t, { topicId: topic.id, op: 'instances.job_start', args: { topicId: topic.id, command: 'echo ok' }, about: '定时命令' });
  await assert.rejects(ask('schedule.update', { id: ownerJobTask.id, op: 'schedule.remind', args: { id: topic.id, content: 'hijack' } }), /不能修改他人或机主任务的执行操作/);
  await assert.rejects(ask('schedule.update', { id: ownerJobTask.id, topicId: other.id }), /不能修改他人或机主任务的执行操作/);
  await ask('schedule.update', { id: ownerTask.id, enabled: false });
  assert.equal((await approveLatest()).outcome.ok, true);
  assert.equal(readTasks(t.home).find((task) => task.id === ownerTask.id)!.enabled, false);

  // Defense-in-depth in invoke(): even if an agent-owned task is tampered to call a human-only op or wrong topic, running fails.
  const tampered: Task[] = readTasks(t.home).map((task) => task.id === created.id ? { ...task, args: { id: other.id, content: 'cross' } } : task);
  await t.close(true);
  writeFileSync(tasksFile(t.home), JSON.stringify(tampered, null, 2));
  t = await testHost(t.home);
  const badRun = await api(t, 'POST', taskURL + '/' + created.id + '/run');
  assert.equal(badRun.status, 400);
  assert.match(badRun.body.error, /只能发到任务所属主题/);
});

test('schedule approval cards bind task meaning and resolved recipients via bind snapshot, allow next advancement, align with downstream approval tier, and support free override', async (suite) => {
  const t = await testHost();
  suite.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: '绑定核验' });
  const entry = t.host.runtime.get('entry');
  const cards = t.host.runtime.get('cards');
  const ask = (op: string, args: object) => entry.say(op, args, { member: ann, topicId: topic.id, why: '定时任务操作' }) as Promise<string>;
  const approveCard = async (cardId: string) => {
    const msg = cards.get(cardId)!;
    const card = msg.parts[0] as { rev: number; remember?: string };
    assert.match(card.remember ?? '', /^以后都允许：所有 schedule\./, 'bind-only schedule ops offer operation-wide allow from now on');
    cards.answer(cardId, 'owner', { rev: card.rev, approved: true });
    await until(() => !!(cards.get(cardId)!.parts[0] as { outcome?: { ok: boolean } }).outcome, 'card outcome');
    return (cards.get(cardId)!.parts[0] as { outcome: { ok: boolean; text?: string } }).outcome;
  };
  const setRules = async (rules: unknown[]) => {
    const res = await fetch(`${t.host.url}/api/config`, {
      method: 'PUT', headers: { 'content-type': 'application/json', origin: t.host.url },
      body: JSON.stringify({ scope: 'settings', updates: { 'approval.rules': rules } }),
    });
    assert.equal(res.status, 200, await res.text());
  };

  // 1. Downstream approval tier check: an op currently requiring approval cannot be scheduled by a member until loosened to free;
  //    conversely, a normally free op tightened to owner is refused upfront.
  await assert.rejects(
    ask('schedule.create', { when: { kind: 'daily', time: '06:00' }, op: 'topics.restore', args: { id: topic.id } }),
    /需要审批/,
  );
  await setRules([{ op: 'topics.restore', tier: 'free' }, { op: 'instances.job_start', tier: 'owner' }]);
  await assert.rejects(
    ask('schedule.create', { when: { kind: 'daily', time: '06:00' }, op: 'instances.job_start', args: { command: 'echo hi' } }),
    /需要审批/,
  );
  await ask('schedule.create', { when: { kind: 'daily', time: '06:00' }, op: 'topics.restore', args: { id: topic.id }, about: '恢复主题' });
  const restoreCard = cards.pending({ topicId: topic.id }).at(-1)!;
  // Revoking the standing free override while the approval card is pending causes execution validation to refuse cleanly.
  await setRules([]);
  const revokedOutcome = await approveCard(restoreCard.id);
  assert.equal(revokedOutcome.ok, false);
  assert.match(revokedOutcome.text!, /需要审批/);

  // 2. Reassigning a reminder @handle while schedule.create is pending invalidates the card via once grant.
  await ask('schedule.create', {
    when: { kind: 'daily', time: '07:00' }, op: 'schedule.remind',
    args: { id: topic.id, content: '给 Bob 的提醒', targets: ['@bob'] }, about: 'Bob 提醒',
  });
  const createCard = cards.pending({ topicId: topic.id }).at(-1)!;
  t.members.save({ ...bob, handle: 'bob_old' });
  t.members.save({ name: 'Bob2', handle: 'bob', adapter: 'echo' });
  const handleChanged = await approveCard(createCard.id);
  assert.equal(handleChanged.ok, false);
  assert.match(handleChanged.text!, /批准的对象已经变了/);
  assert.equal(readTasks(t.home).some((one) => one.about === 'Bob 提醒'), false);

  // 3. Modifying a task while schedule.run or schedule.update is pending invalidates the old card.
  const task = await create(t, { ...message(topic.id, '原始提醒'), about: '测试任务' });
  await ask('schedule.run', { id: task.id });
  const staleRunCard = cards.pending({ topicId: topic.id }).at(-1)!;
  await ask('schedule.update', { id: task.id, enabled: false });
  const staleUpdateCard = cards.pending({ topicId: topic.id }).at(-1)!;
  assert.equal((await api(t, 'PATCH', `${taskURL}/${task.id}`, { args: { id: topic.id, content: '已改成别的内容', targets: ['owner'] } })).status, 200);
  const runOutcome = await approveCard(staleRunCard.id);
  assert.equal(runOutcome.ok, false);
  assert.match(runOutcome.text!, /批准的对象已经变了/);
  assert.equal(t.messages.page(topic.id).some((m) => m.content.includes('已改成别的内容')), false, 'modified task did not run under old card');
  const updateOutcome = await approveCard(staleUpdateCard.id);
  assert.equal(updateOutcome.ok, false);
  assert.match(updateOutcome.text!, /批准的对象已经变了/);
  assert.equal(readTasks(t.home).find((one) => one.id === task.id)!.enabled, true);

  // 4. Normal advancement of task.next by the scheduler does NOT invalidate a pending schedule.run or schedule.update card.
  await t.host.runtime.disable('signals');
  const now = Date.now();
  suite.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const recurring = await create(t, { ...message(topic.id, '周期提醒'), about: '周期任务' }, { kind: 'every', minutes: 1, from: now });
  const nextBefore = readTasks(t.home).find((one) => one.id === recurring.id)!.next;
  await ask('schedule.run', { id: recurring.id });
  const runAfterTickCard = cards.pending({ topicId: topic.id }).at(-1)!;
  await ask('schedule.update', { id: recurring.id, about: '周期任务（改名）' });
  const updateAfterTickCard = cards.pending({ topicId: topic.id }).at(-1)!;
  suite.mock.timers.tick(60_000);
  assert.equal(readTasks(t.home).find((one) => one.id === recurring.id)!.next, nextBefore + 60_000);
  suite.mock.timers.reset();
  await until(() => runRows(t.home).some((run) => run.taskId === recurring.id && run.ok), 'the scheduled reminder to finish');
  assert.equal((await approveCard(runAfterTickCard.id)).ok, true);
  assert.equal((await approveCard(updateAfterTickCard.id)).ok, true);
  assert.equal(readTasks(t.home).find((one) => one.id === recurring.id)!.about, '周期任务（改名）');

  // 5. Setting schedule.create to free runs in-reach valid tasks directly while still enforcing reach and downstream approval checks.
  await setRules([{ op: 'schedule.create', tier: 'free' }]);
  const direct = await ask('schedule.create', {
    when: { kind: 'daily', time: '09:30' }, op: 'schedule.remind',
    args: { id: topic.id, content: '免审批创建的提醒', targets: ['@bob'] }, about: '免审批提醒',
  });
  assert.doesNotMatch(direct, /已提请审批/);
  assert.equal(readTasks(t.home).some((one) => one.about === '免审批提醒'), true);
  const other = t.topics.create({ title: '别的主题' });
  const outside = await ask('schedule.create', {
    when: { kind: 'daily', time: '09:30' }, topicId: other.id, op: 'schedule.remind',
    args: { id: other.id, content: '越界提醒', targets: ['@bob'] }, about: '越界提醒',
  });
  assert.match(outside, /已提请审批/);
  await assert.rejects(
    ask('schedule.create', { when: { kind: 'daily', time: '09:30' }, op: 'topics.restore', args: { id: topic.id } }),
    /需要审批/,
  );
});

test('ordinary downstream ops with member: true fields bind resolved member IDs in grant, stored args, and execution while keeping live permission checks', async (suite) => {
  const calls: { id: string; target: string; cc?: string[]; note?: string; by?: string; topicId?: string }[] = [];
  const fixture: Plugin = {
    name: 'scheduled-member-arg',
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.effect(entry.group('member_op_fixture', 'schedule member arg test'));
      ctx.effect(entry.op({
        name: 'member_op_fixture.ping', about: 'Ping resolved members', agent: true, topic: 'id', reach: 'own',
        input: object({
          id: { type: 'string' },
          target: { type: 'string', member: true },
          cc: { type: 'array', items: { type: 'string', member: true } },
          note: { type: 'string' },
        }, ['id', 'target']),
        http: ['POST', '/api/plugins/member_op_fixture/ping'],
        run({ id, target, cc, note }, caller) {
          calls.push({ id, target, cc, note, by: caller.member?.id, topicId: caller.topicId });
        },
      }));
    },
  };
  const t = await testHost(undefined, [fixture]);
  suite.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const carol = t.members.save({ name: 'Carol', handle: 'carol', adapter: 'echo' });
  const topic = t.topics.create({ title: '成员参数绑定' });
  const entry = t.host.runtime.get('entry');
  const cards = t.host.runtime.get('cards');
  const ask = (op: string, args: object) => entry.say(op, args, { member: ann, topicId: topic.id, why: '普通操作定时任务' }) as Promise<string>;
  const approveLatest = async () => {
    const pending = cards.pending({ topicId: topic.id }).at(-1)!;
    const card = pending.parts[0] as { rev: number; remember?: string };
    assert.match(card.remember ?? '', /^以后都允许：所有 schedule\./, 'bind-only schedule ops offer operation-wide allow from now on');
    cards.answer(pending.id, 'owner', { rev: card.rev, approved: true });
    await until(() => !!(cards.get(pending.id)!.parts[0] as { outcome?: { ok: boolean } }).outcome, 'card outcome');
    return (cards.get(pending.id)!.parts[0] as { outcome: { ok: boolean; text?: string } }).outcome;
  };
  const setRules = async (rules: unknown[]) => {
    const res = await fetch(`${t.host.url}/api/config`, {
      method: 'PUT', headers: { 'content-type': 'application/json', origin: t.host.url },
      body: JSON.stringify({ scope: 'settings', updates: { 'approval.rules': rules } }),
    });
    assert.equal(res.status, 200, await res.text());
  };

  // 1. Reassigning @bob while schedule.create is pending invalidates the approval card via once grant.
  await ask('schedule.create', {
    when: { kind: 'daily', time: '08:00' }, op: 'member_op_fixture.ping',
    args: { target: '@bob', cc: ['@carol'], note: 'pending-check' }, about: '普通操作成员绑定',
  });
  t.members.save({ ...bob, handle: 'bob_old' });
  const bob2 = t.members.save({ name: 'Bob2', handle: 'bob', adapter: 'echo' });
  const pendingChanged = await approveLatest();
  assert.equal(pendingChanged.ok, false);
  assert.match(pendingChanged.text!, /批准的对象已经变了/);
  assert.equal(readTasks(t.home).some((one) => one.about === '普通操作成员绑定'), false);

  // 2. Approved schedule.create stores resolved member IDs; reassigning @bob/@carol after save still runs against bob2/carol.
  await ask('schedule.create', {
    when: { kind: 'daily', time: '08:00' }, op: 'member_op_fixture.ping',
    args: { target: bob2.id, cc: ['CAROL'], note: 'saved' }, about: '普通操作成员绑定',
  });
  assert.equal((await approveLatest()).ok, true);
  const saved = readTasks(t.home).find((one) => one.about === '普通操作成员绑定')!;
  assert.deepEqual(saved.args, { target: bob2.id, cc: [carol.id], note: 'saved' });

  t.members.save({ ...bob2, handle: 'bob2_old' });
  const bob3 = t.members.save({ name: 'Bob3', handle: 'bob', adapter: 'echo' });
  t.members.save({ ...carol, handle: 'carol_old' });
  t.members.save({ name: 'Carol2', handle: 'carol', adapter: 'echo' });
  const firstRun = await api(t, 'POST', `${taskURL}/${saved.id}/run`);
  assert.equal(firstRun.status, 200, JSON.stringify(firstRun.body));
  assert.deepEqual(calls, [{ id: topic.id, target: bob2.id, cc: [carol.id], note: 'saved', by: ann.id, topicId: topic.id }]);

  // 3. schedule.update without args preserves already-resolved member IDs; schedule.update with args rejects pending handle reassignment.
  await ask('schedule.update', { id: saved.id, when: { kind: 'daily', time: '08:30' } });
  assert.equal((await approveLatest()).ok, true);
  assert.deepEqual(readTasks(t.home).find((one) => one.id === saved.id)!.args, { target: bob2.id, cc: [carol.id], note: 'saved' });

  await ask('schedule.update', { id: saved.id, args: { target: '@bob', note: 'rebound' } });
  t.members.save({ ...bob3, handle: 'bob3_old' });
  const bob4 = t.members.save({ name: 'Bob4', handle: 'bob', adapter: 'echo' });
  const updateChanged = await approveLatest();
  assert.equal(updateChanged.ok, false);
  assert.match(updateChanged.text!, /批准的对象已经变了/);
  assert.deepEqual(readTasks(t.home).find((one) => one.id === saved.id)!.args, { target: bob2.id, cc: [carol.id], note: 'saved' });

  await ask('schedule.update', { id: saved.id, args: { target: '@bob', note: 'rebound' } });
  assert.equal((await approveLatest()).ok, true);
  assert.deepEqual(readTasks(t.home).find((one) => one.id === saved.id)!.args, { target: bob4.id, note: 'rebound' });

  // 4. Live permission checks and member existence checks stay active at execution time.
  await setRules([{ op: 'member_op_fixture.ping', tier: 'owner' }]);
  const tightenedRun = await api(t, 'POST', `${taskURL}/${saved.id}/run`);
  assert.equal(tightenedRun.status, 400);
  assert.match(tightenedRun.body.error, /要人批准/);
  assert.equal(calls.length, 1);

  await setRules([]);
  t.members.remove(bob4.id);
  const removedTargetRun = await api(t, 'POST', `${taskURL}/${saved.id}/run`);
  assert.equal(removedTargetRun.status, 400);
  assert.match(removedTargetRun.body.error, /成员已经不在了/);
  assert.equal(calls.length, 1);
});

test('owner edits normalize new member args to stable IDs while stored args, stale aliases and deleted targets never rebind across restarts', async (suite) => {
  const calls: { id: string; target: string; cc?: string[]; note?: string; by?: string; topicId?: string }[] = [];
  const makeFixture = (): Plugin => ({
    name: 'scheduled-member-arg-no-rebind',
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.effect(entry.group('member_op_fixture', 'schedule member arg test'));
      ctx.effect(entry.op({
        name: 'member_op_fixture.ping', about: 'Ping resolved members', agent: true, topic: 'id', reach: 'own',
        input: object({
          id: { type: 'string' },
          target: { type: 'string', member: true },
          cc: { type: 'array', items: { type: 'string', member: true } },
          note: { type: 'string' },
        }, ['id', 'target']),
        http: ['POST', '/api/plugins/member_op_fixture/ping'],
        run({ id, target, cc, note }, caller) {
          calls.push({ id, target, cc, note, by: caller.member?.id, topicId: caller.topicId });
        },
      }));
    },
  });
  const t = await testHost(undefined, [makeFixture()]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const carol = t.members.save({ name: 'Carol', handle: 'carol', adapter: 'echo' });
  const dave = t.members.save({ name: 'Dave', handle: 'dave', adapter: 'echo' });
  const topic = t.topics.create({ title: '机主编辑成员任务' });

  // 1. Owner edits a member-owned task via PATCH using @handle and member ID: stored args normalize to stable IDs and run as Ann.
  const taskId = await wake(t, topic.id, ann.id, 60);
  const badPatch = await api(t, 'PATCH', `${taskURL}/${taskId}`, {
    op: 'member_op_fixture.ping', args: { target: '@nobody', note: 'bad' },
  });
  assert.equal(badPatch.status, 400);
  assert.match(badPatch.body.error, /没有 @nobody/);

  const patch = await api(t, 'PATCH', `${taskURL}/${taskId}`, {
    op: 'member_op_fixture.ping', args: { target: '@bob', cc: [carol.id, '@dave'], note: 'owner-edited' },
  });
  assert.equal(patch.status, 200, JSON.stringify(patch.body));
  assert.deepEqual(readTasks(t.home).find((one) => one.id === taskId)!.args, {
    target: bob.id, cc: [carol.id, dave.id], note: 'owner-edited',
  });

  // Reassigning @bob after the owner edit still runs against the original bob.id under Ann's identity.
  t.members.save({ ...bob, handle: 'bob_old' });
  t.members.save({ name: 'Bob2', handle: 'bob', adapter: 'echo' });
  const ownerEditedRun = await api(t, 'POST', `${taskURL}/${taskId}/run`);
  assert.equal(ownerEditedRun.status, 200, JSON.stringify(ownerEditedRun.body));
  assert.deepEqual(calls, [{
    id: topic.id, target: bob.id, cc: [carol.id, dave.id], note: 'owner-edited', by: ann.id, topicId: topic.id,
  }]);

  // 2. Stale legacy alias (@ghost) is NOT rewritten at startup and stays unavailable even after a new @ghost is created and host restarts.
  //    Deleted member ID (dave.id) stays rejected across restarts even if a new member takes dave.id as its handle.
  const future = Date.now() + 3_600_000;
  const withStaleAlias: Task[] = [
    ...readTasks(t.home),
    {
      id: 'task_stale_alias', by: ann.id, topicId: topic.id, op: 'member_op_fixture.ping',
      args: { target: '@ghost', note: 'stale-alias' },
      when: { kind: 'once', at: future }, enabled: true, next: future, createdAt: Date.now(),
    },
  ];
  t.members.remove(dave.id);
  await t.close(true);
  writeFileSync(tasksFile(t.home), JSON.stringify(withStaleAlias, null, 2));

  const reopened1 = await testHost(t.home, [makeFixture()]);
  // First restart: both stale alias and deleted member ID fail cleanly.
  const staleRun1 = await api(reopened1, 'POST', `${taskURL}/task_stale_alias/run`);
  assert.equal(staleRun1.status, 400);
  assert.match(staleRun1.body.error, /成员已经不在了：@ghost/);
  const deletedRun1 = await api(reopened1, 'POST', `${taskURL}/${taskId}/run`);
  assert.equal(deletedRun1.status, 400);
  assert.match(deletedRun1.body.error, new RegExp(`成员已经不在了：${dave.id}`));

  // Create new members claiming the stale handle (@ghost) and the deleted member ID string as handle, then restart again.
  reopened1.members.save({ name: 'GhostNew', handle: 'ghost', adapter: 'echo' });
  reopened1.members.save({ name: 'DaveSpoof', handle: dave.id, adapter: 'echo' });
  await reopened1.close(true);

  const reopened2 = await testHost(t.home, [makeFixture()]);
  suite.after(() => reopened2.close());
  // Neither task was rewritten at startup and both still refuse execution.
  assert.equal(readTasks(reopened2.home).find((one) => one.id === 'task_stale_alias')!.args?.target, '@ghost');
  const staleRun2 = await api(reopened2, 'POST', `${taskURL}/task_stale_alias/run`);
  assert.equal(staleRun2.status, 400);
  assert.match(staleRun2.body.error, /成员已经不在了：@ghost/);

  const deletedRun2 = await api(reopened2, 'POST', `${taskURL}/${taskId}/run`);
  assert.equal(deletedRun2.status, 400);
  assert.match(deletedRun2.body.error, new RegExp(`成员已经不在了：${dave.id}`));
  assert.equal(calls.length, 1);

  // 3. Reusing stored args on owner PATCH checks by ID only (never resolves @ghost or spoofed handle); disabling still works.
  const reuseStale = await api(reopened2, 'PATCH', `${taskURL}/task_stale_alias`, { about: '改说明但沿用旧参数' });
  assert.equal(reuseStale.status, 400);
  assert.match(reuseStale.body.error, /成员已经不在了：@ghost/);

  const reuseDeleted = await api(reopened2, 'PATCH', `${taskURL}/${taskId}`, { about: '沿用已删成员 ID' });
  assert.equal(reuseDeleted.status, 400);
  assert.match(reuseDeleted.body.error, new RegExp(`成员已经不在了：${dave.id}`));

  const passDeletedId = await api(reopened2, 'PATCH', `${taskURL}/${taskId}`, {
    args: { target: bob.id, cc: [dave.id], note: 'deleted-id-as-new-arg' },
  });
  assert.equal(passDeletedId.status, 400);
  assert.match(passDeletedId.body.error, new RegExp(`成员已经不在了：${dave.id}`));

  const disableBroken = await api(reopened2, 'PATCH', `${taskURL}/${taskId}`, { enabled: false });
  assert.equal(disableBroken.status, 200, JSON.stringify(disableBroken.body));
  assert.equal(readTasks(reopened2.home).find((one) => one.id === taskId)!.enabled, false);
});

test('calendar event span parsing, day coverage, and relative reminder calculation handle all-day and timed ranges', () => {
  const trip = readEventSpan({ startDate: '2027-01-01', endDate: '2027-01-03' });
  assert.deepEqual(trip, { allDay: true, startDate: '2027-01-01', endDate: '2027-01-03' });
  assert.throws(() => readEventSpan({ startDate: '2027-01-03', endDate: '2027-01-01' }), /结束日期不能早于开始日期/);
  assert.throws(() => readEventSpan({ startDate: '2027-02-30' }), /无效的日期/);
  assert.throws(() => readEventSpan({ allDay: true, startDate: '2027-01-01', start: at('2027-01-01T09:00') }), /不要同时传/);

  const timed = readEventSpan({ allDay: false, start: '2027-01-05T14:00', end: '2027-01-05T16:30' });
  assert.equal(timed.allDay, false);
  const ev: CalendarEvent = {
    id: 'evt_1', title: 'Review', allDay: false, start: timed.start, end: timed.end,
    by: 'owner', createdAt: 0, updatedAt: 0,
  };
  assert.equal(eventCoversDay(ev, '2027-01-05', at('2027-01-05T00:00'), at('2027-01-06T00:00')), true);
  assert.equal(eventCoversDay(ev, '2027-01-06', at('2027-01-06T00:00'), at('2027-01-07T00:00')), false);
  assert.equal(describeEventSpan(ev), '2027-01-05 14:00 ~ 16:30');

  const now = at('2026-12-20T10:00');
  const rem = readEventReminder({ beforeMinutes: 1440 }, trip, now)!;
  assert.equal(rem.at, at('2026-12-31T09:00'));
  assert.equal(rem.beforeMinutes, 1440);
  assert.throws(() => readEventReminder({ beforeMinutes: 0 }, { allDay: true, startDate: '2026-12-01', endDate: '2026-12-01' }, now), /提醒时间已经过了/);
  assert.equal(combineDaySpan(['single']), 'single');
  assert.equal(combineDaySpan(['start', 'end']), 'mid');
});

test('calendar events support multi-day spans, keyed plugin upsert, day/days queries, optional reminders, and topic purge', async ({ mock }) => {
  const t = await testHost();
  await t.host.runtime.disable('signals');
  const now = Date.now();
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const topic = t.topics.create({ title: '元旦四岳行程' });
  const eventURL = '/api/schedule/events';

  // 1. Multi-day all-day event without reminder (pure calendar block) + keyed plugin upsert
  const created = await api(t, 'POST', eventURL, {
    title: '元旦四岳行程',
    note: '华山 3 日',
    startDate: '2027-01-01',
    endDate: '2027-01-03',
    topicId: topic.id,
    ref: `chat-${topic.id}?tab=travel`,
    key: `travel:${topic.id}`,
    source: 'travel',
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.allDay, true);
  assert.equal(created.body.remindState, 'none');
  assert.equal(created.body.spanText, '2027-01-01 ~ 2027-01-03');
  assert.equal(created.body.by, 'plugin:travel');

  // Re-sync with same key updates in place without creating duplicates.
  const upserted = await api(t, 'POST', eventURL, {
    title: '元旦华山 3 日游',
    startDate: '2027-01-01',
    endDate: '2027-01-03',
    topicId: topic.id,
    ref: `chat-${topic.id}?tab=travel`,
    key: `travel:${topic.id}`,
    source: 'travel',
  });
  assert.equal(upserted.status, 200);
  assert.equal(upserted.body.id, created.body.id);
  assert.equal((await api(t, 'GET', eventURL + '?key=' + encodeURIComponent(`travel:${topic.id}`))).body.length, 1);

  // schedule.days marks multi-day span start/mid/end and omits events when 0.
  const daysRes = await api(t, 'GET', '/api/schedule/days?from=2026-12-31&to=2027-01-04&topic=' + topic.id);
  assert.deepEqual(daysRes.body, [
    { date: '2026-12-31', tasks: 0 },
    { date: '2027-01-01', tasks: 0, events: 1, span: 'start' },
    { date: '2027-01-02', tasks: 0, events: 1, span: 'mid' },
    { date: '2027-01-03', tasks: 0, events: 1, span: 'end' },
    { date: '2027-01-04', tasks: 0 },
  ]);

  // schedule.day includes the multi-day event on each covered day.
  const midDay = await api(t, 'GET', '/api/schedule/day?date=2027-01-02&topic=' + topic.id);
  assert.deepEqual(midDay.body.events.map((e: CalendarEvent) => e.id), [created.body.id]);

  // 2. Topic event with optional reminder dispatches via schedule.remind and persists sentAt (no double-send).
  const topicEv = await api(t, 'POST', eventURL, {
    title: '订车票',
    allDay: false,
    start: now + 120_000,
    end: now + 180_000,
    topicId: topic.id,
    remind: { beforeMinutes: 1 },
  });
  assert.equal(topicEv.status, 200, JSON.stringify(topicEv.body));
  assert.equal(topicEv.body.remindState, 'pending');

  // 3. Global event with optional reminder dispatches via host notices with ref as open address.
  const globalEv = await api(t, 'POST', eventURL, {
    title: '牙医复查',
    allDay: false,
    start: now + 60_000,
    end: now + 120_000,
    ref: 'schedule',
    remind: { beforeMinutes: 0 },
  });
  assert.equal(globalEv.status, 200, JSON.stringify(globalEv.body));

  mock.timers.tick(65_000);
  await Promise.resolve();
  await Promise.resolve();

  assert.ok(t.history(topic.id).some((line) => line.includes('日程提醒：订车票')), 'topic reminder delivered via schedule.remind');
  const notices = t.host.runtime.get('notices');
  const globalNotice = notices.list().find((n) => n.key === 'schedule:event:' + globalEv.body.id);
  assert.ok(globalNotice, 'global event reminder delivered as host notice');
  assert.match(globalNotice!.text, /日程提醒：牙医复查/);
  assert.equal(globalNotice!.open, 'schedule');

  // Idempotent re-upsert with same already-sent reminder timestamp preserves sentAt without error.
  const keyedRem = await api(t, 'POST', eventURL, {
    title: '已提醒的行程',
    allDay: false,
    start: now + 120_000,
    end: now + 180_000,
    topicId: topic.id,
    key: 'travel:reminded',
    source: 'travel',
    remind: { at: now + 120_000 },
  });
  assert.equal(keyedRem.status, 200);
  mock.timers.tick(60_000);
  await Promise.resolve();
  await Promise.resolve();
  const resync = await api(t, 'POST', eventURL, {
    title: '已提醒的行程（更新备注）',
    note: '带身份证',
    allDay: false,
    start: now + 120_000,
    end: now + 180_000,
    topicId: topic.id,
    key: 'travel:reminded',
    source: 'travel',
    remind: { at: now + 120_000 },
  });
  assert.equal(resync.status, 200, JSON.stringify(resync.body));
  assert.equal(resync.body.remindState, 'sent');

  // Disabling reminder via PATCH remind: null works cleanly.
  const clearRem = await api(t, 'PATCH', `${eventURL}/${globalEv.body.id}`, { remind: null });
  assert.equal(clearRem.status, 200);
  assert.equal(clearRem.body.remindState, 'none');
  assert.equal(notices.list().some((n) => n.key === 'schedule:event:' + globalEv.body.id), false);

  // Removing by key works via entry.invoke.
  await t.host.runtime.get('entry').invoke('schedule.event_remove', { key: `travel:${topic.id}` });
  assert.equal((await api(t, 'GET', eventURL + '?key=' + encodeURIComponent(`travel:${topic.id}`))).body.length, 0);

  // Purging the topic removes its remaining events.
  t.topics.remove(topic.id);
  t.topics.purge(topic.id);
  assert.equal((await api(t, 'GET', eventURL + '?topic=' + topic.id)).body.length, 0);

  mock.timers.reset();
  await t.close();
});

test('member calendar event permissions allow same-topic direct writes while protecting global, cross-topic, and others events', async (suite) => {
  const t = await testHost();
  suite.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topicA = t.topics.create({ title: 'Topic A' });
  const topicB = t.topics.create({ title: 'Topic B' });
  const entry = t.host.runtime.get('entry');

  // 1. Ann creates and updates her own event directly in Topic A without approval.
  const created = await entry.invoke('schedule.event_create', {
    title: '团队评审',
    startDate: '2027-02-10',
    endDate: '2027-02-11',
    key: 'review:a',
  }, { member: ann, topicId: topicA.id }) as CalendarEvent;
  assert.equal(created.topicId, topicA.id);
  assert.equal(created.by, ann.id);

  // Upsert own key in same topic succeeds directly.
  const updated = await entry.invoke('schedule.event_create', {
    title: '团队评审（改期）',
    startDate: '2027-02-12',
    endDate: '2027-02-13',
    key: 'review:a',
  }, { member: ann, topicId: topicA.id }) as CalendarEvent;
  assert.equal(updated.id, created.id);
  assert.equal(updated.startDate, '2027-02-12');

  // 2. Owner creates a global event and an event in Topic A.
  const globalEv = (await api(t, 'POST', '/api/schedule/events', {
    title: '私人安排', startDate: '2027-02-12',
  })).body as CalendarEvent;
  const ownerTopicEv = (await api(t, 'POST', '/api/schedule/events', {
    title: '机主行程', startDate: '2027-02-12', topicId: topicA.id, key: 'owner:a',
  })).body as CalendarEvent;

  // Ann sees all events in Topic A, never global or Topic B events.
  const visible = await entry.invoke('schedule.events', {}, { member: ann, topicId: topicA.id }) as CalendarEvent[];
  assert.deepEqual(visible.map((e) => e.id).sort(), [created.id, ownerTopicEv.id].sort());
  assert.equal(visible.some((e) => e.id === globalEv.id), false);

  // 3. Ann cannot create a global event (topicId: null).
  await assert.rejects(
    () => entry.invoke('schedule.event_create', { title: '越界全局', startDate: '2027-02-12', topicId: null }, { member: ann, topicId: topicA.id }),
    /必须归属一个主题/,
  );

  // 4. Bob cannot overwrite Ann's keyed event or edit/delete Ann's or owner's events.
  await assert.rejects(
    () => entry.invoke('schedule.event_create', { title: '覆盖', startDate: '2027-02-12', key: 'review:a' }, { member: bob, topicId: topicA.id }),
    /不是你创建的/,
  );
  await assert.rejects(
    () => entry.invoke('schedule.event_update', { id: created.id, title: '偷改' }, { member: bob, topicId: topicA.id }),
    /不是你创建的/,
  );
  await assert.rejects(
    () => entry.invoke('schedule.event_remove', { id: created.id }, { member: bob, topicId: topicA.id }),
    /不是你创建的/,
  );

  // 5. Ann targeting Topic B triggers out-of-reach approval instead of direct execution.
  const crossPrepared = entry.prepare('schedule.event_create', {
    title: '跨主题事项', startDate: '2027-02-15', topicId: topicB.id,
  }, { member: ann, topicId: topicA.id });
  assert.equal(crossPrepared.outside?.id, topicB.id);
  assert.equal(crossPrepared.needsApproval, true);

  // 6. Ann can delete her own event in Topic A.
  await entry.invoke('schedule.event_remove', { id: created.id }, { member: ann, topicId: topicA.id });
  const remaining = await entry.invoke('schedule.events', {}, { member: ann, topicId: topicA.id }) as CalendarEvent[];
  assert.deepEqual(remaining.map((e) => e.id), [ownerTopicEv.id]);
});

test('keyed upsert and edit paths reschedule relative reminders uniformly, re-arm after firing, and deduplicate same-time syncs', async ({ mock }) => {
  const t = await testHost();
  await t.host.runtime.disable('signals');
  const base = at('2027-03-10T08:00');
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: base });
  const topic = t.topics.create({ title: '改期提醒验证' });
  const eventURL = '/api/schedule/events';
  const HOUR = 60 * 60_000;
  const DAY = 24 * HOUR;

  // 1. Keyed upsert pushing start +1 day while omitting remind shifts beforeMinutes reminder to the new day.
  const firstStart = at('2027-03-11T10:00');
  const keyed = await api(t, 'POST', eventURL, {
    title: '华山行程',
    allDay: false,
    start: firstStart,
    end: firstStart + 2 * HOUR,
    topicId: topic.id,
    key: 'travel:reschedule',
    source: 'travel',
    remind: { beforeMinutes: 60 },
  });
  assert.equal(keyed.status, 200, JSON.stringify(keyed.body));
  assert.equal(keyed.body.remind.at, firstStart - HOUR);

  const secondStart = firstStart + DAY;
  const pushedByKey = await api(t, 'POST', eventURL, {
    title: '华山行程（推后一天）',
    allDay: false,
    start: secondStart,
    end: secondStart + 2 * HOUR,
    topicId: topic.id,
    key: 'travel:reschedule',
    source: 'travel',
  });
  assert.equal(pushedByKey.status, 200, JSON.stringify(pushedByKey.body));
  assert.equal(pushedByKey.body.id, keyed.body.id);
  assert.equal(pushedByKey.body.remindState, 'pending');
  assert.equal(pushedByKey.body.remind.at, secondStart - HOUR);

  // Same-time repeat sync before firing keeps a single pending reminder and fires once at the new time.
  const repeatPending = await api(t, 'POST', eventURL, {
    title: '华山行程（推后一天 · 更新说明）',
    note: '带雨衣',
    allDay: false,
    start: secondStart,
    end: secondStart + 2 * HOUR,
    topicId: topic.id,
    key: 'travel:reschedule',
    source: 'travel',
    remind: { beforeMinutes: 60 },
  });
  assert.equal(repeatPending.status, 200, JSON.stringify(repeatPending.body));
  assert.equal(repeatPending.body.remind.at, secondStart - HOUR);

  // Advance past the OLD reminder time (2027-03-11 09:00): must NOT fire early.
  mock.timers.tick(firstStart - base);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(t.history(topic.id).length, 0, 'old reminder time must not fire after keyed reschedule');

  // Advance to the NEW reminder time (2027-03-12 09:00): fires exactly once.
  mock.timers.tick(DAY);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(t.history(topic.id).filter((line) => line.includes('日程提醒：华山行程')).length, 1);

  // 2. Repeat sync at the same start time after firing (both omitted remind and explicit beforeMinutes) deduplicates without re-firing.
  const dedupOmit = await api(t, 'POST', eventURL, {
    title: '华山行程（同时间重同步）',
    allDay: false,
    start: secondStart,
    end: secondStart + 3 * HOUR,
    topicId: topic.id,
    key: 'travel:reschedule',
    source: 'travel',
  });
  assert.equal(dedupOmit.status, 200, JSON.stringify(dedupOmit.body));
  assert.equal(dedupOmit.body.remindState, 'sent');

  const dedupExplicit = await api(t, 'POST', eventURL, {
    title: '华山行程（同时间显式提醒重同步）',
    allDay: false,
    start: secondStart,
    end: secondStart + 3 * HOUR,
    topicId: topic.id,
    key: 'travel:reschedule',
    source: 'travel',
    remind: { beforeMinutes: 60 },
  });
  assert.equal(dedupExplicit.status, 200, JSON.stringify(dedupExplicit.body));
  assert.equal(dedupExplicit.body.remindState, 'sent');

  // Extending end via PATCH without moving start also keeps sent state and does not re-fire.
  const extendEnd = await api(t, 'PATCH', `${eventURL}/${keyed.body.id}`, { end: secondStart + 4 * HOUR });
  assert.equal(extendEnd.status, 200, JSON.stringify(extendEnd.body));
  assert.equal(extendEnd.body.remindState, 'sent');

  mock.timers.tick(60_000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(t.history(topic.id).filter((line) => line.includes('日程提醒：华山行程')).length, 1);

  // 3. After firing, rescheduling via PATCH while keeping existing relative reminder re-arms and fires at the new time.
  const thirdStart = secondStart + DAY;
  const rescheduledByPatch = await api(t, 'PATCH', `${eventURL}/${keyed.body.id}`, {
    start: thirdStart,
    end: thirdStart + 2 * HOUR,
  });
  assert.equal(rescheduledByPatch.status, 200, JSON.stringify(rescheduledByPatch.body));
  assert.equal(rescheduledByPatch.body.remindState, 'pending');
  assert.equal(rescheduledByPatch.body.remind.at, thirdStart - HOUR);
  assert.equal(rescheduledByPatch.body.remind.sentAt, undefined);

  mock.timers.tick(DAY);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(t.history(topic.id).filter((line) => line.includes('日程提醒：华山行程')).length, 2);

  // 4. After firing again, rescheduling via keyed upsert (omitting remind) also re-arms and fires at the 4th time.
  const fourthStart = thirdStart + DAY;
  const rescheduledByKeyAfterSent = await api(t, 'POST', eventURL, {
    title: '华山行程（四次改期）',
    allDay: false,
    start: fourthStart,
    end: fourthStart + 2 * HOUR,
    topicId: topic.id,
    key: 'travel:reschedule',
    source: 'travel',
  });
  assert.equal(rescheduledByKeyAfterSent.status, 200, JSON.stringify(rescheduledByKeyAfterSent.body));
  assert.equal(rescheduledByKeyAfterSent.body.remindState, 'pending');
  assert.equal(rescheduledByKeyAfterSent.body.remind.at, fourthStart - HOUR);

  mock.timers.tick(DAY);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(t.history(topic.id).filter((line) => line.includes('日程提醒：华山行程')).length, 3);

  // 5. All-day keyed upsert reschedules relative reminder cleanly too (09:00 on startDate - beforeMinutes).
  const allDay = await api(t, 'POST', eventURL, {
    title: '跨日出游',
    startDate: '2027-03-20',
    endDate: '2027-03-22',
    topicId: topic.id,
    key: 'travel:allday',
    source: 'travel',
    remind: { beforeMinutes: 60 },
  });
  assert.equal(allDay.status, 200, JSON.stringify(allDay.body));
  assert.equal(allDay.body.remind.at, at('2027-03-20T08:00'));

  const allDayMoved = await api(t, 'POST', eventURL, {
    title: '跨日出游',
    startDate: '2027-03-21',
    endDate: '2027-03-23',
    topicId: topic.id,
    key: 'travel:allday',
    source: 'travel',
  });
  assert.equal(allDayMoved.status, 200, JSON.stringify(allDayMoved.body));
  assert.equal(allDayMoved.body.remind.at, at('2027-03-21T08:00'));

  mock.timers.reset();
  await t.close();
});

test('notify condition parsing, safe path evaluation, and formatting handle leaf and compound rules', () => {
  assert.equal(readTaskNotify(null), undefined);
  assert.equal(readTaskNotify(undefined), undefined);

  const simple = readTaskNotify({
    when: { path: ' json.unreadCount ', gt: 0 },
    content: '  有未读评论  ',
    targets: [' @ann '],
    fromThread: ' msg_head ',
  })!;
  assert.deepEqual(simple, {
    when: { path: 'json.unreadCount', gt: 0 },
    content: '有未读评论',
    targets: ['@ann'],
    fromThread: 'msg_head',
  });
  assert.equal(describeCondition(simple.when!), 'json.unreadCount > 0');
  assert.deepEqual(readTaskNotify({ content: ' 跑完了 ' }), { content: '跑完了' }, 'without a condition every successful run notifies');

  const compound = readTaskNotify({
    when: { any: [{ path: 'json.items[0].count', gt: 0 }, { not: { path: 'ok', equals: true } }] },
    targets: [],
    includeResult: false,
  })!;
  assert.deepEqual(compound, {
    when: { any: [{ path: 'json.items[0].count', gt: 0 }, { not: { path: 'ok', equals: true } }] },
    includeResult: false,
  });
  assert.equal(describeCondition(compound.when!), 'json.items[0].count > 0 或 非 (ok === true)');

  for (const bad of [
    { when: {} },
    { when: { path: '' } },
    { when: { path: 'a..b' } },
    { when: { path: '__proto__.polluted' } },
    { when: { path: 'json.constructor' } },
    { when: { path: 'json.prototype' } },
    { when: { gt: Number.NaN } },
    { when: { matches: '[unclosed' } },
    { when: { matches: 'a'.repeat(300) } },
    { when: { all: [] } },
    { when: { any: [], path: 'x' } },
    { when: { all: [{ path: 'a' }], any: [{ path: 'b' }] } },
    { when: { all: [{ path: 'a' }], gt: 0 } },
    { when: { path: 'a' }, targets: [''] },
  ]) {
    assert.throws(() => readTaskNotify(bad as never), `refused: ${JSON.stringify(bad)}`);
  }

  const payload = {
    ok: true,
    isError: false,
    text: '{"unreadCount":2,"items":["a","b"]}',
    json: { unreadCount: 2, emptyArr: [], emptyObj: {}, blank: '   ', items: ['a', 'b'], zero: 0, flag: false, nil: null },
  };
  assert.equal(evaluateCondition(payload, { path: 'json.unreadCount', gt: 0 }), true);
  assert.equal(evaluateCondition(payload, { path: 'json.unreadCount', gt: 2 }), false);
  assert.equal(evaluateCondition(payload, { path: 'json.unreadCount', gte: 2, lte: 5 }), true);
  assert.equal(evaluateCondition(payload, { path: 'json.items.length', gt: 1 }), true);
  assert.equal(evaluateCondition(payload, { path: 'json.items[0]', equals: 'a' }), true);
  assert.equal(evaluateCondition(payload, { path: 'json.items', contains: 'b' }), true);
  assert.equal(evaluateCondition(payload, { path: 'json.items', contains: 'z' }), false);
  assert.equal(evaluateCondition(payload, { path: 'text', contains: 'unreadCount' }), true);
  assert.equal(evaluateCondition(payload, { path: 'text', matches: '"unreadCount":\\d+' }), true);
  assert.equal(evaluateCondition(payload, { path: 'json.emptyArr' }), false);
  assert.equal(evaluateCondition(payload, { path: 'json.emptyObj' }), false);
  assert.equal(evaluateCondition(payload, { path: 'json.blank' }), false);
  assert.equal(evaluateCondition(payload, { path: 'json.zero', equals: 0 }), true);
  assert.equal(evaluateCondition(payload, { path: 'json.zero' }), false);
  assert.equal(evaluateCondition(payload, { path: 'json.nil', equals: null }), true);
  assert.equal(evaluateCondition(payload, { path: 'json.flag', notEquals: true }), true);
  assert.equal(evaluateCondition(payload, { path: 'isError', truthy: false }), true);
  assert.equal(evaluateCondition(payload, { path: 'toString' }), false, 'prototype properties are never exposed');
  assert.equal(evaluateCondition(payload, { all: [{ path: 'ok', equals: true }, { path: 'json.unreadCount', gt: 0 }] }), true);
  assert.equal(evaluateCondition(payload, { any: [{ path: 'isError', equals: true }, { path: 'json.unreadCount', gt: 0 }] }), true);
  assert.equal(evaluateCondition(payload, { any: [{ path: 'isError', equals: true }, { path: 'json.unreadCount', gt: 5 }] }), false);

  assert.equal(formatOpArgsSummary({}), '');
  assert.match(formatOpArgsSummary({ name: 'portal', tool: 'list' }), /portal/);
  assert.equal(formatResultExcerpt(payload), payload.text);
  assert.equal(formatResultExcerpt({ count: 3 }), '{"count":3}');
  assert.equal(formatResultExcerpt('x'.repeat(600)).length, 500);
});

test('conditional notify stays silent when unmatched and delivers topic message with external excerpt when matched', async (suite) => {
  let state: { ok: boolean; isError: boolean; text: string; json: { unreadCount: number; items: string[] } } = {
    ok: true,
    isError: false,
    text: '{"unreadCount":0,"items":[]}',
    json: { unreadCount: 0, items: [] },
  };
  let shouldThrow = false;
  const pollFixture: Plugin = {
    name: 'poll_fixture',
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.effect(entry.group('poll_fixture', '轮询测试'));
      ctx.effect(entry.op({
        name: 'poll_fixture.check',
        about: '模拟只读外部查询',
        input: object({ target: { type: 'string' } }),
        http: ['POST', '/api/poll_fixture/check'],
        agent: true,
        run() {
          if (shouldThrow) throw new Error('upstream timeout');
          return state;
        },
      }));
    },
  };
  const t = await testHost(undefined, [pollFixture]);
  suite.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: '巡检主题', defaultMember: ann.id });
  const head = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '巡检原楼', to: [] });

  // 1. Unmatched condition -> silent: no message sent, no member woken, run records notified: false.
  const task = await create(t, {
    topicId: topic.id,
    op: 'poll_fixture.check',
    args: { target: 'rsi' },
    about: '未读评论巡检',
    notify: {
      when: { path: 'json.unreadCount', gt: 0 },
      content: '发现新的未读评论，请跟进',
      targets: ['@ann'],
      fromThread: head.id,
    },
  });
  assert.equal((task as Task & { notifySummary?: string }).notifySummary, 'json.unreadCount > 0');
  assert.deepEqual(task.notify?.targets, [ann.id]);

  t.a2a.hold(true);
  const silentRun = await api(t, 'POST', `${taskURL}/${task.id}/run`);
  assert.equal(silentRun.status, 200, JSON.stringify(silentRun.body));
  assert.equal(silentRun.body.outcome, 'completed');
  assert.equal(silentRun.body.notified, false);
  assert.equal(silentRun.body.open, undefined);
  assert.equal(t.messages.page(topic.id).length, 1, 'no notification message posted when condition is false');

  // 2. Matched condition -> posts message to task topic & thread, targets resolved member, attaches excerpt part.
  state = {
    ok: true,
    isError: false,
    text: '{"unreadCount":2,"items":["disc-1","disc-2"]}',
    json: { unreadCount: 2, items: ['disc-1', 'disc-2'] },
  };
  const matchedRun = await api(t, 'POST', `${taskURL}/${task.id}/run`);
  assert.equal(matchedRun.status, 200, JSON.stringify(matchedRun.body));
  assert.equal(matchedRun.body.outcome, 'completed');
  assert.equal(matchedRun.body.notified, true);
  assert.match(matchedRun.body.open, new RegExp(`^chat-${topic.id}/msg_`));

  const messages = t.messages.page(topic.id);
  assert.equal(messages.length, 2);
  const delivered = messages[1]!;
  assert.equal(delivered.from.id, 'schedule:reminder');
  assert.equal(delivered.thread, null);
  assert.deepEqual(delivered.to, [ann.id]);
  assert.equal(delivered.content, '发现新的未读评论，请跟进');
  assert.equal(delivered.parts.length, 2);
  assert.equal(delivered.parts[0]!.type, 'excerpt');
  assert.match((delivered.parts[0] as { text: string }).text, /disc-1/);
  assert.deepEqual(delivered.parts[1], {
    type: 'reference', dir: 'in', address: `chat-${topic.id}/${head.id}`, title: '巡检原楼',
  });

  // 3. includeResult: false sends content without excerpt parts.
  const noExcerpt = await api(t, 'PATCH', `${taskURL}/${task.id}`, {
    notify: {
      when: { path: 'json.unreadCount', gt: 0 },
      content: '仅通知正文',
      targets: ['@ann'],
      includeResult: false,
    },
  });
  assert.equal(noExcerpt.status, 200, JSON.stringify(noExcerpt.body));
  const matchedNoExcerpt = await api(t, 'POST', `${taskURL}/${task.id}/run`);
  assert.equal(matchedNoExcerpt.status, 200);
  assert.equal(matchedNoExcerpt.body.notified, true);
  const latest = t.messages.page(topic.id).at(-1)!;
  assert.equal(latest.content, '仅通知正文');
  assert.deepEqual(latest.parts, []);

  // 4. Op failure records error and does not send notify message.
  shouldThrow = true;
  const failedRun = await api(t, 'POST', `${taskURL}/${task.id}/run`);
  assert.equal(failedRun.status, 400);
  assert.match(failedRun.body.error, /upstream timeout/);
  assert.equal(t.messages.page(topic.id).length, 3, 'failed op must not emit notify message');
});

test('what a member of another host scheduled is done in its name, while it takes part in the topic', async (suite) => {
  const asked: { by?: string; topicId?: string }[] = [];
  let far!: import('../src/core/members.ts').PluginMember;
  const t = await testHost(undefined, [{
    name: 'link',
    start(ctx) {
      far = ctx.get('members').register(ctx, { namespace: 'far', name: 'Far', handle: 'far', persona: true, receive: () => {} });
      ctx.effect(ctx.get('entry').op({
        name: 'link.act', about: 'What it may do.', input: object({ what: { type: 'string' } }), http: ['POST', '/api/link/act'], agent: true,
        run: (_args, { member, topicId }) => { asked.push({ by: member?.id, topicId }); return {}; },
      }));
    },
  }]);
  suite.after(() => t.close());
  const home = t.topics.create({ title: 'Home' }), entry = t.host.runtime.get('entry'), as = { member: t.members.get(far.id)!, topicId: home.id };
  const args = { when: nextHour(), op: 'link.act', args: { what: 'it' }, topicId: home.id };
  assert.equal(entry.prepare('schedule.create', args, as).needsApproval, true);
  const { binding } = entry.prepare('schedule.create', args, as);
  const task = await entry.invoke('schedule.create', args, { ...as, approved: 'owner', grant: binding! }) as Task;
  assert.equal(task.by, far.id);
  assert.equal((await api(t, 'POST', `${taskURL}/${task.id}/run`)).status, 200);
  assert.deepEqual(asked, [{ by: far.id, topicId: home.id }], 'not in the name of the owner');
  far.update({ topics: [] });
  const gone = await api(t, 'POST', `${taskURL}/${task.id}/run`);
  assert.deepEqual([gone.status, asked.length], [400, 1]);
  assert.match(gone.body.error, /不在这个主题的成员里/);
});

test('conditional notify enforces G1 boundaries, PATCH/null-clear semantics, approval summaries, and bind snapshots', async (suite) => {
  const checkFixture: Plugin = {
    name: 'check_fixture',
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.effect(entry.group('check_fixture', '检查测试'));
      ctx.effect(entry.op({
        name: 'check_fixture.poll',
        about: '只读检查',
        input: object({ service: { type: 'string' }, tool: { type: 'string' } }),
        http: ['POST', '/api/check_fixture/poll'],
        agent: true,
        run: () => ({ ok: true, json: { count: 1 }, text: '{"count":1}' }),
      }));
    },
  };
  const t = await testHost(undefined, [checkFixture]);
  suite.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: '研发巡检' });
  t.topics.update(topic.id, { members: [ann.id, bob.id] });
  const restricted = t.topics.create({ title: '仅 Ann 主题' });
  t.topics.update(restricted.id, { members: [ann.id] });

  // Validation boundaries: global task or schedule.remind cannot attach notify.
  const globalBad = await api(t, 'POST', taskURL, {
    when: nextHour(), op: 'host.status', notify: { when: { truthy: true } },
  });
  assert.equal(globalBad.status, 400);
  assert.match(globalBad.body.error, /必须归属一个主题/);

  const remindBad = await api(t, 'POST', taskURL, {
    when: nextHour(), topicId: topic.id, op: 'schedule.remind',
    args: { id: topic.id, content: 'hi' }, notify: { when: { truthy: true } },
  });
  assert.equal(remindBad.status, 400);
  assert.match(remindBad.body.error, /schedule\.remind/);

  // PATCH semantics: empty PATCH & unrelated PATCH keep notify; topicId: null refused unless notify cleared; notify: null clears.
  const ownerTask = await create(t, {
    topicId: topic.id, op: 'check_fixture.poll', args: { service: 'portal', tool: 'unread' },
    about: '门户巡检',
    notify: { when: { path: 'json.count', gt: 0 }, targets: ['@bob'], content: '有新内容' },
  });
  const noop = await api(t, 'PATCH', `${taskURL}/${ownerTask.id}`, {});
  assert.equal(noop.status, 200);
  assert.deepEqual(noop.body.notify.targets, [bob.id]);

  const keepOnAbout = await api(t, 'PATCH', `${taskURL}/${ownerTask.id}`, { about: '门户巡检 v2' });
  assert.equal(keepOnAbout.status, 200);
  assert.equal(keepOnAbout.body.notify.content, '有新内容');

  const dropTopicFail = await api(t, 'PATCH', `${taskURL}/${ownerTask.id}`, { topicId: null });
  assert.equal(dropTopicFail.status, 400);
  assert.match(dropTopicFail.body.error, /必须归属一个主题/);

  const moveTopicBadTarget = await api(t, 'PATCH', `${taskURL}/${ownerTask.id}`, { topicId: restricted.id });
  assert.equal(moveTopicBadTarget.status, 400);

  const cleared = await api(t, 'PATCH', `${taskURL}/${ownerTask.id}`, { notify: null });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.notify, undefined);
  assert.equal(cleared.body.notifySummary, undefined);

  // Member proposal flow: readable approval card + resolved target binding + non-author protection.
  const entry = t.host.runtime.get('entry');
  const cards = t.host.runtime.get('cards');
  const ask = (member: typeof ann, op: string, args: object) =>
    entry.say(op, args, { member, topicId: topic.id, why: '配置静默巡检' }) as Promise<string>;
  const approveCard = async (cardId: string) => {
    const msg = cards.get(cardId)!;
    const card = msg.parts[0] as { rev: number };
    cards.answer(cardId, 'owner', { rev: card.rev, approved: true });
    await until(() => !!(cards.get(cardId)!.parts[0] as { outcome?: { ok: boolean } }).outcome, 'card outcome');
    return (cards.get(cardId)!.parts[0] as { outcome: { ok: boolean; text?: string } }).outcome;
  };

  await ask(ann, 'schedule.create', {
    when: { kind: 'every', minutes: 30 },
    op: 'check_fixture.poll',
    args: { service: 'rsi-lab-portal', tool: 'lab_list_unread_discussions' },
    about: '评论巡检',
    notify: { when: { path: 'json.count', gt: 0 }, content: '处理未读讨论', targets: ['@bob'] },
  });
  const createCard = cards.pending({ topicId: topic.id }).at(-1)!;
  const createCardPart = createCard.parts[0] as { items?: { fields?: { label: string; value: string }[] }[] };
  const createFieldsText = (createCardPart.items ?? []).flatMap((item) => item.fields ?? []).map((f) => `${f.label}:${f.value}`).join('\n');
  assert.match(createFieldsText, /check_fixture\.poll/);
  assert.match(createFieldsText, /rsi-lab-portal/);
  assert.match(createFieldsText, /json\.count > 0/);
  assert.match(createFieldsText, /Bob/);
  assert.match(createFieldsText, /未命中静默/);

  const createdOutcome = await approveCard(createCard.id);
  assert.equal(createdOutcome.ok, true, createdOutcome.text);
  const agentTask = readTasks(t.home).find((task) => task.by === ann.id && task.op === 'check_fixture.poll')!;
  assert.deepEqual(agentTask.notify?.targets, [bob.id]);

  // Non-author agent cannot modify notify on Ann's task.
  await assert.rejects(
    ask(bob, 'schedule.update', { id: agentTask.id, notify: { when: { truthy: true }, content: 'hijack' } }),
    /不能修改他人或机主任务的执行操作、参数、条件通知或归属主题/,
  );

  // Somebody else going by @bob while the card is pending changes nothing: whom it was for was settled when it was asked.
  await ask(ann, 'schedule.create', {
    when: { kind: 'every', minutes: 15 },
    op: 'check_fixture.poll',
    args: { service: 'portal', tool: 'unread' },
    notify: { when: { path: 'json.count', gt: 0 }, targets: ['@bob'] },
  });
  const staleCard = cards.pending({ topicId: topic.id }).at(-1)!;
  t.members.save({ id: bob.id, name: 'Bob', handle: 'bob_old', adapter: 'echo' });
  const impostor = t.members.save({ name: 'Impostor', handle: 'bob', adapter: 'echo' });
  t.topics.update(topic.id, { members: [ann.id, bob.id, impostor.id] });
  const staleOutcome = await approveCard(staleCard.id);
  assert.equal(staleOutcome.ok, true);
  assert.ok((await api(t, 'GET', taskURL)).body.some((task: Task) => task.by === ann.id && task.notify?.targets?.join() === bob.id));

  // OpenAPI document serializes cleanly and exposes notify on create and update.
  const spec = await api(t, 'GET', '/api/openapi.json');
  assert.equal(spec.status, 200);
  const createSchema = spec.body.paths['/api/schedule/tasks'].post.requestBody.content['application/json'].schema;
  const updateSchema = spec.body.paths['/api/schedule/tasks/{id}'].patch.requestBody.content['application/json'].schema;
  assert.ok(createSchema.properties.notify?.properties?.when);
  assert.ok(updateSchema.properties.notify?.properties?.when);
});

test('a notify without a condition sends its content after every successful run', async (suite) => {
  const t = await testHost();
  suite.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: '巡检主题', defaultMember: ann.id });
  t.a2a.hold(true);
  const run = async (fields: object) => {
    const task = await create(t, { topicId: topic.id, op: 'topics.list', args: {}, ...fields }) as Task & { notifySummary?: string };
    assert.equal(task.notifySummary, undefined);
    const ran = await api(t, 'POST', `${taskURL}/${task.id}/run`);
    assert.equal(ran.body.notified, true, JSON.stringify(ran.body));
    const sent = t.messages.page(topic.id).at(-1)!;
    assert.equal(ran.body.open, address.message(topic.id, sent.id));
    return sent;
  };
  const sent = await run({ about: '列主题', notify: { content: '列完了', targets: ['owner'] } });
  assert.equal(sent.content, '列完了');
  assert.deepEqual(sent.to, ['owner']);
  assert.ok(sent.parts.some((part) => part.type === 'excerpt'));
  assert.equal((await run({ about: '列主题', notify: {} })).content, '定时任务已执行：列主题');
});

/* The task form as the console draws it: the dialog's fields, the values typed into them, and what confirming sends. */
function taskForm() {
  const source = readFileSync(new URL('../src/plugins/schedule/console/view.mjs', import.meta.url), 'utf8');
  let onChange: (event: { target: { id: string } }) => void = () => {};
  const install = runInNewContext('(' + source.replace(/^export default /, '') + ')', {
    document: { addEventListener(_type: string, fn: typeof onChange) { onChange = fn; } }, URLSearchParams,
  });
  type Field = { id?: string; label?: string; value?: unknown; [key: string]: unknown };
  let dialog: { title: string; text?: string; panes?: { cur: string }; fields: Field[]; on(): unknown };
  const sent: [string, string, Record<string, unknown>][] = [];
  const members = [
    { id: 'mem_ann', canReceive: true }, { id: 'mem_bob', canReceive: true }, { id: 'plugin_x', canReceive: false },
  ];
  const topics = [{ id: 'top_1', archivedAt: null }, { id: 'top_2', archivedAt: null }];
  const field = (id: string) => dialog.fields.find((one) => one.id === id);
  const { actions } = install({
    ...scheduleKeyedUi(),
    t: (key: string) => key, key: (action: string) => action, fail: assert.fail, render() {}, shown: () => true,
    store: { get: (_key: string, value: string) => value, set() {} },
    resource: scopedResources(), signal: new AbortController().signal,
    hasTopicCatalog: () => true, topicCatalog: () => topics, topicPath: (id: string) => [{ title: id }], topic: () => topics[0],
    hostsWork: () => true, away: () => '', cant: () => '',
    owner: () => ({ id: 'owner' }), members: () => members,
    topicWorksHere: (topic: string, member: { id: string }) => topic !== 'top_2' || member.id === 'mem_bob',
    line: (text: string) => text, val: (id: string) => String(field(id)?.value ?? '').trim(),
    dialog: (spec: typeof dialog) => { dialog = spec; }, dialogState: () => dialog, syncDialog() {}, focusField() {},
    /* Saving never finishes here, so the form stays open for the next step. */
    request(method: string, path: string, body: Record<string, unknown>) { sent.push([method, path, body]); return new Promise(() => {}); },
    save: (promise: Promise<unknown>) => promise,
  });
  return {
    actions, field, ids: () => Array.from(dialog.fields).filter((one) => one.pane !== 'event').map((one) => one.id ?? one.label),
    title: () => dialog.text,
    pool: () => Array.from(field('hl-sch-targets')!.pool as string[]),
    fill(id: string, value: string) { field(id)!.value = value; },
    choose(id: string, value: string) { field(id)!.value = value; onChange({ target: { id } }); },
    open(task?: object) { if (task) actions.hlSchedEdit({ task }); else { actions.hlSchedNew(); dialog.panes!.cur = 'task'; } },
    submit() { dialog.on(); return JSON.parse(JSON.stringify(sent.at(-1))) as [string, string, Record<string, unknown>]; },
    refuses(message: string) { assert.throws(() => dialog.on(), { message }); },
  };
}

test('the task form asks for one text and its recipients, and keeps operations and the condition behind a plus', () => {
  const form = taskForm();
  form.open();
  assert.deepEqual(form.ids(), ['hl-sch-content', 'fldOps', 'fldCond', 'hl-sch-targets', 'hl-sch-ref', 'hl-sch-topic', 'hl-sch-kind', 'hl-sch-at']);
  assert.deepEqual(form.pool(), ['owner', 'mem_ann', 'mem_bob'], 'the owner is a recipient like any member');

  // Content alone is a message to the topic; the weekdays are one field.
  assert.equal(form.field('hl-sch-content')!.req, true);
  form.refuses('errContent');
  form.fill('hl-sch-content', '开会了');
  form.actions.hlSchedTarget({ id: 'owner' });
  form.actions.hlSchedTarget({ id: 'mem_ann' });
  form.choose('hl-sch-kind', 'weekly');
  form.refuses('errWeekdays');
  for (const v of ['5', '1', '0']) form.actions.hlSchedWeekday({ v });
  form.actions.hlSchedWeekday({ v: '0' });
  assert.equal(form.ids().filter((id) => id === 'fldWeekdays').length, 1);
  assert.deepEqual(form.submit(), ['POST', '/api/schedule/tasks', {
    when: { kind: 'daily', time: '09:00', days: [1, 5] }, ref: '', topicId: 'top_1',
    op: 'schedule.remind', args: { id: 'top_1', content: '开会了', targets: ['owner', 'mem_ann'] },
  }]);

  // Recipients follow the topic, and a message needs one.
  form.choose('hl-sch-topic', 'top_2');
  assert.deepEqual(form.pool(), ['owner', 'mem_bob']);
  assert.deepEqual(form.submit()[2].args, { id: 'top_2', content: '开会了', targets: ['owner'] });
  form.choose('hl-sch-topic', '');
  form.refuses('errSendTopic');

  // One operation, then a condition on its result; a second operation makes it steps.
  form.choose('hl-sch-topic', 'top_1');
  form.actions.hlSchedEntryAdd({ kind: 'ops' });
  assert.deepEqual([form.field('hl-sch-content')!.label, form.field('hl-sch-content')!.req], ['fldContent', false], 'an operation keeps the Task label and makes it optional');
  assert.deepEqual([form.field('hl-sch-about')!.label, form.field('hl-sch-about')!.value], ['fldOpAbout', ''], 'adding an operation offers an optional note right under it');
  form.refuses('errOp');
  form.fill('hl-sch-ops-0', '{"op":');
  form.refuses('errOps');
  form.fill('hl-sch-ops-0', '{"op":"topics.list"}');
  form.actions.hlSchedEntryOpen({ kind: 'ops', i: '0' });
  assert.equal(form.field('hl-sch-ops-0'), undefined, 'a closed entry keeps its text behind the chip');
  assert.deepEqual(form.ids().slice(0, 3), ['hl-sch-content', 'fldOps', 'hl-sch-about']);
  const targets = ['owner', 'mem_ann'];
  let body = form.submit()[2];
  assert.equal('about' in body, false, 'an empty operation note is omitted on create');
  assert.deepEqual(body.notify, { content: '开会了', targets });
  form.fill('hl-sch-about', '列主题');
  form.actions.hlSchedEntryAdd({ kind: 'cond' });
  form.fill('hl-sch-cond-0', '{"path":"length","gt":0}');
  body = form.submit()[2];
  assert.deepEqual([body.op, body.args, body.about, body.notify], ['topics.list', {}, '列主题', { when: { path: 'length', gt: 0 }, content: '开会了', targets }]);
  form.actions.hlSchedEntryAdd({ kind: 'ops' });
  form.fill('hl-sch-ops-1', '{"as":"who","op":"members.list","args":{}}');
  body = form.submit()[2];
  assert.deepEqual(body.steps, [{ op: 'topics.list', as: 'step1' }, { as: 'who', op: 'members.list', args: {} }]);
  assert.equal(body.op, undefined);
  form.actions.hlSchedEntryRemove({ kind: 'ops', i: '0' });
  form.actions.hlSchedEntryRemove({ kind: 'ops', i: '0' });
  assert.equal(form.field('hl-sch-about'), undefined, 'removing all operations hides the operation note again');
  form.refuses('condWaits');
});

test('editing a task sends back what it held, whatever shape it has', () => {
  const when = { kind: 'once', at: at('2099-01-01T09:00:00') }, base = { id: 'task_1', topicId: 'top_1', when, about: '旧任务', title: '旧任务', ref: '' };
  const remind = { op: 'schedule.remind', args: { id: 'top_1', content: '到点了', targets: ['mem_ann'], fromThread: 'msg_1' } };
  const same = (task: object, expected: object) => {
    const form = taskForm();
    form.open({ ...base, ...task });
    assert.equal(form.title(), '', 'nothing floats above the fields');
    const ops = task !== remind, silent = ops && !('notify' in task);
    assert.deepEqual(form.ids().slice(0, 3), ops ? [silent ? 'fldContent' : 'hl-sch-content', 'fldOps', 'hl-sch-about'] : ['hl-sch-content', 'hl-sch-about', 'fldOps'],
      'the order stays, its name stands with what it names, and a text that is not sent is a plus');
    assert.equal(form.field('hl-sch-about')!.label, ops ? 'fldOpAbout' : 'fldTitle');
    assert.deepEqual(form.submit(), ['PATCH', '/api/schedule/tasks/task_1', { about: '旧任务', ref: '', topicId: 'top_1', ...expected }]);
    form.fill('hl-sch-about', '');
    assert.equal(form.submit()[2].about, '', 'cleared, the title falls back to the text or the operation');
  };
  same(remind, remind);
  const checked = { op: 'mcp.call', args: { a: 1 }, notify: { when: { path: 'n', gt: 0 }, content: '有新的', targets: ['mem_bob'], fromThread: 'msg_1', includeResult: false } };
  same(checked, checked);
  const steps = { steps: [{ as: 'a', op: 'topics.list', args: {} }] };
  same(steps, steps);
  const quiet = { op: 'signals.refresh', args: {} };
  same(quiet, quiet);
  // A reminder to somewhere else than its own topic is not plain content: it stays an operation.
  const elsewhere = { op: 'schedule.remind', args: { id: 'top_2', content: 'x' } };
  same(elsewhere, elsewhere);
  // A plugin's task only changes when it runs.
  const form = taskForm();
  form.open({ ...base, ...quiet, key: 'plugin:signals:refresh' });
  assert.deepEqual([form.title(), form.ids()], ['旧任务', ['hl-sch-kind', 'hl-sch-at']]);
  // A text can be added to a silent operation; one that is emptied stays empty.
  const silent = taskForm();
  silent.open({ ...base, ...quiet });
  silent.actions.hlSchedTextOpen();
  silent.fill('hl-sch-content', '刷新好了');
  assert.deepEqual(silent.submit()[2].notify, { content: '刷新好了' });
  const emptied = taskForm();
  emptied.open({ ...base, ...checked });
  emptied.fill('hl-sch-content', '');
  emptied.actions.hlSchedEntryRemove({ kind: 'cond', i: '0' });
  emptied.actions.hlSchedTarget({ id: 'mem_bob' });
  assert.equal(emptied.submit()[2].notify, null);
  // An unnamed operation task still offers the optional operation note (omitted when left blank); an unnamed reminder does not.
  const unnamedOp = taskForm();
  unnamedOp.open({ ...base, ...quiet, about: undefined, title: undefined });
  assert.deepEqual([unnamedOp.field('hl-sch-about')!.label, unnamedOp.field('hl-sch-about')!.value], ['fldOpAbout', '']);
  assert.equal('about' in unnamedOp.submit()[2], false);
  unnamedOp.fill('hl-sch-about', '刷新信号');
  assert.equal(unnamedOp.submit()[2].about, '刷新信号');
  const unnamedRemind = taskForm();
  unnamedRemind.open({ ...base, ...remind, about: undefined, title: undefined });
  assert.equal(unnamedRemind.field('hl-sch-about'), undefined);
  assert.equal('about' in unnamedRemind.submit()[2], false);
  // Moved to another topic, a message no longer links back to where it was set up; its operation gone, neither does a notify stay.
  const moved = taskForm();
  moved.open({ ...base, ...checked });
  moved.choose('hl-sch-topic', 'top_2');
  moved.actions.hlSchedEntryRemove({ kind: 'cond', i: '0' });
  assert.deepEqual(moved.submit()[2].notify, { content: '有新的', targets: ['mem_bob'], includeResult: false });
  moved.actions.hlSchedEntryRemove({ kind: 'ops', i: '0' });
  const last = moved.submit()[2];
  assert.deepEqual([last.op, last.args, last.notify], ['schedule.remind', { id: 'top_2', content: '有新的', targets: ['mem_bob'] }, null]);
});

test('schedule console view displays conditional notify summaries and silent/matched run status', async () => {
  const source = readFileSync(new URL('../src/plugins/schedule/console/view.mjs', import.meta.url), 'utf8');
  const install = runInNewContext('(' + source.replace(/^export default /, '') + ')', {
    document: { addEventListener() {} }, URLSearchParams,
  });
  const now = Date.now(), date = ymd(new Date(now));
  const schedule = install({
    ...scheduleKeyedUi(),
    t: (key: string, ...args: unknown[]) => args.length ? `${key}:${args.join(',')}` : key,
    key: (action: string) => action,
    fail: assert.fail,
    render() {},
    store: { get: (_key: string, value: string) => value, set() {} },
    search: { value: () => ({}), clear() {}, pick() {} },
    formatHm: () => '09:00', topicCatalog: () => [], away: () => '', cant: () => '',
    topicRef: () => ({ title: '研发巡检' }), topicAddress: (id: string) => `chat-${id}`,
    route: () => ({ route: 'schedule', tab: null, topicId: null, param: null, navSeq: 0, panelWide: false }),
    resource: scopedResources(), signal: new AbortController().signal,
    async request(_method: string, path: string) {
      if (path.startsWith('/api/schedule/tasks?')) {
        return [{
          id: 'task_poll', op: 'mcp.call', args: {}, topicId: 'top_1', enabled: true, next: now + 60_000,
          when: { kind: 'every', minutes: 30 }, rule: '每隔 30 分钟',
          notify: { when: { path: 'json.unreadCount', gt: 0 } }, notifySummary: 'json.unreadCount > 0',
        }, {
          id: 'task_steps', title: '多步巡检', steps: [{ as: 'ch', op: 'channel.state', args: {} }, { as: 'jb', op: 'instances.jobs', args: {} }],
          topicId: 'top_1', enabled: true, next: now + 120_000, when: { kind: 'every', minutes: 15 }, rule: '每隔 15 分钟',
          notify: { when: { path: 'jb.length', equals: 0 } }, notifySummary: 'jb.length === 0',
        }];
      }
      if (path.startsWith('/api/schedule/day?')) {
        return {
          date,
          events: [],
          ran: [
            { id: 'run_silent', taskId: 'task_poll', op: 'mcp.call', args: {}, topicId: 'top_1', at: now - 10_000, due: now - 10_000, outcome: 'completed', late: false, notified: false },
            {
              id: 'run_sent', taskId: 'task_steps', steps: [{ as: 'ch', op: 'channel.state', args: {} }],
              stepsResult: [{ as: 'ch', op: 'channel.state', ok: true }],
              topicId: 'top_1', at: now - 5_000, due: now - 5_000, outcome: 'completed', late: false, notified: true, open: 'chat-top_1/msg_1',
            },
          ],
          due: [],
        };
      }
      return [{ date, tasks: 2 }];
    },
    shown: () => true,
  });
  schedule.actions.hlSchedMove({ v: '0' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const vm = schedule.models.hlSchedule();
  assert.match(vm.tasks[0].sub, /notifyWhen:json\.unreadCount > 0/);
  assert.deepEqual([vm.tasks[0].title, vm.tasks[1].title], ['mcp.call', '多步巡检'], 'without a title the row is called by its operation');
  assert.match(vm.tasks[1].sub, /stepsLabel:2,ch, jb/);
  assert.match(vm.items[0].sub, /notifySilent/);
  assert.ok(vm.items[0].kv.some((row: { k: string; v: string }) => row.k === 'kvNotify' && row.v === 'notifySilent'));
  assert.match(vm.items[1].sub, /notifySent/);
  assert.ok(vm.items[1].kv.some((row: { k: string; v: string }) => row.k === 'kvNotify' && row.v === 'notifySent'));
  assert.ok(vm.items[1].kv.some((row: { k: string; v: string }) => row.k === 'kvSteps' && row.v.includes('ch(channel.state): stepOk')));
  assert.match(vm.items[1].argsText, /channel\.state/);
});

test('multi-step schedule tasks compose multiple ops sequentially, evaluate cross-op conditions, abort on failure, and enforce G1 boundaries', async (suite) => {
  // Unit validation for readTaskSteps and formatStepsSummary.
  const parsed = readTaskSteps([
    { as: ' channel ', op: ' channel.state ' },
    { as: 'jobs', op: 'instances.jobs', args: { running: true } },
  ]);
  assert.deepEqual(parsed, [
    { as: 'channel', op: 'channel.state', args: {} },
    { as: 'jobs', op: 'instances.jobs', args: { running: true } },
  ]);
  assert.match(formatStepsSummary(parsed), /按序执行 2 步：1\. \[channel\] channel\.state → 2\. \[jobs\] instances\.jobs/);
  for (const bad of [
    [],
    Array.from({ length: 6 }, (_, i) => ({ as: `s${i}`, op: 'host.status' })),
    [{ as: 'dup', op: 'host.status' }, { as: 'dup', op: 'topics.list' }],
    [{ as: 'bad.name', op: 'host.status' }],
    [{ as: '1bad', op: 'host.status' }],
    [{ as: '__proto__', op: 'host.status' }],
    [{ as: 'a', op: '' }],
    [{ as: 'a', op: 'host.status', args: [] }],
  ]) {
    assert.throws(() => readTaskSteps(bad as never), `refused steps: ${JSON.stringify(bad)}`);
  }

  let channelLive: string[] = ['turn_1'];
  let activeJobs: string[] = [];
  let unreadCount = 2;
  let failStep2 = false;
  let step3Calls = 0;
  const stepsFixture: Plugin = {
    name: 'steps_fixture',
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.effect(entry.group('steps_fixture', '多步组合测试'));
      ctx.effect(entry.op({
        name: 'steps_fixture.channel', about: '模拟频道状态',
        input: object({}), http: ['GET', '/api/steps_fixture/channel'], agent: true,
        run: () => ({ live: channelLive }),
      }));
      ctx.effect(entry.op({
        name: 'steps_fixture.jobs', about: '模拟后台任务列表',
        input: object({ who: { type: 'string', member: true } }), http: ['POST', '/api/steps_fixture/jobs'], agent: true,
        run: () => {
          if (failStep2) throw new Error('jobs rpc down');
          return activeJobs;
        },
      }));
      ctx.effect(entry.op({
        name: 'steps_fixture.mcp', about: '模拟外部 MCP 查询',
        input: object({ tool: { type: 'string' } }), http: ['POST', '/api/steps_fixture/mcp'], agent: true,
        run: () => {
          step3Calls++;
          return { ok: true, isError: false, text: JSON.stringify({ unreadCount }), json: { unreadCount } };
        },
      }));
    },
  };

  const t = await testHost(undefined, [stepsFixture]);
  suite.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: '多步巡检主题', defaultMember: ann.id });
  t.topics.update(topic.id, { members: [ann.id, bob.id] });

  // Mutual exclusivity & invalid shapes.
  assert.equal((await api(t, 'POST', taskURL, { when: nextHour(), topicId: topic.id, op: 'host.status', steps: [{ as: 'a', op: 'host.status' }] })).status, 400);
  assert.equal((await api(t, 'POST', taskURL, { when: nextHour(), topicId: topic.id, steps: [{ as: 'a', op: 'host.status' }], args: {} })).status, 400);
  assert.equal((await api(t, 'POST', taskURL, { when: nextHour(), topicId: topic.id })).status, 400);
  assert.equal((await api(t, 'POST', taskURL, {
    when: nextHour(), topicId: topic.id,
    steps: [{ as: 'r', op: 'schedule.remind', args: { id: topic.id, content: 'hi' } }],
    notify: { when: { truthy: true } },
  })).status, 400);

  const task = await create(t, {
    topicId: topic.id,
    about: '零-token 防挂起与未读巡检',
    steps: [
      { as: 'channel', op: 'steps_fixture.channel' },
      { as: 'jobs', op: 'steps_fixture.jobs', args: {} },
      { as: 'mcp', op: 'steps_fixture.mcp', args: { tool: 'unread' } },
    ],
    notify: {
      when: {
        all: [
          { path: 'channel.live.length', equals: 0 },
          { path: 'jobs.length', equals: 0 },
          { path: 'mcp.json.unreadCount', gt: 0 },
        ],
      },
      content: '当前空闲且有未读项，请接手处理',
      targets: ['@ann'],
    },
  });
  assert.equal(task.op, undefined);
  assert.equal(task.steps?.length, 3);

  t.a2a.hold(true);
  // 1. Unmatched (channel.live has 1 item) -> silent, 0 messages, stepsResult has 3 ok entries.
  const silent = await api(t, 'POST', `${taskURL}/${task.id}/run`);
  assert.equal(silent.status, 200, JSON.stringify(silent.body));
  assert.equal(silent.body.notified, false);
  assert.equal(silent.body.stepsResult.length, 3);
  assert.equal(silent.body.stepsResult.every((s: { ok: boolean }) => s.ok), true);
  assert.equal(t.messages.page(topic.id).length, 0);

  // 2. Matched (channel.live empty, jobs empty, unreadCount = 2) -> notifies topic with aggregated excerpt.
  channelLive = [];
  const matched = await api(t, 'POST', `${taskURL}/${task.id}/run`);
  assert.equal(matched.status, 200, JSON.stringify(matched.body));
  assert.equal(matched.body.notified, true);
  assert.match(matched.body.open, new RegExp(`^chat-${topic.id}/msg_`));
  const msgs = t.messages.page(topic.id);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0]!.content, '当前空闲且有未读项，请接手处理');
  assert.equal(msgs[0]!.parts[0]!.type, 'excerpt');
  assert.match((msgs[0]!.parts[0] as { text: string }).text, /unreadCount/);

  // 3. Step 2 fails -> stops immediately without running step 3, records partial stepsResult, no notify sent.
  const beforeStep3 = step3Calls;
  failStep2 = true;
  const failed = await api(t, 'POST', `${taskURL}/${task.id}/run`);
  assert.equal(failed.status, 400);
  assert.match(failed.body.error, /步骤 2（jobs · steps_fixture\.jobs）失败：jobs rpc down/);
  assert.equal(step3Calls, beforeStep3, 'step 3 must not execute after step 2 fails');
  assert.equal(t.messages.page(topic.id).length, 1);
  const failedRun = runRows(t.home).findLast((r) => r.taskId === task.id)!;
  assert.deepEqual(failedRun.stepsResult?.map((s) => [s.as, s.ok]), [['channel', true], ['jobs', false]]);

  // 4. PATCH mode switching and invalid top-level args on multi-step task.
  assert.equal((await api(t, 'PATCH', `${taskURL}/${task.id}`, { args: { bad: true } })).status, 400);
  const switchedToSingle = await api(t, 'PATCH', `${taskURL}/${task.id}`, { op: 'steps_fixture.channel', args: {} });
  assert.equal(switchedToSingle.status, 200, JSON.stringify(switchedToSingle.body));
  assert.equal(switchedToSingle.body.op, 'steps_fixture.channel');
  assert.equal(switchedToSingle.body.steps, undefined);
  const switchedBack = await api(t, 'PATCH', `${taskURL}/${task.id}`, {
    steps: [{ as: 'channel', op: 'steps_fixture.channel' }],
  });
  assert.equal(switchedBack.status, 200, JSON.stringify(switchedBack.body));
  assert.equal(switchedBack.body.op, undefined);
  assert.equal(switchedBack.body.steps.length, 1);

  // 5. Member G1 enforcement, approval card step listing, bind snapshot on step member arg, and non-author protection.
  const entry = t.host.runtime.get('entry');
  const cards = t.host.runtime.get('cards');
  const ask = (member: typeof ann, op: string, args: object) =>
    entry.say(op, args, { member, topicId: topic.id, why: '配置多步组合巡检' }) as Promise<string>;
  const approveCard = async (cardId: string) => {
    const msg = cards.get(cardId)!;
    const card = msg.parts[0] as { rev: number };
    cards.answer(cardId, 'owner', { rev: card.rev, approved: true });
    await until(() => !!(cards.get(cardId)!.parts[0] as { outcome?: { ok: boolean } }).outcome, 'card outcome');
    return (cards.get(cardId)!.parts[0] as { outcome: { ok: boolean; text?: string } }).outcome;
  };

  await assert.rejects(
    ask(ann, 'schedule.create', {
      when: { kind: 'every', minutes: 10 },
      steps: [{ as: 'ok', op: 'steps_fixture.channel' }, { as: 'bad', op: 'channel.send', args: { id: topic.id, content: 'x' } }],
    }),
    /只能由人在控制台执行/,
  );
  await assert.rejects(
    ask(ann, 'schedule.create', {
      when: { kind: 'every', minutes: 10 },
      steps: [{ as: 'ok', op: 'steps_fixture.channel' }, { as: 'bad', op: 'topics.restore', args: { id: topic.id } }],
    }),
    /需要审批/,
  );

  await ask(ann, 'schedule.create', {
    when: { kind: 'every', minutes: 15 },
    about: '成员多步巡检',
    steps: [
      { as: 'channel', op: 'steps_fixture.channel' },
      { as: 'jobs', op: 'steps_fixture.jobs', args: { who: '@bob' } },
    ],
    notify: { when: { path: 'channel.live.length', equals: 0 }, content: '空闲提醒', targets: ['@ann'] },
  });
  const card = cards.pending({ topicId: topic.id }).at(-1)!;
  const cardText = ((card.parts[0] as { items?: { fields?: { label: string; value: string }[] }[] }).items ?? [])
    .flatMap((item) => item.fields ?? []).map((f) => `${f.label}:${f.value}`).join('\n');
  assert.match(cardText, /按序执行 2 步/);
  assert.match(cardText, /\[channel\] steps_fixture\.channel/);
  assert.match(cardText, /\[jobs\] steps_fixture\.jobs/);
  assert.match(cardText, /channel\.live\.length === 0/);
  const okOutcome = await approveCard(card.id);
  assert.equal(okOutcome.ok, true, okOutcome.text);
  const memberTask = readTasks(t.home).find((one) => one.by === ann.id && one.steps?.length === 2)!;
  assert.equal(memberTask.steps![1]!.args.who, bob.id, 'step member arg is normalized to stable member ID');

  await assert.rejects(
    ask(bob, 'schedule.update', { id: memberTask.id, steps: [{ as: 'c', op: 'steps_fixture.channel' }] }),
    /不能修改他人或机主任务的执行操作/,
  );

  // Rebinding @bob while a multi-step card is pending invalidates the bind snapshot.
  await ask(ann, 'schedule.create', {
    when: { kind: 'every', minutes: 20 },
    steps: [{ as: 'jobs', op: 'steps_fixture.jobs', args: { who: '@bob' } }],
  });
  const pendingStepCard = cards.pending({ topicId: topic.id }).at(-1)!;
  t.members.save({ id: bob.id, name: 'Bob', handle: 'bob_prev', adapter: 'echo' });
  const imp = t.members.save({ name: 'Imp', handle: 'bob', adapter: 'echo' });
  t.topics.update(topic.id, { members: [ann.id, bob.id, imp.id] });
  const rebindOutcome = await approveCard(pendingStepCard.id);
  assert.equal(rebindOutcome.ok, false);
  assert.match(rebindOutcome.text!, /批准的对象已经变了/);
});

test('recurring tasks tolerate transient auto-run failures, clear notice on recovery, and disable after 5 consecutive failures', async ({ mock }) => {
  let behavior: 'ok' | 'network' | 'mcp400' = 'network';
  const flakyFixture: Plugin = {
    name: 'flaky_fixture',
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.effect(entry.group('flaky_fixture', '抖动测试'));
      ctx.effect(entry.op({
        name: 'flaky_fixture.poll',
        about: '模拟偶发失败的巡检接口',
        input: object({}),
        http: ['POST', '/api/flaky_fixture/poll'],
        agent: true,
        run() {
          if (behavior === 'network') throw new Error('fetch failed');
          if (behavior === 'mcp400') throw new HttpError(400, '调用外部 MCP 失败：fetch failed');
          return { ok: true, count: 0 };
        },
      }));
    },
  };
  const t = await testHost(undefined, [flakyFixture]);
  try {
    await t.host.runtime.disable('signals');
    const now = Date.now();
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
    const topic = t.topics.create({ title: '瞬时网络抖动巡检' });
    const notices = t.host.runtime.get('notices');

    // Single-op recurring task: transient failures 1-2 keep enabled=true, single notice without "已停用"; recovery clears notice and resets counter.
    const single = await create(t, {
      topicId: topic.id, op: 'flaky_fixture.poll', args: {}, about: 'MCP 评论巡检',
    }, { kind: 'every', minutes: 1, from: now });

    // Multi-step recurring task: transient failure in steps also keeps enabled=true.
    const multi = await create(t, {
      topicId: topic.id,
      steps: [{ as: 'poll', op: 'flaky_fixture.poll', args: {} }],
      about: '多步巡检',
    }, { kind: 'every', minutes: 1, from: now });

    const drain = async () => {
      for (let k = 0; k < 10; k++) await Promise.resolve();
    };

    // Failure 1 (plain Error('fetch failed'))
    mock.timers.tick(60_000);
    await drain();
    assert.equal(runRows(t.home).filter((r) => r.taskId === single.id && r.error !== undefined).length, 1);
    assert.equal(runRows(t.home).filter((r) => r.taskId === multi.id && r.error !== undefined).length, 1);
    let tasks = (await api(t, 'GET', taskURL)).body as Task[];
    assert.equal(tasks.find((one) => one.id === single.id)!.enabled, true);
    assert.equal(tasks.find((one) => one.id === multi.id)!.enabled, true);
    const singleNotices1 = notices.list().filter((n) => n.key === 'schedule:' + single.id);
    assert.equal(singleNotices1.length, 1);
    assert.match(singleNotices1[0]!.text, /定时任务执行失败（连续失败 1\/5 次：fetch failed）：MCP 评论巡检/);
    assert.doesNotMatch(singleNotices1[0]!.text, /已停用/);
    const multiNotice1 = notices.list().find((n) => n.key === 'schedule:' + multi.id);
    assert.ok(multiNotice1);
    assert.match(multiNotice1.text, /连续失败 1\/5 次/);
    assert.doesNotMatch(multiNotice1.text, /已停用/);

    // Failure 2 (HttpError 400 wrapped by mcp.call): still enabled, notice updated in place (still 1 notice)
    behavior = 'mcp400';
    mock.timers.tick(60_000);
    await drain();
    assert.equal(runRows(t.home).filter((r) => r.taskId === single.id && r.error !== undefined).length, 2);
    assert.equal(runRows(t.home).filter((r) => r.taskId === multi.id && r.error !== undefined).length, 2);
    tasks = (await api(t, 'GET', taskURL)).body as Task[];
    assert.equal(tasks.find((one) => one.id === single.id)!.enabled, true);
    assert.equal(tasks.find((one) => one.id === multi.id)!.enabled, true);
    const singleNotices2 = notices.list().filter((n) => n.key === 'schedule:' + single.id);
    assert.equal(singleNotices2.length, 1);
    assert.match(singleNotices2[0]!.text, /连续失败 2\/5 次：调用外部 MCP 失败：fetch failed/);
    assert.doesNotMatch(singleNotices2[0]!.text, /已停用/);

    // Recovery run succeeds: clears failure count and removes notice automatically.
    behavior = 'ok';
    mock.timers.tick(60_000);
    await drain();
    assert.equal(runRows(t.home).filter((r) => r.taskId === single.id && r.ok === true).length, 1);
    assert.equal(runRows(t.home).filter((r) => r.taskId === multi.id && r.ok === true).length, 1);
    assert.equal(notices.list().some((n) => n.key === 'schedule:' + single.id), false);
    assert.equal(notices.list().some((n) => n.key === 'schedule:' + multi.id), false);

    // Disable multi so only single runs for the 5-consecutive-failure threshold test.
    assert.equal((await api(t, 'PATCH', `${taskURL}/${multi.id}`, { enabled: false })).status, 200);

    // 5 consecutive transient failures: 1..4 stay enabled, 5th disables with "连续失败 5 次" notice.
    behavior = 'mcp400';
    for (let i = 1; i <= 4; i++) {
      mock.timers.tick(60_000);
      await drain();
      assert.equal(runRows(t.home).filter((r) => r.taskId === single.id && r.error !== undefined).length, 2 + i);
      tasks = (await api(t, 'GET', taskURL)).body as Task[];
      assert.equal(tasks.find((one) => one.id === single.id)!.enabled, true, `should remain enabled after failure ${i}`);
      const notice = notices.list().find((n) => n.key === 'schedule:' + single.id)!;
      assert.match(notice.text, new RegExp(`连续失败 ${i}/5 次：调用外部 MCP 失败：fetch failed`));
      assert.doesNotMatch(notice.text, /已停用/);
    }

    mock.timers.tick(60_000);
    await drain();
    assert.equal(runRows(t.home).filter((r) => r.taskId === single.id && r.error !== undefined).length, 7);
    tasks = (await api(t, 'GET', taskURL)).body as Task[];
    assert.equal(tasks.find((one) => one.id === single.id)!.enabled, false, 'should auto-disable on 5th consecutive transient failure');
    const disabledNotice = notices.list().find((n) => n.key === 'schedule:' + single.id)!;
    assert.match(disabledNotice.text, /连续失败 5 次：调用外部 MCP 失败：fetch failed.*已停用.*MCP 评论巡检/);

    // Re-enabling resets the failure counter and clears the notice; next transient failure keeps it enabled.
    assert.equal((await api(t, 'PATCH', `${taskURL}/${single.id}`, { enabled: true })).status, 200);
    assert.equal(notices.list().some((n) => n.key === 'schedule:' + single.id), false);
    mock.timers.tick(60_000);
    await drain();
    assert.equal(runRows(t.home).filter((r) => r.taskId === single.id && r.error !== undefined).length, 8);
    tasks = (await api(t, 'GET', taskURL)).body as Task[];
    assert.equal(tasks.find((one) => one.id === single.id)!.enabled, true);
    assert.match(notices.list().find((n) => n.key === 'schedule:' + single.id)!.text, /连续失败 1\/5 次/);
  } finally {
    mock.timers.reset();
    await t.close();
  }
});

test('permanent configuration or permission errors disable immediately while temporary missing-op 404 stays enabled', async ({ mock }) => {
  let mode: 'forbidden' | 'badArgs' | 'ok' = 'forbidden';
  let disposeOp: (() => void) | undefined;
  let registerOp: (() => void) | undefined;
  const permFixture: Plugin = {
    name: 'perm_fixture',
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.effect(entry.group('perm_fixture', '永久错误测试'));
      registerOp = () => {
        disposeOp?.();
        disposeOp = entry.op({
          name: 'perm_fixture.run',
          about: '模拟配置或权限错误',
          input: object({}),
          http: ['POST', '/api/perm_fixture/run'],
          agent: true,
          run() {
            if (mode === 'forbidden') throw new HttpError(403, '外部 MCP 服务在当前主题未启用');
            if (mode === 'badArgs') throw new ArgsError('参数格式不对');
            return { ok: true };
          },
        });
      };
      registerOp();
      ctx.effect(() => { disposeOp?.(); disposeOp = undefined; });
    },
  };
  const t = await testHost(undefined, [permFixture]);
  try {
    await t.host.runtime.disable('signals');
    const now = Date.now();
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
    const topic = t.topics.create({ title: '永久错误与重载窗口巡检' });
    const notices = t.host.runtime.get('notices');
    const drain = async () => {
      for (let k = 0; k < 10; k++) await Promise.resolve();
    };

    // 1. 403 forbidden -> immediate disable on 1st failure
    const t403 = await create(t, {
      topicId: topic.id, op: 'perm_fixture.run', args: {}, about: '权限受限任务',
    }, { kind: 'every', minutes: 1, from: now });
    mock.timers.tick(60_000);
    await drain();
    assert.equal(runRows(t.home).some((r) => r.taskId === t403.id && r.error !== undefined), true);
    assert.equal(((await api(t, 'GET', taskURL)).body as Task[]).find((one) => one.id === t403.id)!.enabled, false);
    const n403 = notices.list().find((n) => n.key === 'schedule:' + t403.id)!;
    assert.match(n403.text, /外部 MCP 服务在当前主题未启用.*已停用/);
    assert.doesNotMatch(n403.text, /连续失败/);

    // 2. 403 forbidden inside multi-step steps -> immediate disable on 1st failure
    const tStep403 = await create(t, {
      topicId: topic.id, steps: [{ as: 'check', op: 'perm_fixture.run', args: {} }], about: '多步权限受限',
    }, { kind: 'every', minutes: 1, from: Date.now() });
    mock.timers.tick(60_000);
    await drain();
    assert.equal(runRows(t.home).some((r) => r.taskId === tStep403.id && r.error !== undefined), true);
    assert.equal(((await api(t, 'GET', taskURL)).body as Task[]).find((one) => one.id === tStep403.id)!.enabled, false);
    assert.match(notices.list().find((n) => n.key === 'schedule:' + tStep403.id)!.text, /外部 MCP 服务在当前主题未启用.*已停用/);

    // 3. ArgsError -> immediate disable on 1st failure
    mode = 'badArgs';
    const tArgs = await create(t, {
      topicId: topic.id, op: 'perm_fixture.run', args: {}, about: '参数错误任务',
    }, { kind: 'every', minutes: 1, from: Date.now() });
    mock.timers.tick(60_000);
    await drain();
    assert.equal(runRows(t.home).some((r) => r.taskId === tArgs.id && r.error !== undefined), true);
    assert.equal(((await api(t, 'GET', taskURL)).body as Task[]).find((one) => one.id === tArgs.id)!.enabled, false);
    assert.match(notices.list().find((n) => n.key === 'schedule:' + tArgs.id)!.text, /参数格式不对.*已停用/);

    // 4. Temporary missing op (HTTP 404 during plugin reload): stays enabled on 1st failure and recovers once op returns.
    mode = 'ok';
    const tReload = await create(t, {
      topicId: topic.id, op: 'perm_fixture.run', args: {}, about: '插件重载窗口任务',
    }, { kind: 'every', minutes: 1, from: Date.now() });
    disposeOp!();
    mock.timers.tick(60_000);
    await drain();
    assert.equal(runRows(t.home).some((r) => r.taskId === tReload.id && r.error?.includes('没有 perm_fixture.run 这个接口')), true);
    assert.equal(((await api(t, 'GET', taskURL)).body as Task[]).find((one) => one.id === tReload.id)!.enabled, true);
    const nReload = notices.list().find((n) => n.key === 'schedule:' + tReload.id)!;
    assert.match(nReload.text, /没有 perm_fixture\.run 这个接口/);
    assert.doesNotMatch(nReload.text, /已停用/);

    // Plugin finishes reloading -> next run succeeds and clears notice automatically.
    registerOp!();
    mock.timers.tick(60_000);
    await drain();
    assert.equal(runRows(t.home).some((r) => r.taskId === tReload.id && r.ok === true), true);
    assert.equal(notices.list().some((n) => n.key === 'schedule:' + tReload.id), false);
  } finally {
    mock.timers.reset();
    await t.close();
  }
});

test('migrateScheduleFromThread converts legacy args.thread and notify.thread offline so tasks fire cleanly after upgrade', async (suite) => {
  const { migrateScheduleFromThread } = await import('../scripts/migrate-schedule-from-thread.ts');
  const probe: Plugin = {
    name: 'migrate_probe',
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.effect(entry.group('migrate_probe', '迁移测试'));
      ctx.effect(entry.op({
        name: 'migrate_probe.check', about: '返回命中对象', input: object({}), http: ['POST', '/api/migrate_probe/check'], agent: true,
        run: () => ({ ok: true, count: 1 }),
      }));
    },
  };
  const t = await testHost(undefined, [probe]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Migration topic', defaultMember: ann.id });
  const floor = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '原楼头', to: [] });
  const remindTask = await create(t, {
    topicId: topic.id, op: 'schedule.remind', args: { id: topic.id, content: '历史提醒', targets: [ann.id] }, about: '历史提醒任务',
  });
  const notifyTask = await create(t, {
    topicId: topic.id, op: 'migrate_probe.check', args: {}, about: '历史条件通知',
    notify: { when: { path: 'count', gt: 0 }, content: '命中通知', targets: [ann.id] },
  });
  const home = t.home;
  await t.close(true);

  // Inject legacy `args.thread` and `notify.thread` directly into persisted tasks.json as pre-Step-A hosts wrote them.
  const tasksPath = join(home, 'plugins', 'schedule', 'tasks.json');
  const raw = JSON.parse(readFileSync(tasksPath, 'utf8')) as Record<string, unknown>[];
  for (const row of raw) {
    if (row.id === remindTask.id) (row.args as Record<string, unknown>).thread = floor.id;
    if (row.id === notifyTask.id) (row.notify as Record<string, unknown>).thread = floor.id;
  }
  writeFileSync(tasksPath, JSON.stringify(raw, null, 2));

  const preview = migrateScheduleFromThread(home, false);
  assert.deepEqual(preview.changes, [
    { id: remindTask.id, fields: ['args.thread -> args.fromThread'] },
    { id: notifyTask.id, fields: ['notify.thread -> notify.fromThread'] },
  ]);
  assert.equal(preview.backup, undefined);

  const applied = migrateScheduleFromThread(home, true);
  assert.equal(applied.changes.length, 2);
  assert.ok(applied.backup && existsSync(applied.backup));
  assert.deepEqual(migrateScheduleFromThread(home, true).changes, [], 'second run is a no-op');

  const restarted = await testHost(home, [probe]);
  suite.after(() => restarted.close());
  restarted.a2a.hold(true);
  const runRemind = await api(restarted, 'POST', `${taskURL}/${remindTask.id}/run`);
  assert.equal(runRemind.status, 200, JSON.stringify(runRemind.body));
  const runNotify = await api(restarted, 'POST', `${taskURL}/${notifyTask.id}/run`);
  assert.equal(runNotify.status, 200, JSON.stringify(runNotify.body));

  const messages = restarted.messages.page(topic.id).filter((m) => m.from.id === 'schedule:reminder');
  assert.equal(messages.length, 2);
  for (const m of messages) {
    assert.equal(m.thread, null);
    assert.ok(m.parts.some((part) => part.type === 'reference' && part.dir === 'in' && part.address === `chat-${topic.id}/${floor.id}`));
  }
});

test('agent-created topic tasks stay quiet on transient retries 1..4 and notify the owning topic creator on auto-disable or one-shot failure', async ({ mock }) => {
  let mode: 'transient' | 'forbidden' | 'ok' = 'transient';
  const fixture: Plugin = {
    name: 'agent_fail_fixture',
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.effect(entry.group('agent_fail_fixture', '成员任务失败分流测试'));
      ctx.effect(entry.op({
        name: 'agent_fail_fixture.poll',
        about: '模拟成员定时巡检',
        input: object({}),
        http: ['POST', '/api/agent_fail_fixture/poll'],
        agent: true,
        run() {
          if (mode === 'transient') throw new HttpError(400, '调用外部 MCP 失败：429 Too Many Requests');
          if (mode === 'forbidden') throw new HttpError(403, '外部 MCP 服务在当前主题未启用');
          return { ok: true, count: 0 };
        },
      }));
    },
  };
  const t = await testHost(undefined, [fixture]);
  try {
    await t.host.runtime.disable('signals');
    const now = Date.now();
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
    t.a2a.hold(true);
    const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
    const topic = t.topics.create({ title: 'RSI 评论巡检' });
    const floor = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '巡检楼头', to: [] });
    const entry = t.host.runtime.get('entry');
    const cards = t.host.runtime.get('cards');
    const notices = t.host.runtime.get('notices');
    const drain = async () => {
      for (let k = 0; k < 10; k++) await Promise.resolve();
    };
    const createByMember = async (args: object, topicId = topic.id): Promise<Task> => {
      const before = new Set(((await api(t, 'GET', taskURL)).body as Task[]).map((one) => one.id));
      await entry.say('schedule.create', args, { member: ann, topicId, why: '创建主题巡检任务' });
      const pending = cards.pending({ topicId }).at(-1)!;
      const card = pending.parts[0] as { rev: number };
      cards.answer(pending.id, 'owner', { rev: card.rev, approved: true });
      await drain();
      const created = ((await api(t, 'GET', taskURL)).body as Task[]).find((one) => !before.has(one.id));
      assert.ok(created, 'approved member task should be created');
      return created;
    };
    const reminderMsgs = () => t.messages.page(topic.id).filter((m) => m.from.id === 'schedule:reminder');

    // 1. Agent recurring task with notify.fromThread
    const recurring = await createByMember({
      when: { kind: 'every', minutes: 1, from: now },
      topicId: topic.id,
      op: 'agent_fail_fixture.poll',
      args: {},
      about: '门户评论巡检',
      notify: { when: { path: 'count', gt: 0 }, fromThread: floor.id, targets: [ann.id] },
    });

    // Transient failures 1..2: recorded in runs, enabled=true, NO topic message, NO owner inbox notice.
    for (let i = 1; i <= 2; i++) {
      mock.timers.tick(60_000);
      await drain();
      assert.equal(runRows(t.home).filter((r) => r.taskId === recurring.id && r.error !== undefined).length, i);
      assert.equal(((await api(t, 'GET', taskURL)).body as Task[]).find((one) => one.id === recurring.id)!.enabled, true);
      assert.equal(reminderMsgs().length, 0, `no topic message on transient failure ${i}`);
      assert.equal(notices.list().some((n) => n.key === 'schedule:' + recurring.id), false, `no owner notice on transient failure ${i}`);
    }

    // Recovery run succeeds silently and resets counter.
    mode = 'ok';
    mock.timers.tick(60_000);
    await drain();
    assert.equal(runRows(t.home).filter((r) => r.taskId === recurring.id && r.ok === true).length, 1);
    assert.equal(reminderMsgs().length, 0);
    assert.equal(notices.list().some((n) => n.key === 'schedule:' + recurring.id), false);

    // 5 consecutive transient failures: 1..4 silent, 5th auto-disables and sends ONE topic message targeting creator with source floor capsule.
    mode = 'transient';
    for (let i = 1; i <= 4; i++) {
      mock.timers.tick(60_000);
      await drain();
      assert.equal(((await api(t, 'GET', taskURL)).body as Task[]).find((one) => one.id === recurring.id)!.enabled, true);
      assert.equal(reminderMsgs().length, 0);
      assert.equal(notices.list().some((n) => n.key === 'schedule:' + recurring.id), false);
    }

    mock.timers.tick(60_000);
    await drain();
    assert.equal(((await api(t, 'GET', taskURL)).body as Task[]).find((one) => one.id === recurring.id)!.enabled, false);
    assert.equal(notices.list().some((n) => n.key === 'schedule:' + recurring.id), false, 'owner inbox stays clear for agent topic task');
    const msgsAfterDisable = reminderMsgs();
    assert.equal(msgsAfterDisable.length, 1);
    const disableMsg = msgsAfterDisable[0]!;
    assert.deepEqual(disableMsg.to, [ann.id]);
    assert.match(disableMsg.content, new RegExp(`门户评论巡检.*${recurring.id}.*连续失败 5 次.*429 Too Many Requests.*已自动停用`));
    assert.equal(disableMsg.thread, null);
    assert.ok(disableMsg.parts.some((part) => part.type === 'reference' && part.dir === 'in' && part.address === `chat-${topic.id}/${floor.id}`));
    const failedRuns = runRows(t.home).filter((r) => r.taskId === recurring.id && r.error !== undefined);
    assert.equal(failedRuns.length, 7);
    assert.equal(failedRuns[failedRuns.length - 1]!.open, `chat-${topic.id}/${disableMsg.id}`);

    // 2. Agent recurring task hitting permanent failure (403) disables on 1st failure and notifies topic creator directly.
    mode = 'forbidden';
    const permTask = await createByMember({
      when: { kind: 'every', minutes: 1, from: Date.now() },
      topicId: topic.id,
      op: 'agent_fail_fixture.poll',
      args: {},
      about: '权限受限巡检',
    });
    mock.timers.tick(60_000);
    await drain();
    assert.equal(((await api(t, 'GET', taskURL)).body as Task[]).find((one) => one.id === permTask.id)!.enabled, false);
    assert.equal(notices.list().some((n) => n.key === 'schedule:' + permTask.id), false);
    const msgsAfterPerm = reminderMsgs();
    assert.equal(msgsAfterPerm.length, 2);
    const permMsg = msgsAfterPerm[1]!;
    assert.deepEqual(permMsg.to, [ann.id]);
    assert.match(permMsg.content, new RegExp(`权限受限巡检.*${permTask.id}.*外部 MCP 服务在当前主题未启用.*已自动停用`));
    assert.doesNotMatch(permMsg.content, /连续失败/);

    // 3. Agent one-shot task failing sends failure message to topic creator with no owner notice.
    mode = 'transient';
    const onceTask = await createByMember({
      when: { kind: 'once', at: Date.now() + 60_000 },
      topicId: topic.id,
      op: 'agent_fail_fixture.poll',
      args: {},
      about: '一次性检查',
    });
    mock.timers.tick(60_000);
    await drain();
    assert.equal(notices.list().some((n) => n.key === 'schedule:' + onceTask.id), false);
    const msgsAfterOnce = reminderMsgs();
    assert.equal(msgsAfterOnce.length, 3);
    const onceMsg = msgsAfterOnce[2]!;
    assert.deepEqual(onceMsg.to, [ann.id]);
    assert.match(onceMsg.content, new RegExp(`一次性定时任务.*一次性检查.*${onceTask.id}.*429 Too Many Requests`));
    assert.doesNotMatch(onceMsg.content, /已自动停用/);
  } finally {
    mock.timers.reset();
    await t.close();
  }
});

test('agent-created topic task failures fall back to owner notices when creator or topic is unavailable, and plugin tasks stay in owner notices', async ({ mock }) => {
  const fixture: Plugin = {
    name: 'fallback_fixture',
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.effect(entry.group('fallback_fixture', '失败兜底测试'));
      ctx.effect(entry.op({
        name: 'fallback_fixture.fail',
        about: '总是失败',
        input: object({}),
        http: ['POST', '/api/fallback_fixture/fail'],
        agent: true,
        run() {
          throw new HttpError(403, '配置失效');
        },
      }));
    },
  };
  const t = await testHost(undefined, [fixture]);
  try {
    await t.host.runtime.disable('signals');
    const now = Date.now();
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
    t.a2a.hold(true);
    const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
    const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
    const topic1 = t.topics.create({ title: '成员离开的主题' });
    const topic2 = t.topics.create({ title: '即将删除的主题' });
    const entry = t.host.runtime.get('entry');
    const cards = t.host.runtime.get('cards');
    const notices = t.host.runtime.get('notices');
    const schedule = t.host.runtime.get('schedule');
    const drain = async () => {
      for (let k = 0; k < 10; k++) await Promise.resolve();
    };
    const createByMember = async (args: object, topicId: string): Promise<Task> => {
      const before = new Set(((await api(t, 'GET', taskURL)).body as Task[]).map((one) => one.id));
      await entry.say('schedule.create', args, { member: ann, topicId, why: '创建主题巡检任务' });
      const pending = cards.pending({ topicId }).at(-1)!;
      const card = pending.parts[0] as { rev: number };
      cards.answer(pending.id, 'owner', { rev: card.rev, approved: true });
      await drain();
      const created = ((await api(t, 'GET', taskURL)).body as Task[]).find((one) => !before.has(one.id));
      assert.ok(created, 'approved member task should be created');
      return created;
    };

    // Case 1: Creator removed from topic roster -> permanent failure cannot deliver to creator, falls back to owner inbox.
    const removedMemberTask = await createByMember({
      when: { kind: 'every', minutes: 1, from: now },
      topicId: topic1.id,
      op: 'fallback_fixture.fail',
      args: {},
      about: '离组巡检',
    }, topic1.id);
    t.topics.update(topic1.id, { members: [bob.id] });

    // Case 2: Topic soft-deleted -> permanent failure cannot deliver to topic, falls back to owner inbox.
    const deletedTopicTask = await createByMember({
      when: { kind: 'every', minutes: 1, from: now },
      topicId: topic2.id,
      op: 'fallback_fixture.fail',
      args: {},
      about: '删题巡检',
    }, topic2.id);
    t.topics.remove(topic2.id);

    // Case 3: Plugin-registered task -> still routes to owner inbox, not topic messages.
    const disposePluginTask = schedule.register({
      key: 'fallback_fixture:job',
      when: { kind: 'every', minutes: 1, from: now },
      op: 'fallback_fixture.fail',
      args: {},
      about: '插件定时巡检',
    }, 'plugin:fallback_fixture');
    const pluginTask = ((await api(t, 'GET', taskURL)).body as Task[]).find((one) => one.key === 'fallback_fixture:job')!;

    mock.timers.tick(60_000);
    await drain();
    disposePluginTask();

    assert.equal(t.messages.page(topic1.id).filter((m) => m.from.id === 'schedule:reminder').length, 0);
    const n1 = notices.list().find((n) => n.key === 'schedule:' + removedMemberTask.id);
    assert.ok(n1, 'should fall back to owner inbox when creator left topic');
    assert.match(n1.text, /已停用.*离组巡检/);

    const n2 = notices.list().find((n) => n.key === 'schedule:' + deletedTopicTask.id);
    assert.ok(n2, 'should fall back to owner inbox when topic is deleted');
    assert.match(n2.text, /已停用.*删题巡检/);

    const n3 = notices.list().find((n) => n.key === 'schedule:' + pluginTask.id);
    assert.ok(n3, 'plugin-registered tasks should continue notifying owner inbox');
    assert.match(n3.text, /配置失效.*已停用.*插件定时巡检/);
  } finally {
    mock.timers.reset();
    await t.close();
  }
});

test('consecutive auto-run failures persist across schedule hot-reload and host restart, skip manual/interrupted runs, and reset across restarts on re-enable or recovery', async ({ mock }) => {
  let mode: 'fail' | 'ok' = 'fail';
  const makeFixture = (startAt: number): Plugin => ({
    name: 'persist_fail_fixture',
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.effect(entry.group('persist_fail', '持久化连续失败测试'));
      ctx.effect(entry.op({
        name: 'persist_fail.reclaim',
        about: '模拟插件周期任务',
        input: object({}),
        http: ['POST', '/api/persist_fail/reclaim'],
        agent: true,
        run() {
          if (mode === 'fail') throw new RangeError('Maximum call stack size exceeded');
          return { ok: true };
        },
      }));
      ctx.when('schedule', (schedule) => schedule.register({
        key: 'plugin:persist_fail:reclaim',
        when: { kind: 'every', minutes: 1, from: startAt },
        op: 'persist_fail.reclaim',
        args: {},
        about: '自动回收已合入的隔离工作区',
      }, 'plugin:persist_fail'));
    },
  });

  const today = new Date();
  const startAt = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 5, 0).getTime();
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: startAt });
  let t: Host | undefined;
  const drain = async () => {
    for (let k = 0; k < 15; k++) await Promise.resolve();
  };
  try {
    t = await testHost(undefined, [makeFixture(startAt)]);
    const home = t.home;
    const findPluginTask = async (host: Host) =>
      ((await api(host, 'GET', taskURL)).body as Task[]).find((one) => one.key === 'plugin:persist_fail:reclaim')!;
    const pluginTask = await findPluginTask(t);
    assert.ok(pluginTask);

    // Failures 1 & 2: stays enabled, inbox notice reports 1/5 then 2/5.
    mock.timers.tick(60_000);
    await drain();
    assert.equal((await findPluginTask(t)).enabled, true);
    assert.match(t.host.runtime.get('notices').list().find((n) => n.key === 'schedule:' + pluginTask.id)!.text, /连续失败 1\/5 次：Maximum call stack size exceeded/);

    mock.timers.tick(60_000);
    await drain();
    assert.equal((await findPluginTask(t)).enabled, true);
    assert.match(t.host.runtime.get('notices').list().find((n) => n.key === 'schedule:' + pluginTask.id)!.text, /连续失败 2\/5 次：Maximum call stack size exceeded/);

    // Manual failure in between must NOT increment consecutive auto-failure count.
    assert.equal((await api(t, 'POST', `${taskURL}/${pluginTask.id}/run`)).status, 400);

    // Simulate an interrupted run (host restarted mid-flight) + full host restart.
    const interrupted: Run = {
      id: 'run_interrupted_between',
      taskId: pluginTask.id,
      op: 'persist_fail.reclaim',
      args: {},
      about: pluginTask.about,
      by: pluginTask.by,
      due: Date.now() + 1_000,
      at: Date.now() + 1_000,
    };
    await t.close(true);
    t = undefined;
    writeFileSync(runsFile(home), readFileSync(runsFile(home), 'utf8') + JSON.stringify(interrupted) + '\n');

    t = await testHost(home, [makeFixture(startAt)]);
    // Failure 3 after host restart: skips manual failure and interrupted run, reaches 3/5.
    mock.timers.tick(60_000);
    await drain();
    assert.equal((await findPluginTask(t)).enabled, true);
    const notice3 = t.host.runtime.get('notices').list().find((n) => n.key === 'schedule:' + pluginTask.id)!;
    assert.match(notice3.text, /连续失败 3\/5 次：Maximum call stack size exceeded/);
    assert.doesNotMatch(notice3.text, /已停用/);

    // Hot-reload schedule plugin (as in host.plugin_reload): failure 4 reaches 4/5.
    await t.host.runtime.disable('schedule');
    await t.host.runtime.enable('schedule');
    mock.timers.tick(60_000);
    await drain();
    assert.equal((await findPluginTask(t)).enabled, true);
    const notice4 = t.host.runtime.get('notices').list().find((n) => n.key === 'schedule:' + pluginTask.id)!;
    assert.match(notice4.text, /连续失败 4\/5 次：Maximum call stack size exceeded/);
    assert.doesNotMatch(notice4.text, /已停用/);

    // Full host restart before 5th failure: 5th failure reaches 5 and auto-disables!
    await t.close(true);
    t = undefined;
    t = await testHost(home, [makeFixture(startAt)]);
    mock.timers.tick(60_000);
    await drain();
    assert.equal((await findPluginTask(t)).enabled, false, '5th consecutive auto-failure across restarts must auto-disable');
    const notice5 = t.host.runtime.get('notices').list().find((n) => n.key === 'schedule:' + pluginTask.id)!;
    assert.match(notice5.text, /连续失败 5 次：Maximum call stack size exceeded.*已停用/);

    // Re-enable persists the reset boundary (`updatedAt`), surviving an immediate host restart.
    assert.equal((await api(t, 'PATCH', `${taskURL}/${pluginTask.id}`, { enabled: true })).status, 200);
    assert.equal(t.host.runtime.get('notices').list().some((n) => n.key === 'schedule:' + pluginTask.id), false);
    await t.close(true);
    t = undefined;
    t = await testHost(home, [makeFixture(startAt)]);

    // Next auto-failure after re-enable + restart starts fresh at 1/5 and stays enabled.
    mock.timers.tick(60_000);
    await drain();
    assert.equal((await findPluginTask(t)).enabled, true, 'first failure after re-enable + restart must not re-disable');
    const noticeReset = t.host.runtime.get('notices').list().find((n) => n.key === 'schedule:' + pluginTask.id)!;
    assert.match(noticeReset.text, /连续失败 1\/5 次：Maximum call stack size exceeded/);
    assert.doesNotMatch(noticeReset.text, /已停用/);

    // Failure 2 -> manual recovery succeeds -> hot-reload -> next auto-failure starts fresh at 1/5.
    mock.timers.tick(60_000);
    await drain();
    assert.match(t.host.runtime.get('notices').list().find((n) => n.key === 'schedule:' + pluginTask.id)!.text, /连续失败 2\/5 次/);

    mode = 'ok';
    assert.equal((await api(t, 'POST', `${taskURL}/${pluginTask.id}/run`)).status, 200);
    assert.equal(t.host.runtime.get('notices').list().some((n) => n.key === 'schedule:' + pluginTask.id), false);

    mode = 'fail';
    await t.host.runtime.disable('schedule');
    await t.host.runtime.enable('schedule');
    mock.timers.tick(60_000);
    await drain();
    assert.equal((await findPluginTask(t)).enabled, true);
    assert.match(t.host.runtime.get('notices').list().find((n) => n.key === 'schedule:' + pluginTask.id)!.text, /连续失败 1\/5 次/);

    // Agent-created topic task stays quiet for 1..4 across schedule hot-reload and notifies creator on 5th failure.
    t.a2a.hold(true);
    const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
    const topic = t.topics.create({ title: '跨重载成员任务测试' });
    const entry = t.host.runtime.get('entry');
    const cards = t.host.runtime.get('cards');
    const beforeIds = new Set(((await api(t, 'GET', taskURL)).body as Task[]).map((one) => one.id));
    await entry.say('schedule.create', {
      when: { kind: 'every', minutes: 1, from: Date.now() },
      topicId: topic.id,
      op: 'persist_fail.reclaim',
      args: {},
      about: '成员跨重载巡检',
    }, { member: ann, topicId: topic.id, why: '创建跨重载巡检测试任务' });
    const cardMsg = cards.pending({ topicId: topic.id }).at(-1)!;
    const card = cardMsg.parts[0] as { rev: number };
    cards.answer(cardMsg.id, 'owner', { rev: card.rev, approved: true });
    await drain();
    const agentTask = ((await api(t, 'GET', taskURL)).body as Task[]).find((one) => !beforeIds.has(one.id))!;
    assert.ok(agentTask);

    for (let i = 1; i <= 3; i++) {
      mock.timers.tick(60_000);
      await drain();
    }
    await t.host.runtime.disable('schedule');
    await t.host.runtime.enable('schedule');
    mock.timers.tick(60_000);
    await drain();
    assert.equal(((await api(t, 'GET', taskURL)).body as Task[]).find((one) => one.id === agentTask.id)!.enabled, true);
    assert.equal(t.messages.page(topic.id).filter((m) => m.from.id === 'schedule:reminder').length, 0);
    assert.equal(t.host.runtime.get('notices').list().some((n) => n.key === 'schedule:' + agentTask.id), false);

    mock.timers.tick(60_000);
    await drain();
    assert.equal(((await api(t, 'GET', taskURL)).body as Task[]).find((one) => one.id === agentTask.id)!.enabled, false);
    assert.equal(t.host.runtime.get('notices').list().some((n) => n.key === 'schedule:' + agentTask.id), false);
    const agentMsgs = t.messages.page(topic.id).filter((m) => m.from.id === 'schedule:reminder');
    assert.equal(agentMsgs.length, 1);
    assert.deepEqual(agentMsgs[0]!.to, [ann.id]);
    assert.match(agentMsgs[0]!.content, new RegExp(`成员跨重载巡检.*${agentTask.id}.*连续失败 5 次.*Maximum call stack size exceeded.*已自动停用`));
  } finally {
    mock.timers.reset();
    if (t) await t.close();
  }
});

test('the console views of the schedule are pushed per query in the shape each query returns', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const topic = h.topics.create({ title: 'Pushed schedule' });
  const pushed = new Map<string, unknown>();
  for (const name of ['schedule.tasks', 'schedule.day', 'schedule.days']) {
    h.watchPush(name, (data) => {
      const change = data as { op: string; scope: string; items?: unknown[] };
      if (change.op === 'replace') pushed.set(name + ' ' + change.scope, change.items);
    });
  }
  const dueAt = Date.now() + 60_000;
  const dueDay = ymd(new Date(dueAt));
  const queries: [string, string, string][] = [
    ['schedule.tasks', '', taskURL],
    ['schedule.tasks', 'topic=' + topic.id, taskURL + '?topic=' + topic.id],
    ['schedule.day', 'date=' + dueDay, '/api/schedule/day?date=' + dueDay],
    ['schedule.days', 'from=' + dueDay + '&to=' + dueDay, '/api/schedule/days?from=' + dueDay + '&to=' + dueDay],
  ];
  for (const [, , path] of queries) assert.equal((await api(h, 'GET', path)).status, 200);
  assert.equal(pushed.size, 0, 'what a console has read is not pushed back to it');

  await create(h, { ...message(topic.id, 'later'), about: 'Pushed' }, { kind: 'once', at: dueAt });
  await new Promise((resolve) => setTimeout(resolve, 20));
  for (const [name, scope, path] of queries) {
    const answer = (await api(h, 'GET', path)).body;
    assert.deepEqual(JSON.parse(JSON.stringify(pushed.get(name + ' ' + scope))), name === 'schedule.day' ? [answer] : answer, name + ' ' + scope + ' is pushed as ' + path + ' returns');
  }
});

test('schedule pdl avoids duplicate hlSchedule VM execution and resets day run pagination on day change', () => {
  const fragment = JSON.parse(readFileSync(new URL('../src/plugins/schedule/console/pdl.json', import.meta.url), 'utf8'));
  assert.equal(fragment.views['page.schedule'].vm, 'plugin:schedule/hlSchedule');
  assert.equal(fragment.views['ws.schedule'].vm, 'plugin:schedule/hlSchedule');
  assert.equal(fragment.views['hl.schedule'].vm, undefined);
  assert.deepEqual(fragment.views['page.schedule'].blocks[1], { type: 'view', id: 'hl.schedule', data: '@' });
  assert.deepEqual(fragment.views['ws.schedule'].blocks[0], { type: 'view', id: 'hl.schedule', data: '@' });
  const daySection = fragment.views['hl.schedule'].blocks.filter((b: { type: string }) => b.type === 'section')[1];
  const dayList = daySection.blocks.find((b: { id?: string }) => b.id === 'hl-sched-day');
  assert.deepEqual(dayList.pagination, { resetOn: '$.dayKey' });
});

test('schedule console view stabilizes calendar.today per day, lazily reads keyed rows, and skips redundant topic-switch reads', async () => {
  const source = readFileSync(new URL('../src/plugins/schedule/console/view.mjs', import.meta.url), 'utf8');
  let fakeNow = new Date(2026, 11, 24, 17, 50, 0, 100).getTime();
  class FakeDate extends Date {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(fakeNow);
      else super(...(args as [number]));
    }
    static override now() { return fakeNow; }
  }
  const install = runInNewContext('(' + source.replace(/^export default /, '') + ')', {
    document: { addEventListener() {} }, URLSearchParams, Date: FakeDate,
  });
  const date = ymd(new Date(fakeNow));
  const beforeRenderHooks: (() => void)[] = [];
  const keyedWrites: [string, string][] = [];
  let navSeq = 1, topicId = 'top_a', scopeFilter = 'all';
  let requestCount = 0, renderCount = 0, formatHmCalls = 0;
  let dayPayload = {
    date,
    events: [{ id: 'evt_1', title: '评审会', allDay: true, startDate: date, endDate: date, spanText: date, remindState: 'none' }],
    ran: Array.from({ length: 600 }, (_, i) => ({
      id: `run_${i}`, taskId: 'task_1', op: 'mcp.call', args: { index: i, nested: { ok: true } },
      topicId: 'top_a', at: fakeNow - (600 - i) * 1_000, due: fakeNow - (600 - i) * 1_000, outcome: 'completed', late: false,
    })),
    due: [],
  };
  const resourceListeners = new Map<string, Set<(items: unknown[], change: unknown, scope: string) => void>>();
  const resourceHeld = new Map<string, Map<string, unknown[]>>();
  const schedule = install({
    ...scheduleKeyedUi({ beforeRender: beforeRenderHooks, onSet: (name, key) => keyedWrites.push([name, key]) }),
    t: (key: string, ...args: unknown[]) => args.length ? `${key}:${args.join(',')}` : key,
    key: (action: string) => action,
    fail: assert.fail,
    render() { renderCount++; },
    shown: (id: string) => id === 'schedule',
    store: { get: (_key: string, value: string) => value, set() {} },
    search: { value: () => ({ q: '', conds: scopeFilter === 'all' ? [] : [{ type: 'scope', id: scopeFilter }] }), clear() {}, pick() {} },
    formatHm: () => { formatHmCalls++; return '17:50'; }, topicCatalog: () => [], away: () => '', cant: () => '', topicAddress: (id: string) => `chat-${id}`,
    topicRef: () => ({ title: '测试主题' }),
    topicTitle: () => '测试主题',
    route: () => ({ route: 'chat', tab: 'schedule', topicId, param: null, navSeq, panelWide: false }),
    signal: new AbortController().signal,
    resource(name: string, spec: { read: (scope: string) => Promise<unknown[]> }) {
      const held = new Map<string, unknown[]>(), listeners = new Set<(items: unknown[], change: unknown, scope: string) => void>();
      resourceHeld.set(name, held);
      resourceListeners.set(name, listeners);
      return {
        load: async (scope: string) => {
          if (held.has(scope)) return;
          const items = await spec.read(scope);
          held.set(scope, items);
          listeners.forEach((fn) => fn(items, { op: 'replace', items }, scope));
        },
        list: (scope: string) => held.get(scope) ?? [],
        on: (fn: (items: unknown[], change: unknown, scope: string) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
        hold: () => () => {},
      };
    },
    async request(_method: string, path: string) {
      requestCount++;
      if (path.startsWith('/api/schedule/tasks?')) {
        return [{ id: 'task_1', op: 'mcp.call', args: {}, topicId: 'top_a', enabled: true, next: fakeNow + 60_000, when: { kind: 'every', minutes: 5 }, rule: '每隔 5 分钟' }];
      }
      if (path.startsWith('/api/schedule/day?')) return dayPayload;
      return [{ date, tasks: 1, events: 1, span: 'single' }];
    },
  });

  schedule.update();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(requestCount, 3, 'initial mount loads tasks, days, and day once');

  // 1. calendar.today stays identical across millisecond ticks within the same calendar day, and advances after midnight.
  const first = schedule.models.hlSchedule();
  fakeNow += 5_432;
  beforeRenderHooks.forEach((fn) => fn());
  const second = schedule.models.hlSchedule();
  assert.equal(second.calendar.today, first.calendar.today);
  assert.equal(formatHmCalls, 0, 'building hlSchedule does not eagerly format or materialize any of the 600 runs');

  // Accessing a single row materializes only that row.
  assert.equal(second.items.length, 600);
  const firstRow = second.items[0]!;
  assert.equal(firstRow.id, 'run_0');
  assert.match(firstRow.argsText, /"index": 0/);
  assert.equal(formatHmCalls, 2, 'reading 1 run formats only its title and kvTime (not all 600 runs)');

  // 2. Switching topics with scope=all does not trigger redundant reads or renders.
  const readsBeforeSwitch = requestCount, rendersBeforeSwitch = renderCount;
  navSeq++;
  topicId = 'top_b';
  schedule.update();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(requestCount, readsBeforeSwitch);
  assert.equal(renderCount, rendersBeforeSwitch);

  // Switching topics with scope=topic DOES re-read for the new topic.
  scopeFilter = 'topic';
  schedule.update();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(requestCount, readsBeforeSwitch + 3);

  // 3. Pushing one new run only writes that new run key into RUN_ROW (preserving the 600 cached rows).
  scopeFilter = 'all';
  schedule.update();
  await new Promise((resolve) => setTimeout(resolve, 10));
  keyedWrites.length = 0;
  const nextPayload = {
    ...dayPayload,
    ran: [
      ...dayPayload.ran,
      { id: 'run_600', taskId: 'task_1', op: 'mcp.call', args: { index: 600 }, topicId: 'top_a', at: fakeNow, due: fakeNow, outcome: 'completed', late: false },
    ],
  };
  const dayScope = `date=${date}`;
  resourceHeld.get('schedule.day')!.set(dayScope, [nextPayload]);
  resourceListeners.get('schedule.day')!.forEach((fn) => fn([nextPayload], { op: 'replace', items: [nextPayload] }, dayScope));
  assert.deepEqual(
    keyedWrites.filter(([store]) => store === 'schedRun'),
    [['schedRun', 'run_600']],
    'unchanged historical runs are not re-dirtied when one new run arrives',
  );

  // 4. Crossing midnight updates calendar.today and SCHED_DAY.today via beforeRender.
  keyedWrites.length = 0;
  fakeNow = new Date(2026, 11, 25, 0, 1, 0, 0).getTime();
  beforeRenderHooks.forEach((fn) => fn());
  const nextDayVm = schedule.models.hlSchedule();
  assert.notEqual(nextDayVm.calendar.today, first.calendar.today);
  assert.deepEqual(
    keyedWrites.filter(([store]) => store === 'schedDay'),
    [['schedDay', 'today']],
  );
});

test('schedule.days counts distinct enabled tasks per day accurately for high-frequency every/daily/weekly/once rules', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const topic = h.topics.create({ title: '日历计数校验' });
  const now = Date.now();
  const baseDay = new Date(now);
  baseDay.setHours(0, 0, 0, 0);
  const tomorrow = new Date(baseDay.getFullYear(), baseDay.getMonth(), baseDay.getDate() + 1, 12, 0, 0);
  const dayAfter = new Date(baseDay.getFullYear(), baseDay.getMonth(), baseDay.getDate() + 2, 12, 0, 0);
  const yesterday = new Date(baseDay.getFullYear(), baseDay.getMonth(), baseDay.getDate() - 1, 12, 0, 0);

  // Create 4 enabled tasks (every 5 min, daily, weekly on tomorrow's weekday only, once on dayAfter) + 1 disabled task.
  await create(h, { ...message(topic.id, 'every5'), about: 'every5' }, { kind: 'every', minutes: 5, from: now });
  await create(h, { ...message(topic.id, 'daily'), about: 'daily' }, { kind: 'daily', time: '09:00' });
  await create(h, { ...message(topic.id, 'weekly'), about: 'weekly' }, { kind: 'daily', time: '10:00', days: [tomorrow.getDay()] });
  await create(h, { ...message(topic.id, 'once'), about: 'once' }, { kind: 'once', at: dayAfter.getTime() });
  const disabled = await create(h, { ...message(topic.id, 'off'), about: 'off' }, { kind: 'daily', time: '11:00' });
  assert.equal((await api(h, 'PATCH', `${taskURL}/${disabled.id}`, { enabled: false })).status, 200);

  const res = await api(h, 'GET', `/api/schedule/days?from=${ymd(yesterday)}&to=${ymd(dayAfter)}&topic=${topic.id}`);
  assert.equal(res.status, 200);
  const byDate = Object.fromEntries((res.body as { date: string; tasks: number }[]).map((d) => [d.date, d.tasks]));
  assert.equal(byDate[ymd(yesterday)], 0, 'past days have 0 remaining tasks');
  assert.equal(byDate[ymd(tomorrow)], 3, 'tomorrow has every5 + daily + weekly');
  assert.equal(byDate[ymd(dayAfter)], 3, 'dayAfter has every5 + daily + once (not weekly)');
});
