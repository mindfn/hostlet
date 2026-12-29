import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { testDirectory, testHost, until } from './helpers.ts';

/* The board at the size a year of work gives it: the work done for a read or a change follows what is open, and
   how much has been closed costs nothing. Counts, not times: a slow machine must not fail them. */
test('with 1,400 closed plans the board reads the open ones only, and a change reads nothing of the past', async (ctx) => {
  const home = testDirectory('hostlet-plans-scale-');
  fs.writeFileSync(join(home, 'settings.json'), JSON.stringify({ 'owner.name': 'Owner', 'owner.handle': 'me' }));
  let t = await testHost(home);
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topics = Array.from({ length: 20 }, (_, i) => t.topics.create({ title: 'Topic ' + i }));
  for (const topic of topics) t.topics.update(topic.id, { members: [ann.id] });
  const said = Array.from({ length: 410 }, (_, i) => {
    const message = t.messages.publish({ topicId: topics[0]!.id, from: { kind: 'member', id: ann.id }, content: 'note ' + i, to: [] });
    return `chat-${message.topicId}/${message.id}`;
  });
  await t.close(true);

  const books: object[][] = topics.map(() => []);
  let n = 0, steps = 0;
  const add = (state: 'later' | 'doing' | 'done', length: number) => {
    const id = 'plan_s' + n, k = n % topics.length, at = 1_700_000_000_000 + n++ * 1000;
    const trail: object[] = [{ at, by: ann.id, what: 'noted' }];
    if (state !== 'later') trail.push({ at: at + 1, by: 'owner', what: 'started', assignee: ann.id });
    while (trail.length < length) trail.push({ at: at + trail.length, by: ann.id, what: 'mentioned', where: said[trail.length] });
    trail.push(state === 'done' ? { at: at + length, by: ann.id, what: 'done' } : { at: at + length, by: ann.id, what: 'waiting', why: 'w' });
    steps += trail.length;
    books[k]!.push({ id, title: 'Plan ' + id, from: { message: said[0] }, state, trail, ...(state !== 'later' && { at: topics[k]!.id, assignee: ann.id }),
      ...(state === 'doing' && { waiting: { on: ann.id, why: 'w', since: at + length, seq: 1, until: Date.now() + 864e5 } }) });
  };
  for (let i = 0; i < 1400; i++) add('done', 18);
  for (let i = 0; i < 100; i++) add('later', 10);
  for (const length of [409, 306, 243, 104, 87, ...Array<number>(25).fill(15)]) add('doing', length);
  topics.forEach((topic, k) => fs.writeFileSync(join(topic.dir, 'plans.json'), JSON.stringify({ items: books[k] })));
  assert.ok(n === 1530 && steps > 28_000);

  let settingsReads = 0;
  const read = fs.readFileSync;
  ctx.after(() => { fs.readFileSync = read; syncBuiltinESMExports(); });
  fs.readFileSync = ((file: fs.PathOrFileDescriptor, ...rest: [never]) => {
    if (String(file).endsWith('settings.json')) settingsReads++;
    return read(file, ...rest);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  t = await testHost(home);
  const get = async (path: string) => await (await fetch(t.host.url + path)).json();

  const open = await get('/api/plans?summary=true') as { id: string; state: string }[];
  assert.deepEqual([open.length, open.filter((plan) => plan.state === 'done').length], [130, 0]);
  settingsReads = 0;
  // Topic summaries may run between HTTP reads. A local byline must stay cheap even without a supplied language.
  assert.equal(t.members.toldName(ann.id), ann.name);
  assert.equal(settingsReads, 0, 'rendering a local plan author does not consult the language setting');
  assert.equal((await get('/api/plans?state=doing') as unknown[]).length, 30);
  assert.equal(settingsReads, 0, 'who may see each step of a trail is known without reading the settings');

  const page = await get('/api/plans/history') as { items: { id: string }[]; total: number };
  assert.deepEqual([page.items.length, page.total, page.items[0]!.id], [20, 1400, 'plan_s1399']);

  // One plan changes: one row is sent, and the turns of the past are read for no one.
  const pushes: { op: string; items?: { id: string }[] }[] = [];
  ctx.after(t.watchPush('plans', (change) => pushes.push(change as typeof pushes[number])));
  const change = async (id: string, title: string) => {
    pushes.length = 0;
    const res = await fetch(`${t.host.url}/api/plans/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title }) });
    assert.equal(res.status, 200);
    await until(() => pushes.length > 0, 'the change to be pushed');
    await new Promise((resolve) => setTimeout(resolve, 50));
  };
  await change('plan_s1450', 'First');
  let usage = 0;
  const { settledUsage, usageBatches } = t.a2a;
  t.a2a.settledUsage = (...args) => { usage++; return settledUsage(...args); };
  t.a2a.usageBatches = (...args) => { usage++; return usageBatches(...args); };
  await change('plan_s1451', 'Second');
  assert.deepEqual(pushes.map(({ op, items }) => [op, items?.map(({ id }) => id)]), [['upsert', ['plan_s1451']]]);
  assert.equal(usage, 0);
});
