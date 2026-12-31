import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { topicOwnership } from '../src/core/topics.ts';
import type { TopicOptionGroup } from '../src/sdk/index.ts';
import { testDirectory, testHost } from './helpers.ts';

const editor: TopicOptionGroup = {
  fields: [
    { key: 'mode', kind: 'select', ownerOnly: true },
    { key: 'scale', kind: 'number', minimum: 1, maximum: 5 },
  ],
  when: (topic) => topic.tags.includes('enabled'),
  resolve: (topic) => ({ mode: {
    options: (topic.members ?? []).map((value) => ({ value, label: value })),
  } }),
};

test('topic options resolve a draft and commit once without leaking into the public topic or undo', async (suite) => {
  const t = await testHost();
  suite.after(() => t.close());
  const member = t.members.save({ name: 'One', handle: 'one', adapter: 'echo' });
  const { id, dir } = t.topics.create({ title: 'Before', tags: ['enabled'] });
  const other = t.topics.create({ title: 'Other' });
  const entry = t.host.runtime.get('entry');
  const { access } = topicOwnership(t.topics).declareOptions('sample', editor);
  const update = (args: Record<string, unknown>) => entry.invoke('topics.update', { id, ...args });
  const options = { sample: { mode: member.id, scale: 2 } };
  const edit = { title: 'After', members: [member.id], options, optionVersions: { sample: 0 } };
  const form = await entry.invoke('topics.options', { id, members: [member.id] }) as { fields: { options: { value: string }[] }[] }[];
  assert.equal(form[0]!.fields[0]!.options[0]!.value, member.id);
  assert.deepEqual(await entry.invoke('topics.options', { id: other.id }), []);
  assert.deepEqual(t.topics.get(id)?.members, undefined);
  const caller = { member, topicId: id };
  for (const mode of [null, member.id]) {
    await assert.rejects(entry.invoke('topics.update', { id, ...edit, options: { sample: { mode } } }, caller), { status: 403 });
  }
  await assert.rejects(entry.invoke('topics.options', { id }, caller), { status: 403 });
  const disk = () => readFileSync(join(dir, 'topic.json'), 'utf8');
  const before = disk();
  await assert.rejects(update({ ...edit, members: [] }));
  await assert.rejects(update({ ...edit, options: { sample: { scale: 9 } } }));
  await assert.rejects(update({ ...edit, options: { sample: { bogus: null } } }));
  await assert.rejects(update({ ...edit, optionVersions: {} }), { status: 409 });
  assert.equal(disk(), before);
  assert.equal(t.topics.get(id)?.title, 'Before');
  // Force failure after the staged topic JSON is replaced, before a tree change can be logged.
  const log = join(t.home, 'topics', 'tree-log.jsonl');
  renameSync(log, log + '.bak');
  mkdirSync(log);
  try {
    await assert.rejects(update(edit));
    assert.equal(disk(), before);
    assert.equal(access.read(id).version, 0);
    assert.equal(t.topics.get(id)?.title, 'Before');
  } finally {
    rmdirSync(log);
    renameSync(log + '.bak', log);
  }
  const result = await update(edit);
  const change = t.topics.log(1)[0]!;
  assert.deepEqual(access.read(id), { version: 1, values: options.sample });
  assert.deepEqual(JSON.parse(disk()).options, options);
  assert.deepEqual(access.read(other.id), { version: 0, values: {} });
  for (const value of [result, t.topics.get(id), t.topics.describe(id), t.topics.list(), change, await entry.invoke('topics.get', { id })]) {
    assert.doesNotMatch(JSON.stringify(value), /"optionVersions"|"options":\{"sample"/);
  }
  const pushes: unknown[] = [];
  t.watchPush('topics', (change) => pushes.push(change));
  await update({ options: { sample: { mode: null } }, optionVersions: { sample: 1 } });
  assert.ok(pushes.length);
  assert.doesNotMatch(JSON.stringify(pushes), /"optionVersions"|"options":\{"sample"/);
  assert.equal(t.topics.log(1)[0]?.id, change.id);
  t.topics.undo(change.id, member.id);
  assert.equal(t.topics.get(id)?.title, 'Before');
  assert.deepEqual(access.read(id), { version: 2, values: { scale: 2 } });
  await assert.rejects(update(edit), { status: 409 });
  assert.equal(t.topics.get(id)?.title, 'Before');
});

test('topic options use the same visible fields for previews, user writes and required checks', async (suite) => {
  const t = await testHost();
  suite.after(() => t.close());
  const { id, dir } = t.topics.create({ title: 'Options' });
  const member = t.members.save({ name: 'One', handle: 'one', adapter: 'echo' });
  const entry = t.host.runtime.get('entry');
  const { access } = topicOwnership(t.topics).declareOptions('sample', {
    fields: [
      { key: 'common', kind: 'string' },
      { key: 'extra', kind: 'boolean', required: true },
      { key: 'reason', kind: 'string', requiredWhen: { key: 'extra', value: true } },
      { key: 'internal', kind: 'string', hidden: true },
    ],
    resolve: topic => ({
      common: { hidden: topic.tags.includes('off') },
      extra: { hidden: !topic.tags.includes('extended') },
      reason: { hidden: topic.tags.includes('off') },
      internal: { hidden: false },
    }),
  });
  const preview = async (tags: string[]) => {
    const groups = await entry.invoke('topics.options', { id, tags }) as { fields: { key: string }[] }[];
    return groups.map(group => group.fields.map(field => field.key));
  };
  const edit = (values: object, version: number, tags: string[] = []) =>
    ({ id, tags, options: { sample: values }, optionVersions: { sample: version } });
  assert.deepEqual(await preview([]), [['common', 'reason']]);
  assert.deepEqual(await preview(['extended']), [['common', 'extra', 'reason']]);
  assert.deepEqual(await preview(['off']), []);
  await entry.invoke('topics.update', edit({ common: 'A' }, 0));
  await assert.rejects(entry.invoke('topics.update', edit({ common: 'B' }, 1, ['extended'])), /extra 必填/);
  await assert.rejects(entry.invoke('topics.update', edit({ extra: true }, 1, ['extended'])), /reason 必填/);
  await entry.invoke('topics.update', edit({ extra: true, reason: 'yes' }, 1, ['extended']));
  const disk = () => readFileSync(join(dir, 'topic.json'), 'utf8');
  const before = disk();
  for (const caller of [undefined, { member, topicId: id }]) {
    for (const hidden of [{ extra: false }, { extra: null }, { internal: 'unhide' }]) {
      await assert.rejects(entry.invoke('topics.update', edit({ common: 'B', ...hidden }, 2), caller), { status: 400 });
    }
  }
  assert.equal(disk(), before, 'a hidden write rejects the whole edit including the tag change');
  await entry.invoke('topics.update', edit({ reason: null }, 2));
  assert.deepEqual(access.read(id), { values: { common: 'A', extra: true }, version: 3 });
  access.patch(id, { common: 'B', extra: null }, 3);
  access.patch(id, { extra: true }, 4);
  access.patch(id, { extra: null }, 5);
  assert.deepEqual(access.read(id), { values: { common: 'B' }, version: 6 });
  assert.throws(() => access.patch(id, { extra: null }, 5), { status: 409 });
});

test('group isolation, withdrawal, trash cleanup and persisted invalidation of stale drafts', async (suite) => {
  const t = await testHost();
  suite.after(() => t.close());
  const { id } = t.topics.create({ title: 'Settings', tags: ['enabled'] });
  const owner = topicOwnership(t.topics);
  const first = owner.declareOptions('one', editor);
  const second = owner.declareOptions('two', editor);
  assert.throws(() => owner.declareOptions('bad', { fields: [{ key: 'key', kind: 'secret' }] }));
  assert.throws(() => owner.declareOptions('bad', { fields: [{ key: 'rows', kind: 'records', recordFields: [{ key: 'key', kind: 'secret' }] }] }));
  assert.throws(() => owner.declareOptions('bad', { fields: [{ key: 'mode', kind: 'select' }] }));
  assert.throws(() => owner.declareOptions('bad', {
    fields: [{ key: 'rows', kind: 'records', recordFields: [{ key: 'limit', kind: 'number', ownerOnly: true }] }],
  }));
  first.access.patch(id, { scale: 3 }, 0);
  second.access.patch(id, { scale: 4 }, 0);
  const copy = first.access.read(id);
  copy.values.scale = 0;
  assert.equal(first.access.read(id).values.scale, 3);
  first.dispose();
  assert.throws(() => first.access.patch(id, { scale: null }, 1), { status: 409 });
  const again = owner.declareOptions('one', editor).access;
  assert.equal(again.read(id).values.scale, 3);
  t.topics.archive(id);
  assert.throws(() => again.patch(id, { scale: 5 }, 1), { status: 409 });
  again.patch(id, { scale: null }, 1);
  t.topics.unarchive(id);
  t.topics.remove(id);
  again.patch(id, { scale: null }, 2);
  t.topics.restore(id);
  await t.close(true);
  const next = await testHost(t.home);
  suite.after(() => next.close());
  const restored = topicOwnership(next.topics).declareOptions('one', editor).access;
  assert.deepEqual(restored.read(id), { values: {}, version: 3 });
  assert.throws(() => restored.patch(id, { scale: 5 }, 1), { status: 409 });
  assert.deepEqual(topicOwnership(next.topics).declareOptions('two', editor).access.read(id), { values: { scale: 4 }, version: 1 });
  next.topics.remove(id);
  next.topics.purge(id);
  next.topics.create({ id, title: 'New', tags: ['enabled'] });
  assert.deepEqual(restored.read(id), { values: {}, version: 0 });
});

test('an unmodified console can edit the schema of a plugin without a UI or HTTP operation', async (suite) => {
  const t = await testHost();
  suite.after(() => t.close());
  const path = testDirectory('plain-form-');
  writeFileSync(join(path, 'plugin.yaml'), 'pluginId: plain-form\n');
  writeFileSync(join(path, 'index.mjs'), `export default (_home, ext) => ({
    name: ext.id, start() {
      ext.topicOptions({ fields: [{ key: 'units', kind: 'number', default: 2 }] });
    },
  });`);
  const parent = t.topics.create({ title: 'Parent' });
  const { id } = t.topics.create({ title: 'Child', parentId: parent.id });
  const request = (route: string, body: object, method = 'POST') => fetch(t.host.url + '/api/' + route, {
    method, headers: { 'content-type': 'application/json', Origin: t.host.url }, body: JSON.stringify(body),
  });
  const form = async (args = {}) => {
    const res = await request('topics/' + id + '/options', args);
    assert.equal(res.status, 200);
    return await res.json() as { plugin: string; version: number; fields: { value: unknown }[] }[];
  };
  const edit = { options: { 'plain-form': { units: 5 } }, optionVersions: { 'plain-form': 0 } };
  assert.equal((await request('plugins/install', { source: { kind: 'local-directory', path } })).status, 200);
  assert.equal((await form())[0]?.fields[0]?.value, 2);
  t.topics.update(parent.id, { caps: { 'plugin:plain-form': false } });
  assert.deepEqual(await form(), []);
  assert.equal((await request('topics/' + id, edit, 'PATCH')).status, 409);
  assert.equal((await form({ parentId: null }))[0]?.plugin, 'plain-form');
  assert.equal((await request('topics/' + id, { parentId: null, ...edit }, 'PATCH')).status, 200);
  assert.equal((await request('plugins/plain-form/reload', {})).status, 200);
  const [group] = await form();
  assert.equal(group?.version, 1);
  assert.equal(group?.fields[0]?.value, 5);
  await t.host.runtime.unload('plain-form');
  assert.deepEqual(await form(), []);
  assert.equal((await request('topics/' + id, edit, 'PATCH')).status, 400);
});
