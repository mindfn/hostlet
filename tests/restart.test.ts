import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Member } from '../src/core/types.ts';
import type { Task } from '../src/plugins/schedule/index.ts';
import type { Events } from '../src/runtime/runtime.ts';
import { Phase } from '../src/sdk/hooks.ts';
import { mention, pauseTurnInput, runSessionMcp, testHost, until, writePluginSettings } from './helpers.ts';

type T = Awaited<ReturnType<typeof testHost>>;

/** Exercise the queue on a host without a comparable source checkout. */
function setup(t: T) {
  delete t.host.home.codeCommit;
  let asked = 0;
  t.host.runtime._listen('host.restart', () => void asked++);
  const call = async (method: string, body?: unknown, suffix = '') => {
    const res = await fetch(`${t.host.url}/api/host/restart${suffix}`, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const choose = (choice: string) => call('POST', { choice }, '/choose');
  return { call, choose, asked: () => asked, pending: join(t.home, 'data', 'ops', 'pending.json') };
}

async function memberOp(t: T, topicId: string, member: Member, name: string, args: Record<string, unknown>) {
  const servers = await runSessionMcp(t.host.runtime, { topicId, member });
  const { url, headers } = servers.find((s) => s.name === 'hostlet')!;
  const res = await fetch(url!, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'host_invoke', arguments: { name, args } } }),
  });
  return ((await res.json()) as { result: { isError?: boolean; content: { text: string }[] } }).result;
}

/** Ask as a member does, in a topic, through the host operation tool. */
async function tool(t: T, topicId: string, member: Member, note: string, more: Record<string, unknown> = {}): Promise<string> {
  const result = await memberOp(t, topicId, member, 'host.restart', { note, ...more });
  assert.equal(result.isError === true, 'force' in more, result.content[0]?.text);
  return result.content[0]!.text;
}

test('restart: a host nobody would bring back is not stopped', async () => {
  delete process.env.HOSTLET_SUPERVISED;
  const t = await testHost();
  const { call, asked } = setup(t);
  const answer = await call('POST', { check: false });
  assert.equal(answer.status, 400);
  assert.match(answer.body.error, /bin\/hostlet\.js/);
  assert.equal(asked(), 0);
  await t.close();
});

test('restart: queue and hot-reload receipts show running and disk core commits', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  const boot = t.host.home.codeCommit;
  const { call } = setup(t);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'receipts' });
  assert.equal((await call('POST', { check: false, note: 'core changed' })).status, 200);
  const queued = await tool(t, topic.id, ann, 'check the queue');
  assert.match(queued, /核心提交：运行中 [^；]+；磁盘 [^；]+；重启已排队（未生效）。/);
  t.host.home.codeCommit = boot;
  const reloaded = await memberOp(t, topic.id, ann, 'host.plugin_reload', { name: 'adapter-echo' });
  assert.equal(reloaded.isError === true, false, reloaded.content[0]?.text);
  assert.match(reloaded.content[0]!.text, /核心提交：运行中 [^；]+；磁盘 [^；]+。$/);
  assert.equal((await call('DELETE')).status, 200);
  await t.close();
});

test('restart: choosing idle leaves work running; requests join the same queue and wake in their topics afterward', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  const { call, choose, asked, pending } = setup(t);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const one = t.topics.create({ title: 'one' });
  const two = t.topics.create({ title: 'two' });
  t.say(one.id, `${mention('ann')} first\n!slow 300`);
  await until(() => t.a2a.live(one.id).length === 1, 'ann at work');
  const answer = await call('POST', { check: false, note: 'core changed' });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.now, false);
  assert.match(answer.body.waitingFor[0], /Ann 在「one」里的回合/);
  const changed: Events['restart.changed'][] = [];
  t.host.runtime._listen('restart.changed', (status) => void changed.push(status as Events['restart.changed']));
  assert.equal((await choose('idle')).status, 200);
  assert.match(await tool(t, two.id, bob, 'bob looks at the page'), /已并入，等机主选择什么时候重启/);
  assert.match(await tool(t, one.id, ann, 'ann runs the tests'), /重启后会在这里叫你/);
  const { waiting } = (await call('GET')).body;
  assert.deepEqual(waiting.askers.map((a: any) => a.memberId ?? null), [null, bob.id, ann.id]);
  assert.ok(waiting.askers.every((a: any) => !('by' in a)), 'askers carry ids, not worded pairs');
  await until(() => changed.some((status) => status.waiting?.askers.length === 3), 'the joined askers are announced');
  changed.at(-1)!.waiting!.askers[0]!.note = 'changed by a listener';
  assert.notEqual((await call('GET')).body.waiting.askers[0].note, 'changed by a listener', 'listeners get a copy of the askers');
  assert.equal(waiting.phase, 'idle');
  assert.equal(waiting.holding, false);
  t.say(two.id, `${mention('bob')} hello`);
  await until(() => t.a2a.live(two.id).length === 1, 'bob is started as usual while the request waits');
  assert.equal(asked(), 0);
  await until(() => asked() === 1, 'the host is told to go once nothing runs', 8000);
  assert.ok(t.history(one.id).some((line) => line.startsWith('ann: ')), 'ann finished what it was saying');
  assert.ok(t.history(two.id).some((line) => line.startsWith('bob: ')), 'and so did bob');
  assert.equal((await call('GET')).body.waiting, null);
  assert.ok(!t.host.runtime.get('notices').list().some((notice) => notice.key === 'restart.waiting'));
  const saved = readFileSync(pending, 'utf8');
  await t.close(true);

  execFileSync(process.execPath, ['--conditions=source', fileURLToPath(new URL('../src/main.ts', import.meta.url)), '--home', t.home, '--check'], { timeout: 10_000 });
  assert.equal(readFileSync(pending, 'utf8'), saved, 'checking the same data leaves the restart record intact');
  const early = await testHost(t.home);
  assert.equal(readFileSync(pending, 'utf8'), saved, 'a real start leaves the record until it sends the receipts');
  assert.equal(early.host.runtime.get('notices').list().some((notice) => /宿主重启好了/.test(notice.text)), false);
  assert.ok(!early.history(one.id).some((line) => /^ops: 宿主重启好了/.test(line)));
  await early.close(true);
  assert.equal(readFileSync(pending, 'utf8'), saved, 'stopping before delivery is recoverable');

  const back = await testHost(t.home);
  await until(() => back.history(one.id).some((line) => /^ops: 宿主重启好了。重启等待耗时：[^，]+，实际重启耗时：[^。]+。[\s\S]*ann runs the tests/.test(line)), 'ann is told in its topic, with its note', 6000);
  await until(() => back.history(two.id).some((line) => /^ops: 宿主重启好了。重启等待耗时：[^，]+，实际重启耗时：[^。]+。[\s\S]*bob looks at the page/.test(line)), 'bob in its topic, with its note', 6000);
  assert.ok(!back.history(one.id).some((line) => /bob looks/.test(line)));
  await until(() => back.history(one.id).filter((line) => line.startsWith('ann: ')).length === 2, 'ann is woken by it', 12_000);
  await until(() => back.history(two.id).filter((line) => line.startsWith('bob: ')).length === 2, 'bob is woken by it', 12_000);
  await until(() => back.host.runtime.get('notices').list().some((n) => /宿主重启好了。重启等待耗时：[^，]+，实际重启耗时：[^。]+。/.test(n.text) && /core changed/.test(n.text)), 'the person is told how it went', 6000);
  assert.match(back.host.runtime.get('notices').list().find((n) => n.text.includes('core changed'))!.text, /核心提交：运行中 [^；]+；磁盘 [^；]+；重启未排队(?:；磁盘核心改动尚未生效)?。/);
  assert.equal(back.history(one.id).filter((line) => /^ops: 宿主重启好了/.test(line)).length, 1);
  assert.ok(!existsSync(pending));
  await back.close();
});

test('restart: receipts split wait time from actual restart time in both languages', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const before = await testHost();
  const { call, choose, pending } = setup(before);
  assert.equal((await call('POST', { check: false, note: 'timing check' })).status, 200);
  assert.equal((await choose('idle')).status, 200);
  const record = JSON.parse(readFileSync(pending, 'utf8')) as { askers: Array<{ askedAt: number }>; stoppedAt: number };
  assert.equal(typeof record.stoppedAt, 'number');
  await before.close(true);
  const stoppedAt = Date.now() - 1500;
  record.stoppedAt = stoppedAt;
  record.askers[0]!.askedAt = stoppedAt - 125_000;
  writeFileSync(pending, JSON.stringify(record));

  const startingAt = Date.now();
  const back = await testHost(before.home);
  const startup = (Date.now() - startingAt) / 1000;
  const notices = () => back.host.runtime.get('notices').list();
  await until(() => notices().some((n) => n.text.includes('timing check')), 'receipt arrives', 6000);
  const receipt = notices().find((n) => n.text.includes('timing check'))!;
  const zhMatch = receipt.text.match(/^宿主重启好了。重启等待耗时：2 分 5 秒，实际重启耗时：(\d+(?:\.\d+)?) 秒。/);
  assert.ok(zhMatch, receipt.text);
  const actualSec = Number(zhMatch[1]);
  // The 1.5 s before the stop plus however long this host took to start, without the receipt's own delay.
  assert.ok(actualSec >= 1.5 && actualSec < 1.5 + startup + 0.5, `expected actual restart time excluding 2s receipt delay, got ${actualSec}s (startup ${startup}s)`);
  const i18n = back.host.runtime.get('i18n');
  assert.match(i18n.render(receipt.i18n, '', 'en'), new RegExp(`^Host restart completed\\. Wait time: 2m 5s, actual restart: ${zhMatch[1]}s\\.`));
  await back.close();
});

test('restart: a missing receipt file does not block the next restart', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const before = await testHost();
  const firstRequest = setup(before);
  const first = await firstRequest.call('POST', { check: false, note: 'first restart' });
  assert.equal(first.status, 200);
  assert.equal((await firstRequest.choose('idle')).status, 200);
  await before.close(true);

  const back = await testHost(before.home);
  const { call, asked, pending } = setup(back);
  unlinkSync(pending);
  const second = await call('POST', { check: false, force: true, note: 'second restart' });
  assert.equal(second.status, 200);
  await until(() => asked() === 1, 'the forced restart goes');
  assert.equal(JSON.parse(readFileSync(pending, 'utf8')).askers[0].note, 'second restart');
  const notices = back.host.runtime.get('notices').list();
  assert.equal(notices.filter((notice) => notice.text.startsWith('宿主重启好了') && notice.text.includes('first restart')).length, 1);
  await back.close();
});

test('restart: choosing now pauses delivery, asks the running turn to end and wakes it after restart', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  const { call, choose, asked, pending } = setup(t);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const one = t.topics.create({ title: 'one' });
  const two = t.topics.create({ title: 'two' });
  t.say(one.id, `${mention('ann')} first\n!slow 500`);
  await until(() => t.a2a.live(one.id)[0]?.dispatchedAt !== undefined, 'ann to receive the opening input');
  assert.equal((await call('POST', { check: false })).body.now, false);
  assert.equal((await choose('now')).status, 200);
  const closeNotice = () => t.messages.page(one.id).find(({ content }) => content.startsWith('宿主要重启（人发起的'));
  await until(() => !!closeNotice(), 'ann is asked to end its turn');
  const { waiting } = (await call('GET')).body;
  assert.equal(waiting.holding, true);
  assert.deepEqual(waiting.asked, [{ topicId: one.id, memberId: ann.id }]);
  assert.ok(t.host.runtime.get('notices').list().some((n) => /暂停开新回合/.test(n.text)), 'a person is told why nobody answers');
  t.say(two.id, `${mention('bob')} hello`);
  await until(() => asked() === 1, 'the host is told to go once the turn has ended', 8000);
  const turn = t.a2a.turns(one.id)[0]!;
  assert.ok(turn.trace?.read.includes(closeNotice()!.id), 'ann read it within its turn');
  assert.match(t.turnInput(turn), /— 追加 —[\s\S]*宿主要重启/);
  assert.ok(!t.history(two.id).some((line) => line.startsWith('bob')), 'bob was not started');
  assert.deepEqual(JSON.parse(readFileSync(pending, 'utf8')).stopped.length, 1);
  await t.close(true);

  const back = await testHost(t.home);
  await until(() => back.history(one.id).some((line) => /^ops: 宿主重启好了[\s\S]*你上一轮是为这次重启停下的/.test(line)), 'ann is told to go on', 6000);
  await until(() => back.history(one.id).filter((line) => line.startsWith('ann: ')).length === 2, 'and is woken by it', 12_000);
  await until(() => back.history(two.id).some((line) => line.startsWith('bob: ')), 'bob reads what was said meanwhile', 12_000);
  await back.close();
});

test('restart: exact Codex turns get their own steer during a hold even in different floors', async (ctx) => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  ctx.after(() => t.close());
  const { call, choose } = setup(t);
  const script = fileURLToPath(new URL('./fake-turn-model.ts', import.meta.url));
  const command = `"${process.execPath}" "${script}" codex hold-for-steer`;
  const agent = (name: string) => t.members.save({ name, adapter: 'codex', options: { command } });
  const ann = agent('Ann'), bob = agent('Bob');
  const topic = t.topics.create({ title: 'Two active threads' });
  const owner = { kind: 'member', id: 'owner' } as const;
  t.a2a.send({ topicId: topic.id, from: { kind: 'system', id: 'fixture' }, content: 'Continue after the previous restart.', targets: [ann.id], threadable: false });
  const floor = t.a2a.send({ topicId: topic.id, from: owner, content: 'A different floor', targets: [], threadable: true }).message;
  const visibility = [owner.id, bob.id];
  t.a2a.send({ topicId: topic.id, from: owner, content: 'A private turn in this floor', replyTo: floor.id, targets: [bob.id], visibility });
  await until(() => t.a2a.live(topic.id).filter(({ parts }) => parts.some(({ type }) => type === 'tool')).length === 2, 'both Codex clients to start their native turn');
  const running = new Map(t.a2a.live(topic.id).map(({ memberId, turnId }) => [memberId, turnId]));
  assert.equal((await call('POST', { check: false })).body.now, false);
  assert.equal((await choose('now')).status, 200);

  const instructions = () => t.messages.forMember(owner.id).page(topic.id).filter(({ content }) => content.startsWith('宿主要重启'));
  const records = () => t.a2a.turns(topic.id);
  const delivered = ({ trace }: ReturnType<typeof records>[number]) => trace?.delivered ?? [];
  await until(() => {
    const notices = instructions();
    return notices.length === 2 && notices.every(({ id, to }) => records().some((attempt) => attempt.memberId === to[0] && delivered(attempt).includes(id)));
  }, 'both steers to be acknowledged in their own attempt', 8000);
  const notices = instructions();
  for (const { id, to, content } of notices) {
    assert.equal(to.length, 1);
    const attempt = records().find(({ id }) => id === running.get(to[0]!))!;
    assert.ok(delivered(attempt).includes(id));
    assert.deepEqual(attempt.trace?.read, []);
    assert.match(t.turnInput(attempt), /— 追加 —/);
    assert.ok(t.turnInput(attempt).includes(content.split('\n')[0]!));
    assert.ok(notices.filter((notice) => notice.id !== id).every(({ id }) => !delivered(attempt).includes(id)));
  }
  assert.equal(notices.find(({ to }) => to[0] === ann.id)?.thread, null);
  const floorNotice = notices.find(({ to }) => to[0] === bob.id)!;
  assert.equal(floorNotice.thread, null);
  assert.ok(floorNotice.parts.some((part) => part.type === 'reference' && part.dir === 'in' && part.address === `chat-${topic.id}/${floor.id}`));
  assert.deepEqual(floorNotice.visibility, visibility);

  const held = await call('GET');
  assert.equal(held.body.waiting.holding, true);
  const ordinary = t.a2a.send({ topicId: topic.id, from: owner, targets: [bob.id], replyTo: floor.id, content: 'Ordinary follow-up while held', visibility }).message;
  assert.ok(t.a2a.unread(topic.id).some(({ messageId }) => messageId === ordinary.id));
  assert.ok(records().every((attempt) => !t.turnInput(attempt).includes(ordinary.content)));
  assert.equal(t.a2a.live(topic.id).length, 2);
});

test('restart: a stalled hold saves new messages, exposes the exact blockers and restarts once they are stopped', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  const { call, choose, asked } = setup(t);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const pollux = t.members.save({ name: 'Pollux', handle: 'pollux', adapter: 'plain' });
  const one = t.topics.create({ title: 'one' });
  const two = t.topics.create({ title: 'two' });
  const three = t.topics.create({ title: '控制台与呈现' });
  t.say(one.id, `${mention('ann')} first\n!slow 10000`);
  t.say(three.id, `${mention('pollux')} first\n!slow 10000\n!say NO_REPLY`);
  await until(() => t.instances.canAppend(one.id, ann.id) && t.a2a.live(three.id).length === 1, 'ann and pollux at work');
  const longTurn = t.a2a.live(three.id)[0]!;
  longTurn.startedAt -= 51 * 60_000;
  assert.equal((await call('POST', { check: false })).body.now, false);
  const queued = (await call('GET')).body.waiting;
  assert.equal(queued.phase, 'pending');
  assert.ok(queued.next > Date.now());
  const queuedLong = queued.on.find((item: any) => item.turnId === longTurn.turnId);
  assert.deepEqual([queuedLong.memberId, queuedLong.startedAt, queuedLong.noAppend, queuedLong.long], [pollux.id, longTurn.startedAt, true, undefined]);
  assert.equal(queued.detail.text, undefined, 'the list is not worded on the host');

  writePluginSettings(t.home, 'ops', { waitMinutes: 0.005 });
  assert.equal((await choose('now')).status, 200);
  await until(() => t.history(one.id).some((line) => /^ops: 宿主要重启/.test(line)), 'ann is asked to end its turn');
  assert.ok(!t.history(three.id).some((line) => line.startsWith('plugin')), 'the client that cannot append is not asked');
  const notices = t.host.runtime.get('notices');
  await until(() => notices.list().some((n) => n.text.includes('仍暂停开新回合')), 'the hold has timed out');
  const { waiting } = (await call('GET')).body;
  assert.equal(waiting.holding, true);
  assert.equal(waiting.phase, 'stalled');
  assert.equal(waiting.next, null);
  const stalledLong = waiting.on.find((item: any) => item.turnId === longTurn.turnId);
  assert.deepEqual([stalledLong.noAppend, stalledLong.long], [true, undefined], 'long is a holding mark; stalled says overdue instead');
  const { message: queuedMessage } = t.say(two.id, `${mention('bob')} hello`);
  assert.equal(t.a2a.live(two.id).length, 0);
  assert.ok(t.a2a.unread(two.id).some((item) => item.memberId === bob.id && item.messageId === queuedMessage.id));

  const stop = waiting.detail.actions.find((action: any) => action.body?.turnId === longTurn.turnId);
  assert.deepEqual(stop.body, { memberId: pollux.id, turnId: longTurn.turnId, force: true });
  assert.ok(stop.confirm);
  const stopRequest = (turnId: string) => fetch(t.host.url + stop.path, {
    method: stop.method, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...stop.body, turnId }),
  });
  assert.equal((await stopRequest('turn_already_ended')).status, 409);
  assert.equal(t.a2a.live(three.id)[0]?.turnId, longTurn.turnId);
  assert.ok((await stopRequest(longTurn.turnId)).ok);
  assert.equal(asked(), 0, 'the other live turn still holds the host');
  assert.equal(t.a2a.live(two.id).length, 0, 'stopping just one blocker leaves the delivery gate closed');

  await t.a2a.stop(one.id, ann.id, { force: true });
  await until(() => asked() === 1, 'the host goes once nothing runs', 15_000);
  await t.close(true);
  const back = await testHost(t.home);
  await until(() => back.a2a.unread(two.id).every((u) => u.memberId === 'owner') && back.history(two.id).some((line) => line.startsWith('bob: ')), 'the message is delivered after restarting');
  await back.close();
});

test('restart: a person can say not to wait, also for a request that is waiting; a turn that was cut off is woken to go on', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  const { call, asked } = setup(t);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const original = t.say(topic.id, `${mention('ann')} first\n!tool\n!say ${'first-part '.repeat(30)}\n!slow 200`).message;
  await until(() => t.a2a.live(topic.id)[0]?.parts.some((part) => part.type === 'text'), 'ann has already streamed a reply');
  const live = t.a2a.live(topic.id)[0]!;
  assert.equal((await call('POST', { check: false })).body.now, false);
  assert.equal(asked(), 0);
  assert.equal((await call('POST', { check: false, force: true })).status, 200);
  await until(() => asked() === 1, 'the forced restart goes without waiting for ann');
  await t.close(true);

  const back = await testHost(t.home);
  assert.equal(back.a2a.turns(topic.id).find((turn) => turn.id === live.turnId)?.status, 'failed', 'the cut turn is closed as failed and left for the restart plugin to claim');
  // The restart plugin may already be resuming it in place by now, which clears the reply's terminal state.
  assert.match(back.messages.get(live.messageId)!.content, /^first-/);
  await until(() => back.history(topic.id).some((line) => /^ops: 宿主重启好了[\s\S]*被打断了/.test(line)), 'ann is told its turn was cut off', 6000);
  await until(() => back.a2a.turns(topic.id).some((turn) => turn.memberId === ann.id && turn.status === 'completed'), 'and is woken by it', 12_000);
  const attempts = back.a2a.turns(topic.id);
  assert.deepEqual(attempts.map((turn) => [turn.status, turn.replyId]), [['completed', live.messageId], ['failed', live.messageId]]);
  assert.match(back.turnInput(attempts[0]), /请接着刚才中断的地方继续完成[\s\S]*宿主重启好了/);
  const history = back.messages.page(topic.id);
  assert.deepEqual(history.filter((m) => m.from.id === ann.id).map((m) => m.id), [live.messageId]);
  assert.deepEqual(back.messages.get(live.messageId)?.read, [original.id]);
  assert.equal(back.messages.get(live.messageId)?.terminal, undefined);
  assert.ok(!history.some((message) => message.retryOf || message.content.includes('宿主意外中断')));
  await back.close();
});

test('restart: a person can take the request back; everyone who asked is told', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  const { call, asked } = setup(t);
  t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const one = t.topics.create({ title: 'one' });
  const two = t.topics.create({ title: 'two' });
  t.say(one.id, `${mention('ann')} first\n!slow 300`);
  await until(() => t.a2a.live(one.id).length === 1, 'ann at work');
  await call('POST', { check: false });
  await tool(t, two.id, bob, '');
  assert.equal((await call('DELETE')).status, 200);
  assert.equal((await call('GET')).body.waiting, null);
  assert.equal((await call('DELETE')).status, 409);
  await until(() => t.history(two.id).some((line) => /^ops: 重启被取消了/.test(line)) && t.history(two.id).some((line) => line.startsWith('bob: ')), 'bob is told');
  assert.ok(t.host.runtime.get('notices').list().some((n) => /重启被取消了/.test(n.text)));
  await until(() => t.a2a.live(one.id).length === 0, 'ann ends');
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(asked(), 0);
  await t.close();
});

test('restart: asking, holding, timing out and canceling each publish the new status', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const changes: Events['restart.changed'][] = [];
  const t = await testHost(undefined, [{
    name: 'busy-during-restart',
    start(ctx) {
      ctx.when('restart', (restart) => restart.registerBusy(() => 'a long background job'));
      ctx.on('restart.changed', (change) => changes.push(change));
    },
  }]);
  const { call, choose } = setup(t);

  assert.equal((await call('POST', { check: false })).body.now, false);
  assert.deepEqual(changes, [(await call('GET')).body]);
  assert.equal(changes[0]!.waiting?.phase, 'pending');
  assert.equal(changes[0]!.waiting?.holding, false);

  assert.equal((await choose('now')).status, 200);
  writePluginSettings(t.home, 'ops', { waitMinutes: 0.005 });
  await until(() => changes.length >= 3, 'holding and timing out are announced');
  assert.equal(changes[1]!.waiting?.holding, true);
  assert.deepEqual(changes[2], (await call('GET')).body);
  assert.equal(changes[2]!.waiting?.next, null);

  assert.equal((await call('DELETE')).status, 200);
  assert.deepEqual(changes.map((change) => change.waiting?.phase), ['pending', 'holding', 'stalled', undefined]);
  assert.equal(changes[3]!.waiting, null);
  await t.close();
});

test('restart: each running background job and scheduled operation counts and links to its topic', async (test) => {
  process.env.HOSTLET_SUPERVISED = '1';
  const work = Promise.withResolvers<void>();
  test.after(() => work.resolve());
  let invoked = 0;
  const t = await testHost(undefined, [{
    name: 'restart-busy-fixture',
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.effect(entry.group('busy_fixture', 'restart fixture'));
      ctx.effect(entry.op({
        name: 'busy_fixture.run', about: 'Run a long operation', http: ['POST', '/api/plugins/busy_fixture/run'],
        input: { type: 'object', properties: { fromThread: { type: 'string' } }, additionalProperties: false },
        run() { invoked++; return work.promise; },
      }));
      ctx.when('restart', (restart) => restart.registerBusy(() => 'A single plugin item'));
    },
  }]);
  const { call, choose } = setup(t);
  const { runtime } = t.host;
  const first = t.topics.create({ title: 'Build [API]\n release' });
  const second = t.topics.create({ title: 'Check [reports]\n every day' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const background = runtime.get('background');
  const firstMsg = t.messages.publish({ topicId: first.id, from: { kind: 'member', id: ann.id }, content: 'kick off build', visibility: 'all', threadable: true });
  const secondThread = t.messages.publish({ topicId: second.id, from: { kind: 'member', id: bob.id }, content: 'daily report thread', visibility: 'all', threadable: true });
  const waitCommand = 'node -e "setTimeout(() => {}, 30000)"';
  const previewCommand = waitCommand + "\necho '`preview`' " + 'x'.repeat(80);
  const firstJob = background.start({ topicId: first.id, memberId: ann.id, command: previewCommand, startedMessageId: firstMsg.id });
  const secondJob = background.start({ topicId: second.id, memberId: bob.id, command: waitCommand, thread: secondThread.id });

  const entry = runtime.get('entry');
  const when = { kind: 'once', at: Date.now() + 3_600_000 };
  const task = (args = {}) => entry.invoke('schedule.create', { op: 'busy_fixture.run', when, ...args }) as Promise<Task>;
  const scoped = await task({ topicId: second.id, about: 'Check\n daily reports', args: { fromThread: secondThread.id } });
  const global = await task();
  const pending = Promise.all([scoped, global].map(({ id }) => entry.invoke('schedule.run', { id })));
  await until(() => invoked === 2, 'both scheduled operations start');

  const prefix = `${waitCommand} echo '｀preview｀' `;
  const firstLine = `后台任务 · Ann · [Build ［API］ release](#chat-${first.id}/${firstMsg.id}?job=${firstJob}) · \`${prefix}${'x'.repeat(60 - prefix.length)}…\``;
  const secondLine = `后台任务 · Bob · [Check ［reports］ every day](#chat-${second.id}/${secondThread.id}?job=${secondJob}) · \`${waitCommand}\``;
  const remaining = [firstLine, secondLine, 'A single plugin item'];
  const expected = [...remaining, `日程 · [Check ［reports］ every day](#chat-${second.id}/${secondThread.id}) · Check daily reports`, '[日程](#schedule) · busy_fixture.run'];
  const changes: Events['restart.changed'][] = [];
  t.watchPush('restart', (change) => void changes.push((change as { op: 'replace'; items: Events['restart.changed'][] }).items[0]!));
  const requested = await call('POST', { check: false });
  assert.equal(requested.status, 200);
  assert.equal(requested.body.now, false);
  assert.deepEqual(requested.body.waitingFor.toSorted(), expected.toSorted());
  const { waiting } = (await call('GET')).body;
  const lines = (status: Events['restart.changed']) => status.waiting!.on.map((item) => 'text' in item ? item.text : '').toSorted();
  assert.deepEqual(lines((await call('GET')).body), expected.toSorted());
  const currentNotice = () => runtime.get('notices').list().find(({ key }) => key === 'restart.waiting');
  assert.match(currentNotice()!.text, /在等 5 项/);
  for (const text of expected) assert.ok(!currentNotice()!.text.includes(text), 'the inbox notice gives a count, not the list');
  assert.deepEqual(currentNotice()!.actions, waiting.detail.actions, 'the notice offers the same actions');

  // Enter holding phase and finish scheduled operations + one background job: both inbox notice and SSE refresh without any turn event.
  assert.equal((await choose('now')).status, 200);
  await until(() => !!currentNotice()?.text.includes('暂停开新回合'), 'enters holding phase');

  work.resolve();
  await pending;
  await until(() => !!currentNotice()?.text.includes('在等 3 项'), 'finished schedules drop from inbox notice automatically', 4000);
  await until(() => changes.some((c) => c.waiting?.on.length === 3), 'finished schedules push restart.changed automatically', 4000);
  assert.deepEqual(lines((await call('GET')).body), remaining.toSorted());

  assert.equal((await fetch(`${t.host.url}/api/jobs/${secondJob}/stop`, { method: 'POST' })).status, 200);
  await until(() => !!currentNotice()?.text.includes('在等 2 项'), 'finished background job drops from inbox notice automatically', 4000);
  await until(() => changes.at(-1)?.waiting?.on.length === 2, 'finished background job pushes restart.changed automatically', 4000);
  assert.ok(!lines(changes.at(-1)!).some((line) => line.includes(secondJob)), 'completed job is no longer listed');

  assert.equal((await call('DELETE')).status, 200);
  await t.close();
});

test('restart: SSE connections get their own snapshot and disabling the plugin clears the hold', async (test) => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost(undefined, [{
    name: 'busy-during-restart',
    start(ctx) { ctx.when('restart', (restart) => restart.registerBusy(() => 'a long background job')); },
  }]);
  const { call, choose } = setup(t);
  const { runtime, url } = t.host;
  const push = runtime.get('push');
  const controller = new AbortController();
  test.after(() => controller.abort());
  const connect = async () => {
    const response = await fetch(url + '/api/events', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) });
    assert.ok(response.ok);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let received = '';
    return async (): Promise<Events['restart.changed'] | null> => {
      for (;;) {
        const match = /event: (restart|test\.barrier)\ndata: (.+)\n\n/.exec(received);
        if (match) {
          received = received.slice(match.index + match[0].length);
          const data = JSON.parse(match[2]!);
          if (match[1] === 'test.barrier') return data;
          assert.equal(data.op, 'replace', 'the restart status comes as a one-row collection');
          return data.items[0];
        }
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        received += chunk.value;
      }
    };
  };
  const first = await connect();
  assert.deepEqual(await first(), { supervised: true, checking: false, waiting: null });
  assert.equal((await call('POST', { check: false })).status, 200);
  assert.equal((await first())?.waiting?.phase, 'pending');

  assert.equal((await choose('now')).status, 200);
  assert.equal((await first())?.waiting?.phase, 'holding');
  writePluginSettings(t.home, 'ops', { waitMinutes: 0.005 });
  assert.equal((await first())?.waiting?.phase, 'stalled');
  const second = await connect();
  assert.deepEqual(await second(), (await call('GET')).body);
  push.send('test.barrier', null);
  assert.equal(await first(), null, 'a new connection does not announce its snapshot to existing consoles');
  assert.equal(await second(), null);

  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  t.say(topic.id, `${mention('ann')} after holding`);
  assert.equal(t.a2a.live(topic.id).length, 0);
  assert.equal(t.a2a.unread(topic.id)[0]?.memberId, ann.id);
  await runtime.disable('ops');
  assert.equal((await first())?.waiting, null);
  assert.equal((await second())?.waiting, null);
  await until(() => t.history(topic.id).some((line) => line.startsWith('ann: ')), 'delivery resumes');
  assert.equal((await call('GET')).status, 404);

  const disabled = await connect();
  push.send('test.barrier', null);
  assert.equal(await disabled(), null, 'a console connecting while disabled has no restart status to receive');
  controller.abort();
  await t.close();
});

/** Declare an operation of the ops plugin, so that it cannot start. */
const take = (t: T, name = 'host.restart_cancel') => t.host.runtime.get('entry').op({ name, about: 'taken', http: ['GET', '/api/taken'], run: () => undefined });
/** Load the plugin again as code that does not start: the operation is taken as soon as the old code has let go of it. */
async function reloadBroken(t: T, name?: string) {
  let free: (() => unknown) | undefined;
  const stop = t.host.runtime._listen('restart.changed', () => { free ??= take(t, name); });
  await t.host.runtime.reload('ops');
  void stop();
  assert.equal(t.host.runtime.list().find((plugin) => plugin.name === 'ops')?.state, 'failed');
  return () => void free!();
}

test('restart: loading the plugin again keeps every asker, the deadline and the wakeups', async (test) => {
  process.env.HOSTLET_SUPERVISED = '1';
  let work: string | undefined = 'a long background job';
  const t = await testHost(undefined, [{
    name: 'busy-during-restart',
    start(ctx) { ctx.when('restart', (restart) => restart.registerBusy(() => work)); },
  }]);
  const { call, choose, asked, pending } = setup(t);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const one = t.topics.create({ title: 'one' });
  const two = t.topics.create({ title: 'two' });
  const notices = () => t.host.runtime.get('notices').list().filter(({ key }) => key === 'restart.waiting');
  assert.equal((await call('POST', { check: false, note: 'core changed' })).status, 200);
  await tool(t, one.id, ann, 'ann runs the tests');
  await tool(t, two.id, bob, 'bob looks at the page');
  const before = (await call('GET')).body.waiting;
  const card = notices()[0]!;

  writePluginSettings(t.home, 'ops', { autoRestartMinutes: 5 });
  const reloaded = await memberOp(t, one.id, ann, 'host.plugin_reload', { name: 'ops' });
  assert.equal(reloaded.isError === true, false, reloaded.content[0]?.text);
  const after = (await call('GET')).body.waiting;
  assert.deepEqual(after.askers, before.askers);
  assert.equal(after.next, before.next, 'the deadline set by the first request stands');
  assert.equal(after.phase, 'pending');
  assert.ok(!existsSync(pending), 'the plugin that took the request up owns it again');
  await until(() => notices().length === 1, 'the card is back');
  assert.equal(notices()[0]!.text, card.text);

  await test.test('code that does not start leaves the request for the code that does', async () => {
    await t.host.runtime.disable('ops');
    const free = take(t);
    await t.host.runtime.enable('ops');
    assert.equal(t.host.runtime.list().find(({ name }) => name === 'ops')?.state, 'failed');
    void free();
    await t.host.runtime.enable('ops');
    assert.deepEqual((await call('GET')).body.waiting.askers, before.askers);
  });

  assert.equal((await choose('idle')).status, 200);
  await t.host.runtime.reload('ops');
  assert.equal(asked(), 0);
  work = undefined;
  await until(() => asked() === 1, 'the host goes once nothing runs');
  await t.close(true);

  const back = await testHost(t.home);
  await until(() => back.history(one.id).some((line) => /^ops: 宿主重启好了[\s\S]*ann runs the tests/.test(line)), 'ann is told in its topic, with its note', 6000);
  await until(() => back.history(two.id).some((line) => /^ops: 宿主重启好了[\s\S]*bob looks at the page/.test(line)), 'bob in its topic, with its note', 6000);
  await until(() => back.host.runtime.get('notices').list().some((n) => /宿主重启好了[\s\S]*core changed/.test(n.text)), 'the person is told', 6000);
  await back.close();
});

test('restart: loading the plugin again leaves a dismissed or snoozed card away', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  const { call, choose } = setup(t);
  const notices = () => t.host.runtime.get('notices').list().filter(({ key }) => key === 'restart.waiting');
  assert.equal((await call('POST', { check: false })).status, 200);
  assert.ok((await fetch(`${t.host.url}/api/notices/${notices()[0]!.id}`, { method: 'DELETE' })).ok);
  await t.host.runtime.reload('ops');
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal((await call('GET')).body.waiting.phase, 'pending');
  assert.equal(notices().length, 0);
  assert.equal((await choose('later')).status, 200);
  const { next } = (await call('GET')).body.waiting;
  await t.host.runtime.reload('ops');
  await new Promise((resolve) => setTimeout(resolve, 700));
  const { waiting } = (await call('GET')).body;
  assert.deepEqual([waiting.phase, waiting.next], ['snoozed', next]);
  assert.equal(notices().length, 0);
  await t.close();
});

test('restart: loading the plugin again goes on with a wrap-up', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  const { call, choose } = setup(t);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'one' });
  t.say(topic.id, `${mention('ann')} first\n!slow 20000`);
  await until(() => t.a2a.live(topic.id)[0]?.dispatchedAt !== undefined && t.instances.canAppend(topic.id, ann.id), 'ann at work');
  assert.equal((await call('POST', { check: false })).status, 200);
  assert.equal((await choose('now')).status, 200);
  const requests = () => t.history(topic.id).filter((line) => line.startsWith('ops: 宿主要重启')).length;
  await until(() => requests() === 1, 'ann is asked to end its turn');
  const before = (await call('GET')).body.waiting;
  t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const two = t.topics.create({ title: 'two' });
  t.say(two.id, `${mention('bob')} hello`);

  await t.host.runtime.reload('ops');
  assert.equal(t.a2a.held(), true, 'delivery is still paused');
  const after = (await call('GET')).body.waiting;
  assert.deepEqual([after.phase, after.next, after.asked], ['holding', before.next, before.asked]);
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(requests(), 1, 'ann is not asked twice');
  assert.equal(t.a2a.turns(two.id).length, 0, 'what was held back did not start in between');

  const free = await reloadBroken(t);
  await until(() => t.history(two.id).some((line) => line.startsWith('bob: ')), 'delivery resumes when the plugin does not come back');
  assert.equal(t.a2a.held(), false);
  free();
  await t.host.runtime.enable('ops');
  assert.equal(t.a2a.held(), true, 'and pauses again with the request');
  await t.host.runtime.disable('ops');
  await until(() => !t.a2a.held(), 'a plugin that is off pauses nothing');
  await t.close();
});

test('restart: loading the plugin again while the host is about to go without waiting still goes, once', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const { t, asked, pending, release } = await gatedBusy();
  await t.host.runtime.reload('ops');
  await until(() => asked() === 1, 'the plugin that was loaded goes');
  release();
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(asked(), 1, 'the code that was replaced does not go as well');
  assert.deepEqual(JSON.parse(readFileSync(pending, 'utf8')).askers.map((asker: any) => asker.note), ['']);
  await t.close();
});

// The first is declared by the restart part itself, the second once that part has started.
for (const taken of ['host.restart_cancel', 'ops.trace']) {
  test(`restart: code that does not start (${taken}) does not let the host go; the request goes once, when the code starts`, async () => {
    process.env.HOSTLET_SUPERVISED = '1';
    const { t, asked, pending, release } = await gatedBusy();
    const free = await reloadBroken(t, taken);
    release();
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(asked(), 0);
    assert.equal(t.a2a.held(), false, 'delivery resumes');
    assert.equal(JSON.parse(readFileSync(pending, 'utf8')).waiting.queue.forced, true, 'the request is kept');
    free();
    await t.host.runtime.enable('ops');
    await until(() => asked() === 1, 'the host goes');
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(asked(), 1);
    await t.close();
  });
}

test('restart: a host stopped some other way still wakes everyone who waited for a restart', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost(undefined, [{
    name: 'busy-during-restart',
    start(ctx) { ctx.when('restart', (restart) => restart.registerBusy(() => 'a long background job')); },
  }]);
  const { call, asked, pending } = setup(t);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'one' });
  assert.equal((await call('POST', { check: false })).status, 200);
  await tool(t, topic.id, ann, 'ann runs the tests');
  await t.close(true);
  assert.equal(asked(), 0);
  // The next host is another process.
  const saved = JSON.parse(readFileSync(pending, 'utf8'));
  saved.waiting.process--;
  writeFileSync(pending, JSON.stringify(saved));

  const back = await testHost(t.home);
  assert.equal((await setup(back).call('GET')).body.waiting, null, 'the restart that was asked for has happened');
  await until(() => back.history(topic.id).some((line) => /^ops: 宿主重启好了[\s\S]*ann runs the tests/.test(line)), 'ann is told', 6000);
  await until(() => !existsSync(pending), 'the record is used up');
  await back.close();
});

test('restart: the inbox replaces the queue notice, respects dismissal and keeps receipts', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost(undefined, [{
    name: 'busy-during-restart',
    start(ctx) { ctx.when('restart', (restart) => restart.registerBusy(() => 'a long background job')); },
  }]);
  const { call, choose } = setup(t);
  const notices = t.host.runtime.get('notices');
  const oldReceipt = notices.add({ from: { kind: 'member', id: 'restart' }, key: 'restart', text: '宿主重启好了。' });
  const active = () => notices.list().filter((notice) => notice.key === 'restart.waiting');
  let changes = 0;
  t.watchPush('notices', () => void changes++);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'work' });

  assert.equal((await call('POST', { check: false })).body.now, false);
  assert.equal(active().length, 1);
  const initial = active()[0]!;
  assert.equal(initial.open, undefined);
  assert.match(initial.text, /^待重启/);
  assert.match(initial.text, /将在 \d\d:\d\d 自动重启/);
  await tool(t, topic.id, ann, 'verify the restart');
  assert.equal(active().length, 1);
  const joined = active()[0]!;
  assert.equal(joined.id, initial.id, 'another asker updates the same notice');
  assert.ok(!joined.text.includes('Ann') && !joined.text.includes('verify the restart'), 'the notice is a summary');
  assert.deepEqual((await call('GET')).body.waiting.askers.map((a: any) => a.memberId ?? null), [null, ann.id]);
  assert.deepEqual(joined.actions!.map(({ label }) => label), ['立即', '稍后', '等空闲', '取消']);
  assert.deepEqual(joined.actions!.slice(0, 3).map(({ method, path, body }) => [method, path, body]), [
    ['POST', '/api/host/restart/choose', { choice: 'now' }],
    ['POST', '/api/host/restart/choose', { choice: 'later' }],
    ['POST', '/api/host/restart/choose', { choice: 'idle' }],
  ]);
  assert.equal(joined.actions![3]!.method, 'DELETE');

  t.say(topic.id, `${mention('ann')} starting\n!slow 10000`);
  await until(() => active()[0]!.text.includes('在等 2 项'), 'the running turn is counted in the notice');
  const running = active()[0]!;
  assert.equal(running.id, joined.id);
  assert.ok(!running.text.includes(`#chat-${topic.id}`), 'the notice does not list the turns');
  const on = (await call('GET')).body.waiting.on;
  assert.deepEqual(on.map((item: any) => item.text ?? [item.topicId, item.memberId]), [[topic.id, ann.id], 'a long background job']);
  const noticeFile = join(t.home, 'data', 'notices', 'notices.json');
  const lastWrite = statSync(noticeFile).mtimeMs;
  const lastChange = changes;
  t.host.runtime.emit('turn.started', { turn: t.a2a.live(topic.id)[0]! });
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(statSync(noticeFile).mtimeMs, lastWrite, 'an unchanged queue does not rewrite notices.json');
  assert.equal(changes, lastChange, 'an unchanged queue does not announce another notice change');
  await t.a2a.stop(topic.id, ann.id, { force: true });
  await until(() => active()[0]!.text.includes('在等 1 项'), 'the ended turn is removed from the notice');
  assert.equal(active()[0]!.id, joined.id);

  assert.ok((await fetch(`${t.host.url}/api/notices/${joined.id}`, { method: 'DELETE' })).ok);
  await tool(t, topic.id, bob, 'check the result too');
  assert.equal(active().length, 0, 'the owner dismissed this phase');
  assert.equal((await call('GET')).body.waiting.askers.length, 3, 'dismissal does not affect the queue');
  assert.equal((await choose('now')).status, 200);
  await until(() => active().some((notice) => /暂停开新回合/.test(notice.text)), 'the hold is shown in the inbox');
  assert.equal(active().length, 1);
  const force = active()[0]!.actions?.find((action) => action.body?.force === true);
  assert.equal(force?.path, '/api/host/restart');
  assert.equal(force?.danger, true);
  assert.equal(force!.confirm!.text, '将打断 1 项正在运行的工作。被打断的回合会在重启后自动接着做。', 'the confirmation counts what runs; the list shows it');

  assert.equal((await call('DELETE')).status, 200);
  assert.equal(active().length, 0);
  assert.ok(notices.list().some((notice) => notice.id === oldReceipt.id));
  const canceled = notices.list().filter((notice) => /^重启被取消了/.test(notice.text));
  assert.equal(canceled.length, 1);
  assert.equal(canceled[0]!.open, undefined);
  await t.close();
});

test('restart: snoozing from idle preserves the requests and leaves the automatic deadline armed', async (ctx) => {
  process.env.HOSTLET_SUPERVISED = '1';
  let busy = true;
  const t = await testHost(undefined, [{
    name: 'busy-during-restart',
    start(plugin) { plugin.when('restart', (restart) => restart.registerBusy(() => busy ? 'active work' : undefined)); },
  }]);
  const start = Date.now();
  const minute = 60_000;
  ctx.mock.timers.enable({ apis: ['Date'], now: start });
  ctx.after(async () => { ctx.mock.timers.reset(); await t.close(); });
  const { call, choose, asked } = setup(t);
  const active = () => t.host.runtime.get('notices').list().find(({ key }) => key === 'restart.waiting');
  const status = async () => (await call('GET')).body.waiting;
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'work' });
  assert.equal((await call('POST', { check: false, note: 'keep this note' })).status, 200);
  const original = (await status()).askers;
  const firstNotice = active()!.id;
  assert.equal((await choose('idle')).status, 200);
  const idle = await status();
  assert.equal(idle.phase, 'idle');
  assert.equal(idle.holding, false);
  assert.equal(idle.next, start + 120 * minute);
  assert.match(active()!.text, /将在 \d\d:\d\d 自动重启/);
  assert.deepEqual(active()!.actions!.map(({ label }) => label), ['立即', '稍后', '取消']);
  assert.equal(active()!.id, firstNotice);

  assert.equal((await choose('later')).status, 200);
  assert.equal(active(), undefined);
  assert.equal((await status()).phase, 'snoozed');
  assert.equal((await status()).detail, null);
  assert.deepEqual((await status()).askers, original);
  busy = false;
  ctx.mock.timers.setTime(start + 15 * minute);
  await tool(t, topic.id, ann, 'silently joined');
  assert.equal(active(), undefined);
  assert.equal((await status()).next, start + 30 * minute);
  assert.equal(asked(), 0, 'snoozing withdraws the manual idle choice before the deadline');
  assert.deepEqual((await status()).askers.map(({ note }: { note: string }) => note), ['keep this note', 'silently joined']);

  const reminder = Promise.withResolvers<void>();
  const automaticIdle = Promise.withResolvers<void>();
  t.host.runtime._listen('restart.changed', (change) => {
    const { waiting } = change as Events['restart.changed'];
    if (waiting?.phase === 'pending') reminder.resolve();
    if (waiting?.phase === 'idle') automaticIdle.resolve();
  });
  ctx.mock.timers.setTime(start + 30 * minute);
  await reminder.promise;
  assert.notEqual(active()!.id, firstNotice);
  assert.equal((await status()).next, start + 120 * minute);

  busy = true;
  ctx.mock.timers.setTime(start + 119 * minute);
  assert.equal((await choose('later')).status, 200);
  assert.equal((await status()).next, start + 120 * minute, 'the earlier automatic restart is still the next action');
  ctx.mock.timers.setTime(start + 120 * minute);
  await automaticIdle.promise;
  assert.equal((await status()).holding, false);
  assert.match(active()!.text, /^等空闲重启/);
  assert.equal(asked(), 0, 'work can still wrap up');
  assert.equal((await call('DELETE')).status, 200);
});

test('restart: the unattended deadline waits for idle without a choice, and zero disables it', async (ctx) => {
  process.env.HOSTLET_SUPERVISED = '1';
  let busy = false;
  let inspected = Promise.withResolvers<void>();
  const t = await testHost(undefined, [{
    name: 'busy-during-restart',
    start(plugin) {
      plugin.when('restart', (restart) => restart.registerBusy(() => {
        inspected.resolve();
        return busy ? 'active work' : undefined;
      }));
    },
  }]);
  const minute = 60_000;
  const start = Date.now();
  ctx.mock.timers.enable({ apis: ['Date'], now: start });
  ctx.after(async () => { ctx.mock.timers.reset(); await t.close(); });
  const { call, asked } = setup(t);
  writePluginSettings(t.home, 'ops', { autoRestartMinutes: 0, waitMinutes: 0 });
  assert.equal((await call('POST', { check: false })).status, 200);
  inspected = Promise.withResolvers<void>();
  ctx.mock.timers.setTime(start + 3 * 60 * minute);
  await inspected.promise;
  const disabled = (await call('GET')).body.waiting;
  assert.equal(disabled.phase, 'pending');
  assert.equal(disabled.next, null);
  assert.equal(disabled.holding, false);
  assert.equal(asked(), 0);
  assert.equal((await call('DELETE')).status, 200);

  busy = true;
  writePluginSettings(t.home, 'ops', { autoRestartMinutes: 1, waitMinutes: 10 });
  assert.equal((await call('POST', { check: false })).status, 200);
  const deadline = (await call('GET')).body.waiting.next;
  assert.equal(deadline, start + 181 * minute, 'the canceled queue does not count against the new deadline');
  const idle = Promise.withResolvers<void>();
  const restarted = Promise.withResolvers<void>();
  t.host.runtime._listen('restart.changed', (change) => {
    if ((change as Events['restart.changed']).waiting?.phase === 'idle') idle.resolve();
  });
  t.host.runtime._listen('host.restart', () => restarted.resolve());
  ctx.mock.timers.setTime(deadline);
  await idle.promise;
  assert.equal((await call('GET')).body.waiting.holding, false);
  assert.equal(asked(), 0);
  busy = false;
  await restarted.promise;
  assert.equal(asked(), 1);
  assert.equal((await call('GET')).body.waiting, null);
});

test('restart: if already idle at the unattended deadline, the host goes without asking for wrap-up', async (ctx) => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  ctx.after(async () => { ctx.mock.timers.reset(); await t.close(); });
  const { call, asked, pending } = setup(t);
  const restarted = Promise.withResolvers<void>();
  t.host.runtime._listen('host.restart', () => restarted.resolve());
  writePluginSettings(t.home, 'ops', { autoRestartMinutes: 60 });
  assert.equal((await call('POST', { check: false })).body.now, false);
  ctx.mock.timers.setTime((await call('GET')).body.waiting.next);
  await restarted.promise;
  assert.equal(asked(), 1);
  assert.deepEqual(JSON.parse(readFileSync(pending, 'utf8')).stopped, []);
});

test('restart: dismissing the card preserves the deadline and each reminder point replaces a single card', async (ctx) => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  const start = Date.now();
  const minute = 60_000;
  ctx.mock.timers.enable({ apis: ['Date'], now: start });
  ctx.after(async () => { ctx.mock.timers.reset(); await t.close(); });
  const { call, asked } = setup(t);
  const notices = () => t.host.runtime.get('notices').list().filter(({ key }) => key === 'restart.waiting');
  assert.equal((await call('POST', { check: false })).status, 200);
  const initial = notices()[0]!;
  const deadline = start + 120 * minute;
  assert.equal((await call('GET')).body.waiting.next, deadline);
  assert.ok((await fetch(`${t.host.url}/api/notices/${initial.id}`, { method: 'DELETE' })).ok);
  assert.equal(notices().length, 0);

  writePluginSettings(t.home, 'ops', { autoRestartMinutes: 60 });
  ctx.mock.timers.setTime(start + 59 * minute);
  assert.equal((await call('POST', { check: false, note: 'same queue' })).status, 200);
  assert.equal(notices().length, 0, 'joining does not restore a dismissed notice before the next reminder point');
  assert.equal((await call('GET')).body.waiting.next, deadline);

  let reminder = Promise.withResolvers<void>();
  t.host.runtime._listen('restart.changed', () => reminder.resolve());
  let previous = initial;
  for (const elapsed of [60, 90, 105]) {
    reminder = Promise.withResolvers<void>();
    ctx.mock.timers.setTime(start + elapsed * minute);
    await reminder.promise;
    assert.equal(notices().length, 1);
    const current = notices()[0]!;
    assert.notEqual(current.id, previous.id);
    assert.match(current.text, /将在 \d\d:\d\d 自动重启/);
    previous = current;
  }
  assert.equal((await call('GET')).body.waiting.next, deadline);
  assert.equal(asked(), 0);
});

// A source trial allows up to one minute each for tsc and the isolated host startup.
const trialOptions = { timeout: 150_000 };

test('restart: code that changed since it was tried is tried again before the host goes', trialOptions, async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  let busy = true;
  let checked = false;
  const restarted = Promise.withResolvers<void>();
  const t = await testHost(undefined, [{
    name: 'busy-during-restart',
    start(ctx) {
      ctx.when('restart', (restart) => restart.registerBusy(() => busy ? 'pending work' : undefined));
      ctx.on('restart.changed', ({ checking, waiting }) => {
        checked ||= checking;
        if (waiting?.problem) restarted.reject(new Error(waiting.problem));
      });
      ctx.on('host.restart', () => restarted.resolve());
    },
  }]);
  const { call, choose } = setup(t);
  assert.equal((await call('POST', { check: false })).body.now, false);
  assert.equal((await choose('idle')).status, 200);
  const source = fileURLToPath(new URL('../src/plugins/ops/restart.ts', import.meta.url));
  utimesSync(source, new Date(), new Date());
  busy = false;
  await restarted.promise;
  assert.ok(checked, 'the code was tried again');
  await t.close();
});

test('restart: not waiting is answered at once; code that changed is tried in the background before the host goes', trialOptions, async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const restarted = Promise.withResolvers<void>();
  const t = await testHost(undefined, [{
    name: 'busy-during-restart',
    start(ctx) {
      ctx.when('restart', (restart) => restart.registerBusy(() => 'pending work'));
      ctx.on('restart.changed', ({ waiting }) => {
        if (waiting?.problem) restarted.reject(new Error(waiting.problem));
      });
      ctx.on('host.restart', () => restarted.resolve());
    },
  }]);
  const { call, choose, asked } = setup(t);
  assert.equal((await call('POST', { check: false })).body.now, false);
  assert.equal((await choose('now')).status, 200);
  const source = fileURLToPath(new URL('../src/plugins/ops/restart.ts', import.meta.url));
  utimesSync(source, new Date(), new Date());
  const answer = await call('POST', { force: true });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.now, false);
  assert.equal(asked(), 0, 'answered before the code was tried');
  const status = (await call('GET')).body;
  assert.equal(status.checking, true);
  assert.equal(status.waiting.phase, 'checking');
  await restarted.promise;
  assert.equal(asked(), 1, 'the host goes once the code came up, without waiting for the pending work');
  await t.close();
});

test('restart: asked for by a member with its tool, the code is tried first; the member is woken when the host is back', trialOptions, async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  const { call, choose, asked } = setup(t);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  assert.match(await tool(t, topic.id, ann, '', { force: true }), /force 和 check 只有人能用/, 'not waiting for what runs is a person\'s to say');
  assert.equal(asked(), 0);
  assert.match(await tool(t, topic.id, ann, 'look at the new page'), /已并入，等机主选择什么时候重启/);
  const pending = (await call('GET')).body.waiting;
  assert.equal(pending.phase, 'pending');
  assert.equal(pending.holding, false);
  assert.equal(asked(), 0);
  const active = () => t.host.runtime.get('notices').list().filter(({ key }) => key === 'restart.waiting');
  assert.equal(active().length, 1);
  const firstNotice = active()[0]!.id;
  await tool(t, topic.id, bob, 'second member');
  assert.deepEqual(active().map(({ id }) => id), [firstNotice]);
  assert.deepEqual((await call('GET')).body.waiting.askers.map((a: any) => a.memberId), [ann.id, bob.id]);
  const denied = await memberOp(t, topic.id, ann, 'host.restart_choose', { choice: 'now' });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0]!.text, /不给成员/);
  assert.equal((await call('GET')).body.waiting.phase, 'pending');
  assert.equal((await choose('idle')).status, 200);
  assert.equal(asked(), 1);
  await t.close(true);

  const woke = Promise.withResolvers<void>();
  const back = await testHost(t.home, [{
    name: 'observe-restart-wakeup',
    start(ctx) {
      ctx.use({
        phase: Phase.TURN_ENDED,
        handle({ turn }) {
          if (turn.topicId === topic.id && turn.memberId === ann.id) woke.resolve();
        },
        get: () => ({ title: 'test observe restart wakeup' }),
      });
    },
  }]);
  await woke.promise;
  const history = back.history(topic.id);
  assert.ok(history.some((line) => /^ops: 宿主重启好了[\s\S]*look at the new page/.test(line)), 'said in the topic it was asked from');
  assert.ok(history.some((line) => line.startsWith('ann: ')), 'ann is woken by it');
  await back.close();
});

test('restart: identical main-line wakeups in the same topic share one multi-target message while distinct asker notes stay separate', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  const { call, choose, asked, pending } = setup(t);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const carol = t.members.save({ name: 'Carol', handle: 'carol', adapter: 'echo' });
  const topic = t.topics.create({ title: 'shared' });
  t.say(topic.id, `${mention('ann')} first\n!say ok\n!slow 400`);
  t.say(topic.id, `${mention('bob')} second\n!say ok\n!slow 400`);
  await until(() => t.a2a.live(topic.id).filter((turn) => turn.dispatchedAt !== undefined).length === 2, 'ann and bob to receive their opening inputs');
  assert.equal((await call('POST', { check: false })).body.now, false);
  await tool(t, topic.id, carol, 'carol verifies after restart');
  assert.equal((await choose('now')).status, 200);
  await until(() => t.messages.page(topic.id).filter(({ content }) => content.startsWith('宿主要重启')).length === 2, 'both running turns asked to wrap up');
  await until(() => asked() === 1, 'host stops once both turns finish', 8000);
  assert.equal(JSON.parse(readFileSync(pending, 'utf8')).stopped.length, 2);
  await t.close(true);

  const back = await testHost(t.home);
  const doneNotices = () => back.messages.page(topic.id).filter((m) => m.content.startsWith('宿主重启好了'));
  await until(() => doneNotices().length === 2, 'one shared wakeup for stopped members and one for carol', 6000);
  const shared = doneNotices().filter((m) => m.content.includes('你上一轮是为这次重启停下的'));
  const carolOnly = doneNotices().filter((m) => m.content.includes('carol verifies after restart'));
  assert.equal(shared.length, 1, 'ann and bob share a single restart-done message');
  assert.deepEqual([...shared[0]!.to].sort(), [ann.id, bob.id].sort());
  assert.equal(carolOnly.length, 1, 'carol keeps her own note message');
  assert.deepEqual(carolOnly[0]!.to, [carol.id]);
  await until(() => back.history(topic.id).filter((line) => line.startsWith('ann: ')).length === 2, 'ann woken by shared message', 12_000);
  await until(() => back.history(topic.id).filter((line) => line.startsWith('bob: ')).length === 2, 'bob woken by shared message', 12_000);
  await until(() => back.history(topic.id).some((line) => line.startsWith('carol: ')), 'carol woken by her message', 12_000);
  await back.close();
});

test('restart: canceling merges identical lift and cancel notices per topic', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  const { call, choose } = setup(t);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'shared-cancel' });
  t.say(topic.id, `${mention('ann')} first\n!say ok\n!slow 500`);
  t.say(topic.id, `${mention('bob')} second\n!say ok\n!slow 500`);
  await until(() => t.a2a.live(topic.id).filter((turn) => turn.dispatchedAt !== undefined).length === 2, 'ann and bob to receive their opening inputs');
  assert.equal((await call('POST', { check: false })).body.now, false);
  await tool(t, topic.id, ann, 'ann note');
  await tool(t, topic.id, bob, 'bob note');
  assert.equal((await choose('now')).status, 200);
  const closeNotices = () => t.messages.page(topic.id).filter(({ content }) => content.startsWith('宿主要重启'));
  await until(() => closeNotices().length === 2 && t.a2a.unread(topic.id).filter((u) => closeNotices().some((m) => m.id === u.messageId)).length === 0, 'both read their wrap-up notice', 8000);

  assert.equal((await call('DELETE')).status, 200);
  const liftNotices = t.messages.page(topic.id).filter(({ content }) => content.includes('刚才请你为重启结束那一轮，现在不用了'));
  const cancelNotices = t.messages.page(topic.id).filter(({ content }) => content.startsWith('重启被取消了，宿主没有重启'));
  assert.equal(liftNotices.length, 1, 'lift notice merged into one message');
  assert.deepEqual([...liftNotices[0]!.to].sort(), [ann.id, bob.id].sort());
  assert.equal(cancelNotices.length, 1, 'cancel notice merged into one message');
  assert.deepEqual([...cancelNotices[0]!.to].sort(), [ann.id, bob.id].sort());
  await until(() => t.a2a.live(topic.id).length === 0, 'turns settle', 8000);
  await t.close();
});

test('restart: choosing now sends wrap-up notices once turns dispatch later during hold, skipping non-appendable turns without duplicates', async (ctx) => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  ctx.after(() => t.close());
  const { call, choose, asked, pending } = setup(t);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const dan = t.members.save({ name: 'Dan', handle: 'dan', adapter: 'echo' });
  const carol = t.members.save({ name: 'Carol', handle: 'carol', adapter: 'plain' });
  const one = t.topics.create({ title: 'one' });
  const two = t.topics.create({ title: 'two' });
  const three = t.topics.create({ title: 'three' });
  const four = t.topics.create({ title: 'four' });

  // Warm up Dan so instances.canAppend is already true before his second turn dispatches.
  t.say(four.id, `${mention('dan')} warmup`);
  await until(() => t.a2a.live(four.id).length === 0 && t.instances.canAppend(four.id, dan.id), 'dan warmed up');

  t.say(one.id, `${mention('ann')} first\n!say ok\n!slow 800`);
  await until(() => t.a2a.live(one.id).some((turn) => turn.dispatchedAt !== undefined), 'ann dispatched');

  const resume = pauseTurnInput(t);
  t.say(two.id, `${mention('bob')} second\n!say ok\n!slow 300`);
  t.say(four.id, `${mention('dan')} warm-second\n!say ok\n!slow 300`);
  t.say(three.id, `${mention('carol')} third\n!slow 300\n!say NO_REPLY`);
  await until(() => t.a2a.live(two.id).length === 1 && t.a2a.live(four.id).length === 1 && t.a2a.live(three.id).length === 1, 'pending turns live');
  assert.equal(t.a2a.live(two.id)[0]!.dispatchedAt, undefined);
  assert.equal(t.a2a.live(four.id)[0]!.dispatchedAt, undefined);
  assert.equal(t.a2a.live(three.id)[0]!.dispatchedAt, undefined);

  assert.equal((await call('POST', { check: false })).body.now, false);
  assert.equal((await choose('now')).status, 200);
  await until(() => t.messages.page(one.id).some(({ content }) => content.startsWith('宿主要重启')), 'ann asked immediately');
  assert.deepEqual((await call('GET')).body.waiting.asked, [{ topicId: one.id, memberId: ann.id }]);
  assert.equal(t.messages.page(two.id).filter(({ content }) => content.startsWith('宿主要重启')).length, 0);
  assert.equal(t.messages.page(four.id).filter(({ content }) => content.startsWith('宿主要重启')).length, 0, 'warm instance waits for turn.dispatched');
  assert.equal(t.messages.page(three.id).filter(({ content }) => content.startsWith('宿主要重启')).length, 0);

  resume();
  await until(() => (
    t.messages.page(two.id).some(({ content }) => content.startsWith('宿主要重启'))
    && t.messages.page(four.id).some(({ content }) => content.startsWith('宿主要重启'))
  ), 'bob and dan asked once dispatched', 8000);
  const askedIds = async () => (await call('GET')).body.waiting.asked.map((one: any) => `${one.topicId}:${one.memberId}`).sort();
  assert.deepEqual(
    await askedIds(),
    [`${one.id}:${ann.id}`, `${two.id}:${bob.id}`, `${four.id}:${dan.id}`].sort(),
  );
  await until(() => asked() === 1, 'host restarts once all turns finish', 10_000);

  const annNotices = t.messages.page(one.id).filter(({ content }) => content.startsWith('宿主要重启'));
  const bobNotices = t.messages.page(two.id).filter(({ content }) => content.startsWith('宿主要重启'));
  const danNotices = t.messages.page(four.id).filter(({ content }) => content.startsWith('宿主要重启'));
  const carolNotices = t.messages.page(three.id).filter(({ content }) => content.startsWith('宿主要重启'));
  assert.equal(annNotices.length, 1, 'ann asked only once');
  assert.equal(bobNotices.length, 1, 'cold undispatched bob asked once dispatched');
  assert.equal(danNotices.length, 1, 'warm undispatched dan asked once dispatched');
  assert.equal(carolNotices.length, 0, 'non-appendable carol never sent wrap-up notice');

  const annTurn = t.a2a.turns(one.id)[0]!;
  const bobTurn = t.a2a.turns(two.id)[0]!;
  const danTurn = t.a2a.turns(four.id)[0]!;
  assert.ok(annTurn.trace?.read.includes(annNotices[0]!.id));
  assert.ok(bobTurn.trace?.read.includes(bobNotices[0]!.id));
  assert.ok(danTurn.trace?.read.includes(danNotices[0]!.id));
  assert.match(t.turnInput(bobTurn), /— 追加 —[\s\S]*宿主要重启/);
  assert.match(t.turnInput(danTurn), /— 追加 —[\s\S]*宿主要重启/);

  const saved = JSON.parse(readFileSync(pending, 'utf8')) as { stopped: Array<{ topicId: string; memberId: string; turnId?: string }> };
  assert.deepEqual(
    saved.stopped.map((s) => `${s.topicId}:${s.memberId}:${s.turnId}`).sort(),
    [
      `${one.id}:${ann.id}:${annTurn.id}`,
      `${two.id}:${bob.id}:${bobTurn.id}`,
      `${four.id}:${dan.id}:${danTurn.id}`,
    ].sort(),
  );
});

test('restart: canceling a hold before an undispatched turn dispatches never sends a wrap-up notice afterward', async (ctx) => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  ctx.after(() => t.close());
  const { call, choose } = setup(t);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'cancel-undispatched' });

  const resume = pauseTurnInput(t);
  t.say(topic.id, `${mention('ann')} work\n!say ok`);
  await until(() => t.a2a.live(topic.id).length === 1, 'ann live before dispatch');
  assert.equal(t.a2a.live(topic.id)[0]!.dispatchedAt, undefined);

  assert.equal((await call('POST', { check: false })).body.now, false);
  assert.equal((await choose('now')).status, 200);
  assert.equal(t.messages.page(topic.id).filter(({ content }) => content.startsWith('宿主要重启')).length, 0);

  assert.equal((await call('DELETE')).status, 200);
  resume();
  await until(() => t.a2a.live(topic.id).length === 0 && t.history(topic.id).some((line) => line.startsWith('ann: ')), 'ann completes after cancel', 8000);
  assert.equal(t.messages.page(topic.id).filter(({ content }) => content.startsWith('宿主要重启')).length, 0);
  assert.equal(t.messages.page(topic.id).filter(({ content }) => content.includes('刚才请你为重启结束那一轮')).length, 0);
});

/** A source file whose time is touched to make the code count as changed. */
const restartSource = fileURLToPath(new URL('../src/plugins/ops/restart.ts', import.meta.url));
/** Calls `each` with the trial's number each time the code is tried, between its type check and its start. */
function onTrial(t: T, each: (n: number) => void) {
  const storage = t.host.home.storage;
  const temporary = storage.temporary.bind(storage);
  let n = 0;
  storage.temporary = (purpose: string) => {
    if (purpose === 'restart-trial') each(++n);
    return temporary(purpose);
  };
}

test('restart: not waiting, code that changes while it is tried is tried again; when that fails, nothing goes and delivery resumes', trialOptions, async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  let phase: string | undefined;
  const t = await testHost(undefined, [{
    name: 'busy-review',
    start(ctx) {
      ctx.when('restart', (restart) => restart.registerBusy(() => 'pending work'));
      ctx.on('restart.changed', ({ waiting }) => { phase = waiting?.phase; });
    },
  }]);
  const { call, choose, asked } = setup(t);
  assert.equal((await call('POST', { check: false })).status, 200);
  assert.equal((await choose('now')).status, 200);
  onTrial(t, (n) => {
    if (n === 1) utimesSync(restartSource, new Date(Date.now() + 2000), new Date(Date.now() + 2000));
    else throw new Error('the changed code does not come up');
  });
  utimesSync(restartSource, new Date(), new Date());
  assert.equal((await call('POST', { force: true })).status, 200);
  await until(() => phase === 'refused', 'the code changed during the first trial is tried again and refused', 140_000);
  const status = (await call('GET')).body;
  assert.match(status.waiting.problem, /the changed code does not come up/);
  assert.equal(asked(), 0, 'the host did not go with code that was never tried');
  assert.equal(t.a2a.held(), false, 'delivery resumes when the code does not come up');
  assert.ok(!status.waiting.detail.actions.some((a: { body?: { force?: boolean } }) => a.body?.force), 'not waiting is withdrawn with the refusal');
  await t.close();
});

test('restart: not waiting is answered while a busy hook has not answered', { timeout: 30_000 }, async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const gate = Promise.withResolvers<void>();
  let slow = false;
  let reads = 0;
  const t = await testHost(undefined, [{
    name: 'slow-busy',
    start(ctx) {
      ctx.when('restart', (restart) => restart.registerBusy(async () => {
        if (slow) { reads++; await gate.promise; }
        return 'pending work';
      }));
    },
  }]);
  const { call, choose, asked } = setup(t);
  assert.equal((await call('POST', { check: false })).status, 200);
  assert.equal((await choose('now')).status, 200);
  slow = true;
  const answer = await call('POST', { force: true });
  assert.equal(answer.status, 200);
  await until(() => reads > 0, 'the host reads what runs after answering');
  assert.equal(asked(), 0);
  slow = false;
  gate.resolve();
  await until(() => asked() === 1, 'the host goes once the hook answers');
  await t.close();
});

test('restart: when not waiting starts a check, the inbox shows the check and no second not-waiting button', trialOptions, async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost(undefined, [{ name: 'busy-review', start(ctx) { ctx.when('restart', (restart) => restart.registerBusy(() => 'pending work')); } }]);
  const { call, choose } = setup(t);
  assert.equal((await call('POST', { check: false })).status, 200);
  assert.equal((await choose('now')).status, 200);
  const inbox = () => t.host.runtime.get('notices').list().find((n) => n.key === 'restart.waiting');
  assert.ok(inbox()!.actions!.some((a) => a.body?.force), 'wrap-up offers not waiting');
  utimesSync(restartSource, new Date(), new Date());
  assert.equal((await call('POST', { force: true })).status, 200);
  const status = (await call('GET')).body;
  assert.equal(status.waiting.phase, 'checking');
  assert.match(inbox()!.text, /正在复检新代码/, 'the inbox shows the check');
  assert.deepEqual(inbox()!.actions, status.waiting.detail.actions, 'the inbox and the panel offer the same actions');
  assert.ok(!inbox()!.actions!.some((a) => a.body?.force), 'no second not-waiting while checking');
  assert.equal((await call('DELETE')).status, 200);
  await t.close();
});

/** A host whose next `restart.busy` read, once armed, waits for `release` and then answers or fails. */
async function gatedBusy() {
  let armed = false;
  let fail = false;
  const arrived = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let phase: string | undefined;
  const t = await testHost(undefined, [{
    name: 'gated-busy',
    start(ctx) {
      ctx.when('restart', (restart) => restart.registerBusy(async () => {
        if (armed) {
          armed = false;
          arrived.resolve();
          await gate.promise;
          if (fail) throw new Error('busy read failed once');
        }
        return 'pending work';
      }));
      ctx.on('restart.changed', ({ waiting }) => { phase = waiting?.phase; });
    },
  }]);
  const helpers = setup(t);
  assert.equal((await helpers.call('POST', { check: false, note: 'first' })).status, 200);
  assert.equal((await helpers.choose('now')).status, 200);
  armed = true;
  assert.equal((await helpers.call('POST', { force: true })).status, 200);
  await arrived.promise;
  return { t, ...helpers, phase: () => phase, release: (failing = false) => { fail = failing; gate.resolve(); } };
}

test('restart: not waiting, code that changes while what runs is read is tried again before the host goes', trialOptions, async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const { t, call, asked, phase, release } = await gatedBusy();
  onTrial(t, () => { throw new Error('the code changed after the check does not come up'); });
  utimesSync(restartSource, new Date(), new Date());
  release();
  await until(() => phase() === 'refused', 'the changed code is tried and refused', 140_000);
  assert.equal(asked(), 0, 'the host did not go with code that changed after it was tried');
  assert.match((await call('GET')).body.waiting.problem, /does not come up/);
  assert.equal(t.a2a.held(), false);
  await t.close();
});

test('restart: not waiting, a failed read of what runs withdraws it, resumes delivery and says why', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const { t, call, asked, phase, release } = await gatedBusy();
  release(true);
  await until(() => phase() === 'refused', 'the failed read is shown');
  const status = (await call('GET')).body;
  assert.match(status.waiting.problem, /busy read failed once/);
  assert.equal(status.checking, false);
  assert.equal(status.waiting.askers.length, 1, 'the request stays');
  assert.equal(asked(), 0);
  assert.equal(t.a2a.held(), false, 'delivery resumes');
  await t.close();
});

test('restart: not waiting, a request canceled and asked again while what runs is read is left to the new request', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const { t, call, asked, release } = await gatedBusy();
  assert.equal((await call('DELETE')).status, 200);
  assert.equal((await call('POST', { check: false, note: 'replacement' })).status, 200);
  release();
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const status = (await call('GET')).body;
  assert.equal(asked(), 0);
  assert.equal(status.waiting.phase, 'pending');
  assert.equal(status.waiting.askers[0].note, 'replacement');
  assert.equal(t.a2a.held(), false);
  await t.close();
});

test('restart: waiting, completion, and cancellation notices share host-restart group with fixed receipt keys', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const expectedGroup = { key: 'host-restart', title: '宿主重启', titleI18n: { key: 'host.notice.groups.hostRestart' } };

  // First restart: waiting notice + completion receipt both carry host-restart group, receipt uses fixed key restart.done.
  const first = await testHost();
  const s1 = setup(first);
  assert.equal((await s1.call('POST', { check: false, note: 'round 1' })).status, 200);
  const waiting1 = first.host.runtime.get('notices').list().find((n) => n.key === 'restart.waiting')!;
  assert.deepEqual(waiting1.group, expectedGroup);
  assert.equal((await s1.choose('idle')).status, 200);
  await first.close(true);

  const second = await testHost(first.home);
  const notices2 = () => second.host.runtime.get('notices').list();
  await until(() => notices2().some((n) => n.key === 'restart.done' && n.text.includes('round 1')), 'first done receipt');
  const done1 = notices2().find((n) => n.key === 'restart.done')!;
  assert.deepEqual(done1.group, expectedGroup);

  // Trigger a second restart: completion replaces restart.done in place instead of piling up duplicates.
  const s2 = setup(second);
  assert.equal((await s2.call('POST', { check: false, note: 'round 2' })).status, 200);
  assert.equal((await s2.choose('idle')).status, 200);
  await second.close(true);

  const third = await testHost(first.home);
  const notices3 = () => third.host.runtime.get('notices').list();
  await until(() => notices3().some((n) => n.key === 'restart.done' && n.text.includes('round 2')), 'second done receipt');
  assert.equal(notices3().filter((n) => n.key === 'restart.done').length, 1, 'fixed key prevents duplicate completion receipts');

  // Canceling a restart adds restart.canceled in the same host-restart group without overwriting restart.done.
  const s3 = setup(third);
  assert.equal((await s3.call('POST', { check: false, note: 'to cancel' })).status, 200);
  assert.equal((await s3.call('DELETE')).status, 200);
  const canceled = notices3().find((n) => n.key === 'restart.canceled')!;
  assert.deepEqual(canceled.group, expectedGroup);
  assert.equal(notices3().filter((n) => n.key === 'restart.done').length, 1, 'cancel receipt keeps previous done receipt');

  // Muting restart.done with scope=item suppresses future restart.done receipts.
  const done2 = notices3().find((n) => n.key === 'restart.done')!;
  const muteRes = await fetch(`${third.host.url}/api/notices/${done2.id}/mute`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'item' }),
  });
  assert.equal(muteRes.status, 200);
  assert.equal((await s3.call('POST', { check: false, note: 'round 3 muted' })).status, 200);
  assert.equal((await s3.choose('idle')).status, 200);
  await third.close(true);

  const fourth = await testHost(first.home);
  await new Promise((r) => setTimeout(r, 2300));
  assert.equal(fourth.host.runtime.get('notices').list().some((n) => n.key === 'restart.done'), false, 'item mute suppresses future restart.done receipts');
  await fourth.close();
});
