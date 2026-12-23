/* `host.status` tells a member what it has under way in every topic: turns, background jobs and what waits for it. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { check } from '../src/core/ops.ts';
import { memberWorkOutput } from '../src/core/member-work.ts';
import { testHost, until } from './helpers.ts';

type Work = { topicId: string; title: string;
  turn?: { startedAt: number; about?: string; address: string };
  jobs?: { id: string; kind: string; about?: string; address: string }[];
  waiting?: { count: number; failed: number; latest: { from: string; about?: string; address: string } } };
const owner = { kind: 'member', id: 'owner' } as const;

test('host.status lists a member\'s running turns, jobs and waiting messages across topics, and only its own', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const [here, busy, building, queue, gone, shelved] = ['Here', 'Busy', 'Building', 'Queue', 'Gone', 'Shelved'].map((title) => t.topics.create({ title }));
  const work = async (who = ann) => {
    const status = await t.host.runtime.get('entry').invoke('host.status', {}, { member: who, topicId: here!.id }) as { work: Work[] };
    assert.equal(check(memberWorkOutput, status.work), undefined);
    return status.work;
  };
  assert.deepEqual(await work(), []);

  // The turn that asks is not told about itself; the one running elsewhere is, by the message it answers.
  t.a2a.send({ topicId: here!.id, from: owner, targets: [ann.id], content: 'asking\n!slow 3000' });
  const asked = t.a2a.send({ topicId: busy!.id, from: owner, targets: [ann.id], content: '**Merge** the branch\n!slow 3000' }).message;
  await until(() => t.a2a.live().length === 2, 'both turns to run');
  const [running, ...rest] = await work();
  assert.deepEqual(rest, []);
  assert.deepEqual([running!.topicId, running!.title, running!.turn!.about, running!.turn!.address],
    [busy!.id, 'Busy', 'Merge the branch', `chat-${busy!.id}/${asked.id}`]);
  assert.equal(running!.waiting, undefined, 'what a running turn has in hand does not wait as well');

  // Jobs come from whoever runs them: those the member started or is told about, in any topic.
  const background = t.host.runtime.get('background');
  const jobId = background.start({ topicId: building!.id, memberId: ann.id, command: 'sleep   30' });
  background.start({ topicId: building!.id, memberId: pat.id, command: 'sleep 31' });
  const jobs = (await work()).find(({ topicId }) => topicId === building!.id)!.jobs!;
  assert.deepEqual(jobs.map(({ id, kind, about }) => ({ id, kind, about })), [{ id: jobId, kind: 'command', about: 'sleep 30' }]);

  // A failed attempt waits for a retry, and later messages wait for delivery. A restricted one is counted, not quoted.
  t.a2a.send({ topicId: queue!.id, from: owner, targets: [ann.id], content: 'first\n!fail' });
  await until(() => t.a2a.pending({ topicId: queue!.id, memberId: ann.id })[0]?.failed === true, 'the first attempt to fail');
  t.a2a.hold(true);
  t.a2a.send({ topicId: queue!.id, from: owner, targets: [ann.id], content: 'second' });
  for (const topic of [gone!, shelved!]) t.a2a.send({ topicId: topic.id, from: owner, targets: [ann.id], content: 'never mind' });
  const waiting = async () => (await work()).find(({ topicId }) => topicId === queue!.id)!.waiting!;
  assert.deepEqual([(await waiting()).count, (await waiting()).failed, (await waiting()).latest.about], [2, 1, 'second']);
  const secret = t.a2a.send({ topicId: queue!.id, from: owner, targets: [ann.id], visibility: [ann.id], content: 'only for ann' }).message;
  const last = await waiting();
  assert.deepEqual([last.count, last.latest.about, last.latest.from, last.latest.address], [3, undefined, 'owner', `chat-${queue!.id}/${secret.id}`]);

  // Topics where something runs come first; one in the bin or the archive has nothing under way.
  assert.deepEqual((await work()).map(({ title }) => title).slice(0, 2), ['Building', 'Busy']);
  assert.equal((await work()).length, 5);
  t.topics.remove(gone!.id);
  t.topics.archive(shelved!.id);
  assert.deepEqual((await work()).map(({ title }) => title), ['Building', 'Busy', 'Queue']);
  assert.deepEqual((await work(pat)).map(({ title, jobs, waiting }) => [title, jobs?.length, waiting]), [['Building', 1, undefined]]);

  // A person is told where things are, not about work.
  assert.deepEqual(Object.keys(await (await fetch(`${t.host.url}/api/host/status`)).json() as object), ['paths', 'retention']);
});

test('jobs leave host.status with the plugin that runs them', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Jobs' });
  t.host.runtime.get('background').start({ topicId: topic.id, memberId: ann.id, command: 'sleep 30' });
  const instances = t.host.runtime.get('instances');
  assert.equal(instances.work(ann.id).length, 1);
  await t.host.runtime.unload('background');
  assert.deepEqual(instances.work(ann.id), []);
});
