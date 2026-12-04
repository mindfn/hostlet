import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Member } from '../src/core/types.ts';
import type { Task } from '../src/plugins/schedule/index.ts';
import type { Events } from '../src/runtime/runtime.ts';
import { mention, testHost, until, writePluginSettings } from './helpers.ts';

type T = Awaited<ReturnType<typeof testHost>>;

/** Exercise the queue on a host without a comparable source checkout. */
function setup(t: T) {
  delete t.host.home.codeCommit;
  let asked = 0;
  t.host.runtime._listen('host.restart', () => void asked++);
  const call = async (method: string, body?: unknown) => {
    const res = await fetch(`${t.host.url}/api/host/restart`, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: (await res.json()) as any };
  };
  return { call, asked: () => asked, pending: join(t.home, 'plugins', 'restart', 'pending.json') };
}

/** Ask as a member does, in a topic: the same operation, through the tool that calls the host's operations. Gives what the tool said. */
async function tool(t: T, topicId: string, member: Member, note: string, more: Record<string, unknown> = {}): Promise<string> {
  const servers = (await t.host.runtime.serial('session.mcp', { topicId, member })).flat();
  const { url, headers } = servers.find((s) => s.name === 'hostlet')!;
  const res = await fetch(url!, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'host_invoke', arguments: { name: 'host.restart', args: { note, ...more } } } }),
  });
  const result = ((await res.json()) as { result: any }).result;
  assert.equal(result.isError === true, 'force' in more, result.content[0].text);
  return result.content[0].text;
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

test('restart: a request waits for a moment when nothing runs and holds nothing up; whoever asks meanwhile joins it, and each is woken when the host is back', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  const { call, asked, pending } = setup(t);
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
  assert.match(await tool(t, two.id, bob, 'bob looks at the page'), /已经有一次重启在等（人发起的），你的并进去了/);
  assert.match(await tool(t, one.id, ann, 'ann runs the tests'), /人、Bob 在「two」里发起的/);
  const { waiting } = (await call('GET')).body;
  assert.deepEqual(waiting.askers.map((a: any) => a.by), ['人', 'Bob 在「two」里', 'Ann 在「one」里']);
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
  assert.ok(!early.history(one.id).some((line) => /^restart: 宿主重启好了/.test(line)));
  await early.close(true);
  assert.equal(readFileSync(pending, 'utf8'), saved, 'stopping before delivery is recoverable');

  const back = await testHost(t.home);
  await until(() => back.history(one.id).some((line) => /^restart: 宿主重启好了。重启等待耗时：[^，]+，实际重启耗时：[^。]+。[\s\S]*ann runs the tests/.test(line)), 'ann is told in its topic, with its note', 6000);
  await until(() => back.history(two.id).some((line) => /^restart: 宿主重启好了。重启等待耗时：[^，]+，实际重启耗时：[^。]+。[\s\S]*bob looks at the page/.test(line)), 'bob in its topic, with its note', 6000);
  assert.ok(!back.history(one.id).some((line) => /bob looks/.test(line)));
  await until(() => back.history(one.id).filter((line) => line.startsWith('ann: ')).length === 2, 'ann is woken by it', 12_000);
  await until(() => back.history(two.id).filter((line) => line.startsWith('bob: ')).length === 2, 'bob is woken by it', 12_000);
  await until(() => back.host.runtime.get('notices').list().some((n) => /宿主重启好了。重启等待耗时：[^，]+，实际重启耗时：[^。]+。/.test(n.text) && /core changed/.test(n.text)), 'the person is told how it went', 6000);
  assert.equal(back.history(one.id).filter((line) => /^restart: 宿主重启好了/.test(line)).length, 1);
  assert.ok(!existsSync(pending));
  await back.close();
});

test('restart: receipts split wait time from actual restart time in both languages', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const before = await testHost();
  const { call, pending } = setup(before);
  assert.equal((await call('POST', { check: false, note: 'timing check' })).status, 200);
  const record = JSON.parse(readFileSync(pending, 'utf8')) as { askers: Array<{ askedAt: number }>; stoppedAt: number };
  assert.equal(typeof record.stoppedAt, 'number');
  await before.close(true);
  const stoppedAt = Date.now() - 1500;
  record.stoppedAt = stoppedAt;
  record.askers[0]!.askedAt = stoppedAt - 125_000;
  writeFileSync(pending, JSON.stringify(record));

  const back = await testHost(before.home);
  const notices = () => back.host.runtime.get('notices').list();
  await until(() => notices().some((n) => n.text.includes('timing check')), 'receipt arrives', 6000);
  const receipt = notices().find((n) => n.text.includes('timing check'))!;
  const zhMatch = receipt.text.match(/^宿主重启好了。重启等待耗时：2 分 5 秒，实际重启耗时：(\d+(?:\.\d+)?) 秒。/);
  assert.ok(zhMatch, receipt.text);
  const actualSec = Number(zhMatch[1]);
  assert.ok(actualSec >= 1.5 && actualSec < 3, `expected actual restart time excluding 2s receipt delay, got ${actualSec}s`);
  const i18n = back.host.runtime.get('i18n');
  assert.match(i18n.render(receipt.i18n, '', 'en'), new RegExp(`^Host restart completed\\. Wait time: 2m 5s, actual restart: ${zhMatch[1]}s\\.`));
  await back.close();
});

test('restart: a missing receipt file does not block the next restart', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const before = await testHost();
  const first = await setup(before).call('POST', { check: false, note: 'first restart' });
  assert.equal(first.status, 200);
  await before.close(true);

  const back = await testHost(before.home);
  const { call, asked, pending } = setup(back);
  unlinkSync(pending);
  const second = await call('POST', { check: false, force: true, note: 'second restart' });
  assert.equal(second.status, 200);
  assert.equal(asked(), 1);
  assert.equal(JSON.parse(readFileSync(pending, 'utf8')).askers[0].note, 'second restart');
  const notices = back.host.runtime.get('notices').list();
  assert.equal(notices.filter((notice) => notice.text.startsWith('宿主重启好了') && notice.text.includes('first restart')).length, 1);
  await back.close();
});

test('restart: when no such moment comes, nothing new starts and the running turn is asked to end; the host goes when it has, and it is woken to go on', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  const { call, asked, pending } = setup(t);
  t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const one = t.topics.create({ title: 'one' });
  const two = t.topics.create({ title: 'two' });
  writePluginSettings(t.home, 'restart', { waitMinutes: 0.005 });
  t.say(one.id, `${mention('ann')} first\n!slow 500`);
  await until(() => t.a2a.live(one.id).length === 1, 'ann at work');
  assert.equal((await call('POST', { check: false })).body.now, false);
  const closeNotice = () => t.messages.page(one.id).find(({ content }) => content.startsWith('宿主要重启（人发起的'));
  await until(() => !!closeNotice(), 'ann is asked to end its turn');
  writePluginSettings(t.home, 'restart', { waitMinutes: 10 });
  const { waiting } = (await call('GET')).body;
  assert.equal(waiting.holding, true);
  assert.deepEqual(waiting.asked, ['Ann 在「one」里']);
  assert.ok(t.host.runtime.get('notices').list().some((n) => /暂停开新回合/.test(n.text)), 'a person is told why nobody answers');
  t.say(two.id, `${mention('bob')} hello`);
  await until(() => asked() === 1, 'the host is told to go once the turn has ended', 8000);
  const turn = t.a2a.turns(one.id)[0]!;
  assert.ok(turn.trace?.read.includes(closeNotice()!.id), 'ann read it within its turn');
  assert.match(turn.inputText, /— 追加 —[\s\S]*宿主要重启/);
  assert.ok(!t.history(two.id).some((line) => line.startsWith('bob')), 'bob was not started');
  assert.deepEqual(JSON.parse(readFileSync(pending, 'utf8')).stopped.length, 1);
  await t.close(true);

  const back = await testHost(t.home);
  await until(() => back.history(one.id).some((line) => /^restart: 宿主重启好了[\s\S]*你上一轮是为这次重启停下的/.test(line)), 'ann is told to go on', 6000);
  await until(() => back.history(one.id).filter((line) => line.startsWith('ann: ')).length === 2, 'and is woken by it', 12_000);
  await until(() => back.history(two.id).some((line) => line.startsWith('bob: ')), 'bob reads what was said meanwhile', 12_000);
  await back.close();
});

test('restart: exact Codex turns get their own steer during a hold even in different floors', async (ctx) => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  ctx.after(() => t.close());
  const { call } = setup(t);
  writePluginSettings(t.home, 'restart', { waitMinutes: 0.005 });
  const script = fileURLToPath(new URL('./fake-turn-model.ts', import.meta.url));
  const command = `"${process.execPath}" "${script}" codex hold-for-steer`;
  const agent = (name: string) => t.members.save({ name, adapter: 'codex', options: { command } });
  const ann = agent('Ann'), bob = agent('Bob');
  const topic = t.topics.create({ title: 'Two active threads' });
  const owner = { kind: 'member', id: 'owner' } as const;
  t.a2a.send({ topicId: topic.id, from: { kind: 'system', id: 'fixture' }, content: 'Continue after the previous restart.', targets: [ann.id], threadable: false });
  const floor = t.a2a.send({ topicId: topic.id, from: owner, content: 'A different floor', targets: [], threadable: true }).message;
  const visibility = [owner.id, bob.id];
  t.a2a.send({ topicId: topic.id, from: owner, content: 'A private turn in this floor', thread: floor.id, targets: [bob.id], visibility });
  await until(() => t.a2a.live(topic.id).filter(({ parts }) => parts.some(({ type }) => type === 'tool')).length === 2, 'both Codex clients to start their native turn');
  const running = new Map(t.a2a.live(topic.id).map(({ memberId, turnId }) => [memberId, turnId]));
  assert.equal((await call('POST', { check: false })).body.now, false);

  const instructions = () => t.messages.forMember(owner.id).page(topic.id).filter(({ content }) => content.startsWith('宿主要重启'));
  const records = () => t.a2a.turns(topic.id);
  const read = ({ trace, silent }: ReturnType<typeof records>[number]) => (trace ?? silent)?.read ?? [];
  await until(() => {
    const notices = instructions();
    return notices.length === 2 && notices.every(({ id, to }) => records().some((attempt) => attempt.memberId === to[0] && read(attempt).includes(id)));
  }, 'both steers to be acknowledged in their own attempt', 8000);
  const notices = instructions();
  for (const { id, to, content } of notices) {
    assert.equal(to.length, 1);
    const attempt = records().find(({ id }) => id === running.get(to[0]!))!;
    assert.ok(read(attempt).includes(id));
    assert.match(attempt.inputText, /— 追加 —/);
    assert.ok(attempt.inputText.includes(content.split('\n')[0]!));
    assert.ok(notices.filter((notice) => notice.id !== id).every(({ id }) => !read(attempt).includes(id)));
  }
  assert.equal(notices.find(({ to }) => to[0] === ann.id)?.thread, null);
  const floorNotice = notices.find(({ to }) => to[0] === bob.id)!;
  assert.equal(floorNotice.thread, floor.id);
  assert.deepEqual(floorNotice.visibility, visibility);

  const held = await call('GET');
  assert.equal(held.body.waiting.holding, true);
  const ordinary = t.a2a.send({ topicId: topic.id, from: owner, targets: [bob.id], thread: floor.id, content: 'Ordinary follow-up while held', visibility }).message;
  assert.ok(t.a2a.unread(topic.id).some(({ messageId }) => messageId === ordinary.id));
  assert.ok(records().every(({ inputText }) => !inputText.includes(ordinary.content)));
  assert.equal(t.a2a.live(topic.id).length, 2);
});

test('restart: a stalled hold saves new messages, exposes the exact blockers and restarts once they are stopped', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  const { call, asked } = setup(t);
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
  assert.equal(queued.phase, 'waiting');
  assert.ok(queued.next > Date.now());
  assert.match(queued.detail.text, /Pollux[^\n]+已运行 51 分钟[^\n]+运行较久[^\n]+不能中途追加/);

  writePluginSettings(t.home, 'restart', { waitMinutes: 0.005 });
  await until(() => t.history(one.id).some((line) => /^restart: 宿主要重启/.test(line)), 'ann is asked to end its turn');
  assert.ok(!t.history(three.id).some((line) => line.startsWith('plugin')), 'the client that cannot append is not asked');
  const notices = t.host.runtime.get('notices');
  await until(() => notices.list().some((n) => n.text.includes('仍暂停开新回合')), 'the hold has timed out');
  const { waiting } = (await call('GET')).body;
  assert.equal(waiting.holding, true);
  assert.equal(waiting.phase, 'stalled');
  assert.equal(waiting.next, null);
  assert.match(waiting.detail.text, /Pollux[^\n]+不能中途追加[^\n]+收尾超时/);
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
  await until(() => back.a2a.unread(two.id).length === 0 && back.history(two.id).some((line) => line.startsWith('bob: ')), 'the message is delivered after restarting');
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
  assert.equal((await call('POST', { check: false, force: true })).body.now, true);
  assert.equal(asked(), 1);
  await t.close(true);

  const back = await testHost(t.home);
  assert.deepEqual(back.a2a.turns(topic.id).map((turn) => turn.status), ['failed'], 'the cut turn is left for the restart plugin to claim');
  assert.equal(back.messages.get(live.messageId)?.terminal?.status, 'failed');
  assert.match(back.messages.get(live.messageId)!.content, /^first-/);
  await until(() => back.history(topic.id).some((line) => /^restart: 宿主重启好了[\s\S]*被打断了/.test(line)), 'ann is told its turn was cut off', 6000);
  await until(() => back.a2a.turns(topic.id).some((turn) => turn.memberId === ann.id && turn.status === 'completed'), 'and is woken by it', 12_000);
  const attempts = back.a2a.turns(topic.id);
  assert.deepEqual(attempts.map((turn) => [turn.status, turn.replyId]), [['completed', live.messageId], ['failed', live.messageId]]);
  assert.match(attempts[0]!.inputText, /请接着刚才中断的地方继续完成[\s\S]*宿主重启好了/);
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
  await until(() => t.history(two.id).some((line) => /^restart: 重启被取消了/.test(line)) && t.history(two.id).some((line) => line.startsWith('bob: ')), 'bob is told');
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
      ctx.hook('restart.busy', () => 'a long background job');
      ctx.on('restart.changed', (change) => changes.push(change));
    },
  }]);
  const { call } = setup(t);

  assert.equal((await call('POST', { check: false })).body.now, false);
  assert.deepEqual(changes, [(await call('GET')).body]);
  assert.equal(changes[0]!.waiting?.phase, 'waiting');
  assert.equal(changes[0]!.waiting?.holding, false);

  writePluginSettings(t.home, 'restart', { waitMinutes: 0.005 });
  await until(() => changes.length >= 3, 'holding and timing out are announced');
  assert.equal(changes[1]!.waiting?.holding, true);
  assert.deepEqual(changes[2], (await call('GET')).body);
  assert.equal(changes[2]!.waiting?.next, null);

  assert.equal((await call('DELETE')).status, 200);
  assert.deepEqual(changes.map((change) => change.waiting?.phase), ['waiting', 'holding', 'stalled', undefined]);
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
    needs: ['entry'],
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.effect(entry.group('busy_fixture', 'restart fixture'));
      ctx.effect(entry.op({
        name: 'busy_fixture.run', about: 'Run a long operation', http: ['POST', '/api/plugins/busy_fixture/run'],
        input: { type: 'object', properties: { thread: { type: 'string' } }, additionalProperties: false },
        run() { invoked++; return work.promise; },
      }));
      ctx.hook('restart.busy', () => 'A single plugin item');
    },
  }]);
  const { call } = setup(t);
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
  const scoped = await task({ topicId: second.id, about: 'Check\n daily reports', args: { thread: secondThread.id } });
  const global = await task();
  const pending = Promise.all([scoped, global].map(({ id }) => entry.invoke('schedule.run', { id })));
  await until(() => invoked === 2, 'both scheduled operations start');

  const prefix = `${waitCommand} echo '｀preview｀' `;
  const firstLine = `后台任务 · Ann · [Build ［API］ release](#chat-${first.id}/${firstMsg.id}?job=${firstJob}) · \`${prefix}${'x'.repeat(60 - prefix.length)}…\``;
  const secondLine = `后台任务 · Bob · [Check ［reports］ every day](#chat-${second.id}/${secondThread.id}?job=${secondJob}) · \`${waitCommand}\``;
  const remaining = [firstLine, secondLine, 'A single plugin item'];
  const expected = [...remaining, `日程 · [Check ［reports］ every day](#chat-${second.id}/${secondThread.id}) · Check daily reports`, '[日程](#schedule) · busy_fixture.run'];
  const changes: Events['restart.changed'][] = [];
  t.watchPush('restart.changed', (status) => void changes.push(status as Events['restart.changed']));
  const requested = await call('POST', { check: false });
  assert.equal(requested.status, 200);
  assert.equal(requested.body.now, false);
  assert.deepEqual(requested.body.waitingFor.toSorted(), expected.toSorted());
  const { waiting } = (await call('GET')).body;
  assert.deepEqual(waiting.for.toSorted(), expected.toSorted());
  assert.match(waiting.detail.text, /\*\*在等（5 个）\*\*/);
  for (const text of expected) assert.ok(waiting.detail.text.split('\n').includes('- ' + text), text);
  const currentNotice = () => runtime.get('notices').list().find(({ key }) => key === 'restart.waiting');
  assert.equal(currentNotice()?.text, waiting.detail.text);

  // Enter holding phase and finish scheduled operations + one background job: both inbox notice and SSE refresh without any turn event.
  writePluginSettings(t.home, 'restart', { waitMinutes: 0.005 });
  await until(() => !!currentNotice()?.text.includes('暂停开新回合'), 'enters holding phase');
  writePluginSettings(t.home, 'restart', { waitMinutes: 10 });

  work.resolve();
  await pending;
  await until(() => !!currentNotice()?.text.includes('在等（3 个）'), 'finished schedules drop from inbox notice automatically', 4000);
  await until(() => changes.some((c) => c.waiting?.for.length === 3), 'finished schedules push restart.changed automatically', 4000);
  assert.deepEqual((await call('GET')).body.waiting.for.toSorted(), remaining.toSorted());

  assert.equal((await fetch(`${t.host.url}/api/jobs/${secondJob}/stop`, { method: 'POST' })).status, 200);
  await until(() => !!currentNotice()?.text.includes('在等（2 个）'), 'finished background job drops from inbox notice automatically', 4000);
  assert.ok(!currentNotice()!.text.includes(secondJob), 'completed job is no longer listed in the notice');
  await until(() => changes.at(-1)?.waiting?.for.length === 2, 'finished background job pushes restart.changed automatically', 4000);

  assert.equal((await call('DELETE')).status, 200);
  await t.close();
});

test('restart: SSE connections get their own snapshot and disabling the plugin clears the hold', async (test) => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost(undefined, [{
    name: 'busy-during-restart',
    start(ctx) { ctx.hook('restart.busy', () => 'a long background job'); },
  }]);
  const { call } = setup(t);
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
        const match = /event: (restart\.changed|test\.barrier)\ndata: (.+)\n\n/.exec(received);
        if (match) {
          received = received.slice(match.index + match[0].length);
          return JSON.parse(match[2]!);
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
  assert.equal((await first())?.waiting?.phase, 'waiting');

  writePluginSettings(t.home, 'restart', { waitMinutes: 0.005 });
  assert.equal((await first())?.waiting?.phase, 'holding');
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
  await runtime.disable('restart');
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

test('restart: the inbox replaces the queue notice, respects dismissal and keeps receipts', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost(undefined, [{
    name: 'busy-during-restart',
    start(ctx) { ctx.hook('restart.busy', () => 'a long background job'); },
  }]);
  const { call } = setup(t);
  const notices = t.host.runtime.get('notices');
  const oldReceipt = notices.add({ from: { kind: 'member', id: 'restart' }, key: 'restart', text: '宿主重启好了。' });
  const active = () => notices.list().filter((notice) => notice.key === 'restart.waiting');
  let changes = 0;
  t.watchPush('notices.changed', () => void changes++);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'work' });

  assert.equal((await call('POST', { check: false })).body.now, false);
  assert.equal(active().length, 1);
  const initial = active()[0]!;
  assert.equal(initial.open, undefined);
  assert.match(initial.text, /^在等重启/);
  await tool(t, topic.id, ann, 'verify the restart');
  assert.equal(active().length, 1);
  const joined = active()[0]!;
  assert.equal(joined.id, initial.id, 'another asker updates the same notice');
  assert.ok(joined.text.includes(`Ann · [work](#chat-${topic.id})`));
  assert.ok(!joined.text.includes('verify the restart'));
  const [cancel, force] = joined.actions!;
  assert.deepEqual(cancel, { label: '取消', labelI18n: { key: 'host.notice.restart.cancel' }, method: 'DELETE', path: '/api/host/restart' });
  assert.equal(force!.method, 'POST');
  assert.equal(force!.path, '/api/host/restart');
  assert.deepEqual(force!.body, { force: true });
  assert.equal(force!.danger, true);
  assert.match(force!.confirm!.text, /a long background job/);

  t.say(topic.id, `${mention('ann')} starting\n!slow 10000`);
  await until(() => active()[0]!.text.includes('在等（2 个）'), 'the running turn is added to the notice');
  const running = active()[0]!;
  assert.equal(running.id, joined.id);
  assert.ok(running.text.includes(`**在等（2 个）**\n- Ann · [work](#chat-${topic.id})`));
  assert.match(running.actions![1]!.confirm!.text, /Ann 在「work」里的回合/);
  const noticeFile = join(t.home, 'plugins', 'notices', 'notices.json');
  const lastWrite = statSync(noticeFile).mtimeMs;
  const lastChange = changes;
  t.host.runtime.emit('turn.started', { turn: t.a2a.live(topic.id)[0]! });
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(statSync(noticeFile).mtimeMs, lastWrite, 'an unchanged queue does not rewrite notices.json');
  assert.equal(changes, lastChange, 'an unchanged queue does not announce another notice change');
  await t.a2a.stop(topic.id, ann.id, { force: true });
  await until(() => active()[0]!.text.includes('在等（1 个）'), 'the ended turn is removed from the notice');
  assert.equal(active()[0]!.id, joined.id);

  assert.ok((await fetch(`${t.host.url}/api/notices/${joined.id}`, { method: 'DELETE' })).ok);
  await tool(t, topic.id, bob, 'check the result too');
  assert.equal(active().length, 0, 'the owner dismissed this phase');
  assert.equal((await call('GET')).body.waiting.askers.length, 3, 'dismissal does not affect the queue');
  writePluginSettings(t.home, 'restart', { waitMinutes: 0.005 });
  await until(() => active().some((notice) => /暂停开新回合/.test(notice.text)), 'the hold is shown in the inbox');
  writePluginSettings(t.home, 'restart', { waitMinutes: 10 });
  assert.equal(active().length, 1);

  assert.equal((await call('DELETE')).status, 200);
  assert.equal(active().length, 0);
  assert.ok(notices.list().some((notice) => notice.id === oldReceipt.id));
  const canceled = notices.list().filter((notice) => /^重启被取消了/.test(notice.text));
  assert.equal(canceled.length, 1);
  assert.equal(canceled[0]!.open, undefined);
  await t.close();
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
      ctx.hook('restart.busy', () => busy ? 'pending work' : undefined);
      ctx.on('restart.changed', ({ checking, waiting }) => {
        checked ||= checking;
        if (waiting?.problem) restarted.reject(new Error(waiting.problem));
      });
      ctx.on('host.restart', () => restarted.resolve());
    },
  }]);
  assert.equal((await setup(t).call('POST', { check: false })).body.now, false);
  const source = fileURLToPath(new URL('../src/plugins/restart/index.ts', import.meta.url));
  utimesSync(source, new Date(), new Date());
  busy = false;
  await restarted.promise;
  assert.ok(checked, 'the code was tried again');
  await t.close();
});

test('restart: asked for by a member with its tool, the code is tried first; the member is woken when the host is back', trialOptions, async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  const { asked } = setup(t);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  assert.match(await tool(t, topic.id, ann, '', { force: true }), /force 和 check 只有人能用/, 'not waiting for what runs is a person\'s to say');
  assert.equal(asked(), 0);
  assert.match(await tool(t, topic.id, ann, 'look at the new page'), /能起来。现在重启/);
  assert.equal(asked(), 1);
  await t.close(true);

  const woke = Promise.withResolvers<void>();
  const back = await testHost(t.home, [{
    name: 'observe-restart-wakeup',
    start(ctx) {
      ctx.on('turn.ended', ({ turn }) => {
        if (turn.topicId === topic.id && turn.memberId === ann.id) woke.resolve();
      });
    },
  }]);
  await woke.promise;
  const history = back.history(topic.id);
  assert.ok(history.some((line) => /^restart: 宿主重启好了[\s\S]*look at the new page/.test(line)), 'said in the topic it was asked from');
  assert.ok(history.some((line) => line.startsWith('ann: ')), 'ann is woken by it');
  await back.close();
});

test('restart: identical main-line wakeups in the same topic share one multi-target message while distinct asker notes stay separate', async () => {
  process.env.HOSTLET_SUPERVISED = '1';
  const t = await testHost();
  const { call, asked, pending } = setup(t);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const carol = t.members.save({ name: 'Carol', handle: 'carol', adapter: 'echo' });
  const topic = t.topics.create({ title: 'shared' });
  writePluginSettings(t.home, 'restart', { waitMinutes: 0.005 });
  t.say(topic.id, `${mention('ann')} first\n!say ok\n!slow 400`);
  t.say(topic.id, `${mention('bob')} second\n!say ok\n!slow 400`);
  await until(() => t.a2a.live(topic.id).length === 2, 'ann and bob both running');
  assert.equal((await call('POST', { check: false })).body.now, false);
  await tool(t, topic.id, carol, 'carol verifies after restart');
  await until(() => t.messages.page(topic.id).filter(({ content }) => content.startsWith('宿主要重启')).length === 2, 'both running turns asked to wrap up');
  writePluginSettings(t.home, 'restart', { waitMinutes: 10 });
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
  const { call } = setup(t);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'shared-cancel' });
  writePluginSettings(t.home, 'restart', { waitMinutes: 0.005 });
  t.say(topic.id, `${mention('ann')} first\n!say ok\n!slow 500`);
  t.say(topic.id, `${mention('bob')} second\n!say ok\n!slow 500`);
  await until(() => t.a2a.live(topic.id).length === 2, 'both running');
  assert.equal((await call('POST', { check: false })).body.now, false);
  await tool(t, topic.id, ann, 'ann note');
  await tool(t, topic.id, bob, 'bob note');
  const closeNotices = () => t.messages.page(topic.id).filter(({ content }) => content.startsWith('宿主要重启'));
  await until(() => closeNotices().length === 2 && t.a2a.unread(topic.id).filter((u) => closeNotices().some((m) => m.id === u.messageId)).length === 0, 'both read their wrap-up notice', 8000);
  writePluginSettings(t.home, 'restart', { waitMinutes: 10 });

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
