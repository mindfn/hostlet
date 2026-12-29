import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
// @ts-expect-error plain ESM browser module without declaration file
import { watchList } from '../src/plugins/annotations/console/watch.mjs';
import type { Ctx, Plugin } from '../src/runtime/runtime.ts';
import { topicResource } from '../src/core/resource.ts';
import { runSessionMcp, testHost } from './helpers.ts';

test('a plugin hears of every change to the annotations of a topic, and an agent reads who wrote them', async (ctx) => {
  const heard: string[] = [];
  let watch: (() => void) | undefined;
  let outsider = '';
  const plugin: Plugin = { name: 'far', start(started: Ctx) {
    started.on('annotations.changed', ({ topicId }) => { heard.push(topicId); watch?.(); });
    outsider = started.get('members').register(started, { namespace: 'person', name: 'Bo', handle: 'bo', persona: true }).id;
  } };
  const t = await testHost(undefined, [plugin]);
  ctx.after(() => t.close());
  const topic = t.topics.create({ title: 'Annotated' }), other = t.topics.create({ title: 'Other' }), entry = t.host.runtime.get('entry');
  const dir = join(topic.dir, 'artifacts');
  mkdirSync(dir, { recursive: true });
  for (const name of ['a.md', 'b.md']) writeFileSync(join(dir, name), 'hello world\n');
  const resource = topicResource(topic.id, 'a.md'), agent = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const run = async (name: string, args: object, member?: string) => {
    heard.length = 0;
    const result = await entry.invoke(`annotations.${name}`, { ...args, ...(member ? {} : { id: topic.id }) }, member ? { member: t.members.get(member)!, topicId: topic.id } : undefined) as { id: string; entries: { id: string }[] };
    assert.deepEqual([...new Set(heard)], [topic.id], name);
    return result;
  };
  const card = await run('create', { resource, kind: 'review', locator: { text: 'hello' }, body: 'by the owner' });
  const next = await run('append', { annotationId: card.id, body: 'by Bo' }, outsider);
  await run('edit_entry', { annotationId: card.id, entryId: next.entries[1]!.id, body: 'by Ann' }, agent.id);
  await run('decide', { annotationId: card.id, outcome: 'accepted' });

  const { url, headers } = (await runSessionMcp(t.host.runtime, { topicId: topic.id, member: agent })).find(({ name }) => name === 'hostlet')!;
  const told = await (await fetch(url!, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'host_invoke', arguments: { name: 'annotations.read', args: { annotationId: card.id } } } }),
  })).json() as { result: { content: { text: string }[] } };
  const read = JSON.parse(told.result.content[0]!.text), [owner, bo] = [t.members.owner().name, 'Bo（外部）'];
  assert.deepEqual([read.entries.map(({ by, editedBy, history }: any) => [by, editedBy, history?.map((one: any) => one.by)]), read.decision.by], [[[owner, undefined, undefined], [bo, 'Ann', [bo]]], owner]);

  // Where the file is has changed by the time it is told, or that it is gone.
  const resources: string[] = [];
  watch = () => { resources.push(...(JSON.parse(readFileSync(join(topic.dir, 'annotations.json'), 'utf8')) as { resource: string }[]).map((one) => one.resource)); };
  heard.length = 0;
  await entry.invoke('files.rename', { id: topic.id, path: join(dir, 'a.md'), name: 'c.md' });
  assert.deepEqual([[...new Set(heard)], [...new Set(resources)]], [[topic.id], [topicResource(topic.id, 'c.md')]]);
  watch = undefined;
  heard.length = 0;
  await entry.invoke('files.remove', { id: topic.id, path: join(dir, 'c.md') });
  assert.deepEqual([...new Set(heard)], [topic.id]);
  await run('remove', { annotationId: card.id });
  assert.ok(!heard.includes(other.id));
});

test('annotations kept on another host are read again when it says so, and those of this one are not among them', async () => {
  const card = (id: string, topicId: string) => ({ id, topicId, resource: 'res:1', entries: [{ id: `e_${id}`, by: 'owner', body: id, at: 1 }] });
  const listeners = new Set<(change: unknown) => void>(), shown: Record<string, string[]> = {}, kept: Record<string, object[]> = {}, { signal } = new AbortController();
  const watching = async (name: string, options: object, own: object) => {
    kept[name] = [own];
    await watchList({ list: async () => kept[name] }, {
      signal, listen: (event: string, fn: (change: unknown) => void) => { if (event === 'annotations') listeners.add(fn); },
      apply(rows: { id: string }[]) { shown[name] = rows.map(({ id }) => id); }, error(error: Error) { throw error; }, ...options,
    })();
  };
  await watching('here', { topicId: 'top_here', filters: () => ({ scope: 'all' }) }, card('mine', 'top_here'));
  await watching('there', { topicId: 'top_far', scope: 'top_far', filters: () => ({ scope: 'topic' }) }, card('theirs', 'top_far'));
  const push = async (change: object) => { for (const fn of listeners) fn(change); await new Promise(setImmediate); return shown; };
  kept.there = [card('next', 'top_far')];
  assert.deepEqual(await push({ op: 'stale', topic: 'top_other' }), { here: ['mine'], there: ['theirs'] });
  assert.deepEqual(await push({ op: 'upsert', items: [card('new', 'top_far')] }), { here: ['mine', 'new'], there: ['theirs'] });
  assert.deepEqual(await push({ op: 'stale', topic: 'top_far' }), { here: ['mine', 'new'], there: ['next'] });
});
