import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { join } from 'node:path';
import { mention, testDirectory, testHost, until } from './helpers.ts';
import { topicPathResource, topicResource } from '../src/core/resource.ts';
import { localFiles, snapshotFiles } from '../src/plugins/works/files.ts';
import type { Plugin, ResourceChange, Work, WorkOp } from 'hostlet/sdk';

type T = Awaited<ReturnType<typeof testHost>>;

/* Turn boundaries scan a topic's artifacts asynchronously: the opening baseline belongs to no turn,
   the closing capture writes the journal once and invalidates the artifacts root once. */
async function cliTurn(t: T, topicId: string, memberId: string, handle: string, act: () => void) {
  t.say(topicId, `${mention(handle)} edit files\n!ask`);
  await until(() => t.a2a.live(topicId).some((turn) => turn.memberId === memberId && turn.dispatchedAt !== undefined),
    `${handle}'s turn to be dispatched with its opening baseline`);
  act();
  await t.a2a.stop(topicId, memberId, { force: true });
}

const journal = (dir: string): WorkOp[] =>
  readFileSync(join(dir, 'works.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as WorkOp);

function observed() {
  const changes: ResourceChange[] = [];
  return {
    changes,
    plugin: {
      name: 'batch-observer',
      start(ctx) { ctx.on('resource.changed', (change) => changes.push(change)); },
    } satisfies Plugin,
  };
}

test('an absent artifacts root allows first-turn authorship and removing it clears the file record', async (ctx) => {
  const { changes, plugin } = observed();
  const t = await testHost(undefined, [plugin]);
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'First artifact' });
  const entry = t.host.runtime.get('entry');
  const folder = join(topic.dir, 'artifacts');
  const resource = topicResource(topic.id, 'a.md');
  renameSync(folder, join(topic.dir, 'tmp', 'empty'));
  assert.equal((await snapshotFiles(topic)).skipped.size, 0);
  await cliTurn(t, topic.id, ann.id, 'ann', () => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'a.md'), 'first');
  });
  const works = await entry.invoke('works.list', { id: topic.id, scope: 'own' }) as Work[];
  const first = works.find((w) => w.id === resource);
  assert.deepEqual([first?.by, first?.byBasis], [ann.id, 'turn']);
  assert.deepEqual(journal(topic.dir).filter((op) => op.resource === resource).map((op) => [op.event, op.by]), [['create', ann.id]]);
  assert.deepEqual(changes, [{ topicId: topic.id, resource, kind: 'created' }]);
  changes.length = 0;
  await cliTurn(t, topic.id, ann.id, 'ann', () => renameSync(folder, join(topic.dir, 'tmp', 'removed')));
  await entry.invoke('works.list', { id: topic.id, scope: 'own' });
  const book = JSON.parse(readFileSync(join(topic.dir, 'works.json'), 'utf8'));
  assert.equal(book.files?.[resource], undefined);
  assert.deepEqual(changes, [{ topicId: topic.id, resource, kind: 'deleted' }]);
  writeFileSync(folder, 'not a directory');
  assert.equal((await snapshotFiles(topic)).skipped.size, 0);
  assert.equal(localFiles(topic).size, 0);
});

test('a burst of CLI files is one root invalidation, one journal append and full per-file attribution', async () => {
  const { changes, plugin } = observed();
  const t = await testHost(undefined, [plugin]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Batch deliverables' });
  const entry = t.host.runtime.get('entry');
  const folder = join(topic.dir, 'artifacts');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'base.txt'), 'before any turn');

  await cliTurn(t, topic.id, ann.id, 'ann', () => {
    for (let i = 0; i < 120; i++) writeFileSync(join(folder, `f${String(i).padStart(3, '0')}.txt`), `file ${i}`);
    writeFileSync(join(folder, 'base.txt'), 'mutated during the turn');
  });
  /* The closing capture is asynchronous; listing through the operation waits for the queued boundary. */
  const works = await entry.invoke('works.list', { id: topic.id, scope: 'own' }) as Work[];
  const root = topicPathResource(topic.id, 'artifacts');
  const fileEvents = changes.filter((change) => change.resource.startsWith(root + '/'));
  assert.deepEqual(fileEvents, [], `no per-leaf burst, got ${fileEvents.length}`);
  assert.deepEqual(changes.filter((change) => change.resource === root), [
    { topicId: topic.id, kind: 'updated', resource: root },
  ], 'exactly one root invalidation for the whole batch');

  const ops = journal(topic.dir).filter((op) => op.event === 'create' || op.event === 'update');
  assert.equal(ops.filter((op) => op.event === 'create').length, 120, 'every created file keeps its own journal line');
  assert.equal(ops.filter((op) => op.event === 'update').length, 1, 'the mutation keeps its own journal line');
  assert.ok(ops.every((op) => op.by === ann.id && op.payload?.basis === 'turn'), 'the single active member owns every line');
  const base = works.find((w) => w.id === topicResource(topic.id, 'base.txt'))!;
  assert.deepEqual([base.by, base.updatedBy, base.updatedByBasis], ['', ann.id, 'turn']);
  const created = works.find((w) => w.id === topicResource(topic.id, 'f000.txt'))!;
  assert.deepEqual([created.by, created.byBasis], [ann.id, 'turn']);

  /* A turn without writes stays silent: no journal lines, no invalidation. */
  changes.length = 0;
  const before = journal(topic.dir).length;
  await cliTurn(t, topic.id, ann.id, 'ann', () => {});
  await entry.invoke('works.list', { id: topic.id, scope: 'own' });
  assert.equal(journal(topic.dir).length, before, 'a no-op turn adds nothing to the journal');
  assert.deepEqual(changes, [], 'a no-op turn emits nothing');
  await t.close();
});

test('enumeration stays bounded under overflow, priority files survive and coverage shifts never fabricate events', async () => {
  const { changes, plugin } = observed();
  const t = await testHost(undefined, [plugin]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Overflow deliverables' });
  const entry = t.host.runtime.get('entry');
  const folder = join(topic.dir, 'artifacts');
  const big = join(folder, 'big');
  mkdirSync(big, { recursive: true });
  /* One oversized directory beyond the shared budget plus priority files beside it. */
  for (let i = 0; i < 2100; i++) writeFileSync(join(big, `part${String(i).padStart(4, '0')}.txt`), `part ${i}`);
  writeFileSync(join(folder, 'rfc-standard.md'), '# Standard');
  writeFileSync(join(folder, 'loose.txt'), 'small file');

  const first = await entry.invoke('works.list', { id: topic.id, scope: 'own' }) as Work[];
  const ids = first.map((w) => w.id);
  assert.ok(ids.includes(topicResource(topic.id, 'rfc-standard.md')), 'the root RFC is always listed');
  assert.ok(ids.includes(topicResource(topic.id, 'loose.txt')), 'small root files are listed');
  const bigListed = ids.filter((id) => id.includes('big/'));
  assert.ok(bigListed.length < 2048, `the oversized directory is bounded, got ${bigListed.length}`);
  assert.equal(readdirSync(big).length, 2100, 'the originals on disk are untouched');

  /* An explicit write inside the overflowed directory is still looked up directly and attributed. */
  await entry.invoke('works.write', { id: topic.id, path: 'big/report.md', content: '# Report' });
  const second = await entry.invoke('works.list', { id: topic.id, scope: 'own' }) as Work[];
  const report = second.find((w) => w.id === topicResource(topic.id, 'big/report.md'));
  assert.ok(report, 'an explicit write inside the skipped directory is still listed');
  assert.equal(report!.byBasis, 'write');
  const alias = join(testDirectory('works-alias-'), 'topic');
  symlinkSync(topic.dir, alias, 'junction');
  const aliased = { ...topic, dir: alias };
  const id = topicResource(topic.id, 'big/report.md');
  const expected = join(alias, 'artifacts', 'big', 'report.md');
  assert.equal(localFiles(aliased, false, [id]).get(id)?.path, expected);
  assert.equal((await snapshotFiles(aliased, [id])).files.get(id)?.path, expected);
  assert.equal((await entry.invoke('works.list', { id: topic.id, scope: 'own' }) as Work[]).length, second.length, 'listings are stable');

  /* A no-change turn over an overflowing tree must not fabricate thousands of deletions or creations. */
  changes.length = 0;
  await cliTurn(t, topic.id, ann.id, 'ann', () => {});
  await entry.invoke('works.list', { id: topic.id, scope: 'own' });
  const leafEvents = changes.filter((change) => change.resource !== topicPathResource(topic.id, 'artifacts'));
  assert.deepEqual(leafEvents, [], 'no false deletes or creations when coverage does not change');
  const ops = journal(topic.dir).filter((op) => op.payload?.basis === 'turn');
  assert.equal(ops.length, 0, 'an unchanged overflowing tree produces no turn lines');
  const book = JSON.parse(readFileSync(join(topic.dir, 'works.json'), 'utf8')) as { files?: Record<string, unknown> };
  assert.ok(Object.keys(book.files ?? {}).length < 500, 'the file attribution book stays bounded');
  await t.close();
});

test('a directory crossing the enumeration budget inside a turn is one root invalidation, never false deletes', async () => {
  const { changes, plugin } = observed();
  const t = await testHost(undefined, [plugin]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Growing deliverables' });
  const entry = t.host.runtime.get('entry');
  const folder = join(topic.dir, 'artifacts');
  const big = join(folder, 'big');
  mkdirSync(big, { recursive: true });
  writeFileSync(join(folder, 'rfc-standard.md'), '# Standard');
  writeFileSync(join(folder, 'loose.txt'), 'small file');
  writeFileSync(join(big, 'seed.txt'), 'the only part for now');

  await cliTurn(t, topic.id, ann.id, 'ann', () => {
    for (let i = 0; i < 2100; i++) writeFileSync(join(big, `part${String(i).padStart(4, '0')}.txt`), `part ${i}`);
  });
  await entry.invoke('works.list', { id: topic.id, scope: 'own' });
  const root = topicPathResource(topic.id, 'artifacts');
  assert.deepEqual(changes.filter((change) => change.resource === root), [
    { topicId: topic.id, kind: 'updated', resource: root },
  ], 'the coverage shift is exactly one root invalidation');
  assert.deepEqual(changes.filter((change) => change.resource.startsWith(root + '/')),
    [], 'no per-leaf burst while the coverage changes');
  assert.deepEqual(changes.filter((change) => change.kind === 'deleted'), [], 'nothing inside the newly skipped directory reads as deleted');

  assert.ok(!readdirSync(topic.dir).includes('works.jsonl') || journal(topic.dir).length === 0,
    'unexpanded coverage adds no journal records');

  const works = await entry.invoke('works.list', { id: topic.id, scope: 'own' }) as Work[];
  const ids = works.map((w) => w.id);
  assert.ok(ids.includes(topicResource(topic.id, 'rfc-standard.md')), 'the priority RFC survives the coverage shift');
  assert.ok(ids.includes(topicResource(topic.id, 'loose.txt')), 'the small root file survives the coverage shift');
  assert.ok(!ids.includes(topicResource(topic.id, 'big/part0000.txt')), 'unexpanded coverage stays out of the listing');
  assert.equal(readdirSync(big).length, 2101, 'the originals on disk are untouched');
  await t.close();
});

test('an explicit pin and write during a pending capture are never overwritten by the stale scan', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Concurrent deliverables' });
  const entry = t.host.runtime.get('entry');
  const folder = join(topic.dir, 'artifacts');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'seed.txt'), 'seed');

  t.say(topic.id, `${mention('ann')} edit files\n!ask`);
  await until(() => t.a2a.live(topic.id).some((turn) => turn.memberId === ann.id && turn.dispatchedAt !== undefined), 'the opening baseline');
  writeFileSync(join(folder, 'cli.txt'), 'written by the CLI');
  /* Race the closing capture with explicit operations. */
  const stopping = t.a2a.stop(topic.id, ann.id, { force: true });
  const writing = entry.invoke('works.write', { id: topic.id, path: 'explicit.md', content: '# Explicit' });
  const pinning = writing.then(() => entry.invoke('works.pin', { id: topic.id, work: topicResource(topic.id, 'explicit.md'), on: true }));
  await Promise.all([stopping, writing, pinning]);
  const works = await entry.invoke('works.list', { id: topic.id, scope: 'own' }) as Work[];
  const explicit = works.find((w) => w.id === topicResource(topic.id, 'explicit.md'))!;
  assert.ok(explicit, 'the explicit write survives the concurrent capture');
  assert.equal(explicit.pinned, true, 'the pin survives the concurrent capture');
  assert.equal(explicit.byBasis, 'write');
  const cli = works.find((w) => w.id === topicResource(topic.id, 'cli.txt'))!;
  assert.deepEqual([cli.by, cli.byBasis], [ann.id, 'turn'], 'the CLI file is still attributed to the turn');
  const book = JSON.parse(readFileSync(join(topic.dir, 'works.json'), 'utf8')) as { pinned: string[]; files: Record<string, { created?: { basis: string } }> };
  assert.ok(book.pinned.includes(topicResource(topic.id, 'explicit.md')), 'the pin is in the final book');
  assert.equal(book.files[topicResource(topic.id, 'explicit.md')]?.created?.basis, 'write', 'the explicit attribution is not overwritten');
  await t.close();
});

test('consumers relocate exact moved pairs only, and one aggregated root update reaches annotations as availability', async () => {
  const { plugin } = observed();
  const t = await testHost(undefined, [plugin]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Annotated deliverables' });
  const entry = t.host.runtime.get('entry');
  const folder = join(topic.dir, 'artifacts');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'a.txt'), 'a');
  writeFileSync(join(folder, 'b.txt'), 'b');
  writeFileSync(join(folder, 'other.txt'), 'unrelated document');

  /* Real annotations on real artifacts: one batch turn must publish the topic's availability once. */
  const pushed: unknown[] = [];
  const off = t.watchPush('annotations.changed', (change) => pushed.push(change));
  const aResource = topicResource(topic.id, 'a.txt');
  const otherResource = topicResource(topic.id, 'other.txt');
  const aCard = await entry.invoke('annotations.create', { id: topic.id, resource: aResource, body: 'note on a' }) as { id: string; resource: string };
  const otherCard = await entry.invoke('annotations.create', { id: topic.id, resource: otherResource, body: 'note on other' }) as { id: string; resource: string };
  assert.equal(aCard.resource, aResource);

  pushed.length = 0;
  await cliTurn(t, topic.id, ann.id, 'ann', () => {
    writeFileSync(join(folder, 'x1.txt'), 'x1');
    writeFileSync(join(folder, 'x2.txt'), 'x2');
    writeFileSync(join(folder, 'x3.txt'), 'x3');
  });
  await entry.invoke('works.list', { id: topic.id, scope: 'own' });
  assert.ok(pushed.some((change) => (change as { topicId?: string }).topicId === topic.id),
    'the aggregated invalidation refreshes annotations availability for the topic');

  /* Two files moving into a subdirectory are exact pairs: the unrelated annotation never follows them. */
  await cliTurn(t, topic.id, ann.id, 'ann', () => {
    mkdirSync(join(folder, 'sub'), { recursive: true });
    renameSync(join(folder, 'a.txt'), join(folder, 'sub', 'a.txt'));
    renameSync(join(folder, 'b.txt'), join(folder, 'sub', 'b.txt'));
  });
  await entry.invoke('works.list', { id: topic.id, scope: 'own' });
  const aAfter = await entry.invoke('annotations.read', { id: topic.id, annotationId: aCard.id }) as { resource: string };
  const otherAfter = await entry.invoke('annotations.read', { id: topic.id, annotationId: otherCard.id }) as { resource: string };
  assert.equal(aAfter.resource, topicResource(topic.id, 'sub/a.txt'), 'the moved file keeps its annotation at its new address');
  assert.equal(otherAfter.resource, otherResource, 'an unrelated annotation is never relocated by sibling moves');
  off();
  await t.close();
});
