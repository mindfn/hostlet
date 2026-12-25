import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import JSZip from 'jszip';
import { refResource, topicPathResource, topicResource } from '../src/core/resource.ts';
import type { ResourceChange, ResourceRef } from '../src/core/resource.ts';
import type { Member } from '../src/core/types.ts';
import { testDirectory, testHost } from './helpers.ts';

function documentApi(url: string, topicId: string) {
  const base = url + '/api/topics/' + topicId;
  const query = (resource: ResourceRef) => '?' + new URLSearchParams({ resource });
  return {
    read: (resource: ResourceRef) => fetch(base + '/files/edit' + query(resource)),
    view: (resource: ResourceRef) => fetch(base + '/works/resource' + query(resource)).then((response) => response.json()),
    save: (input: object) => fetch(base + '/files/edit', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
    }),
  };
}

test('closing a reader flushes the last observed scroll instead of saving the reflow during teardown', () => {
  const window = new EventTarget(), records = new Map<string, string>();
  const rect = { left: 0, right: 600, top: 0, bottom: 800 };
  const root = { children: [], getBoundingClientRect: () => rect };
  const scroll = Object.assign(new EventTarget(), { clientHeight: 800, scrollTop: 0, getBoundingClientRect: () => rect });
  const code = readFileSync(new URL('../src/plugins/works/web/reading-position.js', import.meta.url), 'utf8')
    .replace(/^import .*\r?\n/, '').replace('export function', 'function');
  const keep = runInNewContext(code + '\nkeepReadingPosition', {
    window, document: {}, setTimeout, clearTimeout, readingPoint: () => undefined,
    localStorage: { setItem: (key: string, value: string) => records.set(key, value) },
  });
  keep(scroll, () => ({ resource: 'res:topic/top_here/artifacts/notes.md', mode: 'rendered', root }), false);
  const position = () => [...records.values()].map(value => JSON.parse(value).top);
  scroll.scrollTop = 1843;
  scroll.dispatchEvent(new Event('scroll'));
  scroll.dispatchEvent(new Event('scrollend'));
  assert.deepEqual(position(), [1843]);
  scroll.scrollTop = 1799; // expanded layout of an iframe being detached
  window.dispatchEvent(new Event('pagehide'));
  assert.deepEqual(position(), [1843]);
  scroll.scrollTop = 2025;
  scroll.dispatchEvent(new Event('scroll'));
  scroll.scrollTop = 1981;
  window.dispatchEvent(new Event('pagehide'));
  assert.deepEqual(position(), [2025]);
});

test('file and directory moves relocate closed and memory-only drafts by canonical resource', () => {
  const records = new Map<string, string>();
  const sessionStorage = {
    get length() { return records.size; },
    key: (index: number) => [...records.keys()][index] ?? null,
    getItem: (key: string) => records.get(key) ?? null,
    setItem(key: string, value: string) {
      if (value.includes('memory only')) throw new DOMException('Storage full', 'QuotaExceededError');
      records.set(key, value);
    },
    removeItem: (key: string) => records.delete(key),
  };
  type Draft = { text: string; revision: string };
  type DocumentDraft = { read(): Draft | null; write(draft: Draft): boolean; persisted(): boolean };
  const script = readFileSync(new URL('../console/app/document-drafts.js', import.meta.url), 'utf8');
  const create = runInNewContext(script + '\ndocumentDraftStore') as (owner: { sessionStorage: typeof sessionStorage }) => {
    forDocument(topic: string, resource: string): DocumentDraft;
    move(change: ResourceChange): void;
  };
  const address = (path: string) => refResource('ref_project', path);
  const original = address('入库/样例 #.md'), renamed = address('入库/已改名.md');
  const closed = create({ sessionStorage });
  closed.forDocument('top_parent', original).write({ text: 'closed', revision: 'on-disk revision' });
  closed.forDocument('top_child', original).write({ text: 'inherited view', revision: 'on-disk revision' });
  const current = create({ sessionStorage });
  const nested = address('入库/子目录/内稿.md');
  const neighbor = address('入库旁/笔记.md');
  assert.equal(current.forDocument('top_parent', nested).write({ text: 'memory only', revision: 'nested revision' }), false);
  current.forDocument('top_parent', neighbor).write({ text: 'neighbor', revision: 'neighbor revision' });
  current.move({ kind: 'moved', topicId: 'top_parent', resource: original, nextResource: renamed });
  assert.equal(current.forDocument('top_parent', original).read(), null);
  assert.equal(current.forDocument('top_child', original).read(), null);
  assert.equal(current.forDocument('top_parent', renamed).read()?.text, 'closed');
  assert.equal(current.forDocument('top_child', renamed).read()?.text, 'inherited view');

  current.move({ kind: 'moved', topicId: 'top_parent', resource: address('入库'), nextResource: address('归档 编校') });
  assert.equal(current.forDocument('top_parent', renamed).read(), null);
  assert.equal(current.forDocument('top_parent', nested).read(), null);
  const moved = current.forDocument('top_parent', address('归档 编校/已改名.md'));
  const movedNested = current.forDocument('top_parent', address('归档 编校/子目录/内稿.md'));
  assert.equal(moved.read()?.revision, 'on-disk revision');
  assert.equal(moved.persisted(), true);
  assert.equal(movedNested.read()?.text, 'memory only');
  assert.equal(movedNested.persisted(), false);
  assert.equal(current.forDocument('top_parent', neighbor).read()?.text, 'neighbor');
  const reopened = create({ sessionStorage });
  assert.equal(reopened.forDocument('top_parent', address('归档 编校/已改名.md')).read()?.text, 'closed');
  assert.equal(reopened.forDocument('top_parent', renamed).read(), null);
});

test('a long Markdown source saves in full and concurrent saves cannot overwrite the first edit', async () => {
  const changes: ResourceChange[] = [];
  const t = await testHost(undefined, [{
    name: 'edit-observer',
    start(ctx) { ctx.on('resource.changed', (change) => changes.push(change)); },
  }]);
  const topic = t.topics.create({ title: 'Long Markdown' });
  const path = join(topic.dir, 'artifacts', 'notes.md'), resource = topicResource(topic.id, 'notes.md');
  const original = '# Original\r\n\r\n' + 'body '.repeat(82_000) + '\r\n\r\nFinal line.\r\n';
  writeFileSync(path, '\uFEFF' + original);
  const api = documentApi(t.host.url, topic.id);
  const preview = await fetch(t.host.url + '/api/topics/' + topic.id + '/file?path=artifacts/notes.md').then((r) => r.json());
  assert.equal(preview.truncated, true);
  const { text, revision } = await api.read(resource).then((r) => r.json());
  assert.equal(text, original);
  const edits = ['Draft A', 'Draft B'].map((title) => text.replace('Original', title).replaceAll('\r\n', '\n'));
  const saves = await Promise.all(edits.map((text) => api.save({ resource, revision, text })));
  assert.deepEqual(saves.map((r) => r.status).sort(), [200, 409]);
  const winner = edits[saves.findIndex((r) => r.ok)]!;
  assert.equal(readFileSync(path, 'utf8'), '\uFEFF' + winner.replaceAll('\n', '\r\n'));
  assert.deepEqual(changes, [{ topicId: topic.id, resource, kind: 'updated' }]);
  const works = await fetch(t.host.url + '/api/topics/' + topic.id + '/works?scope=own').then((r) => r.json());
  assert.deepEqual([works[0].resource, works[0].updatedBy, works[0].updatedByBasis], [resource, 'owner', 'write']);
  const current = await api.read(resource).then((r) => r.json());
  writeFileSync(path, '# Independently updated');
  assert.equal((await api.save({ resource, revision: current.revision, text: winner })).status, 409);
  assert.equal(readFileSync(path, 'utf8'), '# Independently updated');
  await t.close();
});

test('a mounted Word document retains every other package entry and changes only selected text in the main part', async () => {
  const t = await testHost(), project = testDirectory('word-project-');
  const topic = t.topics.create({ title: 'Word project', refs: [{ path: project }] });
  const ref = t.topics.refsOf(topic.id)[0]!;
  const resource = refResource(ref.refId, 'sample.docx'), path = join(project, 'sample.docx');
  const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const rels = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const opening = `<w:document xmlns:w="${word}" xmlns:r="${office}">\r\n<w:body>\r\n`;
  const styled = '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:rPr><w:b/><w:color w:val="005555"/></w:rPr><w:t>🙂 Original &amp; text</w:t></w:r><w:r><w:t>Same</w:t></w:r></w:p>\r\n';
  const table = '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Same</w:t></w:r></w:p></w:tc></w:tr></w:tbl>\r\n';
  const document = opening + styled + table + '<w:p/></w:body></w:document>';
  const zip = new JSZip();
  const entries = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': `<Relationships xmlns="${rels}"><Relationship Id="doc" Type="${office}/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/document.xml': document,
    'word/styles.xml': `<w:styles xmlns:w="${word}"><w:style w:type="paragraph" w:styleId="Heading1"/></w:styles>`,
    'word/_rels/document.xml.rels': `<Relationships xmlns="${rels}"><Relationship Id="image" Type="${office}/image" Target="media/sample.png"/></Relationships>`,
    'word/media/sample.png': Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADElEQVQIHWP4z8DwHwAFgAI/8wWqVQAAAABJRU5ErkJggg==', 'base64'),
  };
  for (const [name, bytes] of Object.entries(entries)) zip.file(name, bytes, { createFolders: false });
  writeFileSync(path, await zip.generateAsync({ type: 'nodebuffer' }));
  const api = documentApi(t.host.url, topic.id);
  const view = await api.view(resource);
  const preview = await fetch(t.host.url + '/api/topics/' + topic.id + '/file?' + new URLSearchParams({ resource })).then((r) => r.json());
  assert.equal(preview.viewer, view.open.url);
  assert.equal(view.capabilities.editable, true);
  const { paragraphs, revision } = await api.read(resource).then((r) => r.json());
  assert.deepEqual(paragraphs, [
    { table: false, runs: [{ index: 0, text: '🙂 Original & text' }, { index: 1, text: 'Same' }] },
    { table: true, runs: [{ index: 2, text: 'Same' }] },
    { table: false, runs: [{ index: 3, text: '' }] },
  ]);
  assert.equal((await api.save({ resource, revision, runs: [
    { index: 0, text: ' 🙂 Updated & <text> ' }, { index: 2, text: 'Updated cell' }, { index: 3, text: 'New text' },
  ] })).status, 200);
  const saved = await JSZip.loadAsync(readFileSync(path));
  assert.deepEqual(Object.keys(saved.files).sort(), Object.keys(entries).sort());
  for (const [name, bytes] of Object.entries(entries)) {
    if (name === 'word/document.xml') continue;
    assert.deepEqual(await saved.file(name)!.async('nodebuffer'), Buffer.from(bytes));
  }
  assert.equal(await saved.file('word/document.xml')!.async('string'), opening +
    styled.replace('<w:t>🙂 Original &amp; text</w:t>', '<w:t xml:space="preserve"> 🙂 Updated &amp; &lt;text&gt; </w:t>') +
    table.replace('>Same<', '>Updated cell<') + '<w:p><w:r><w:t xml:space="preserve">New text</w:t></w:r></w:p></w:body></w:document>');
  assert.equal((await api.save({ resource, revision, runs: [{ index: 2, text: 'Stale edit' }] })).status, 409);
  await t.close();
});

test('archived, shared, internal and unsupported resources stay read-only', async () => {
  const t = await testHost();
  const source = t.topics.create({ title: 'Original topic' });
  const reader = t.topics.create({ title: 'Shared reader', refs: [{ topicId: source.id }, { path: t.home }] });
  const topicFile = topicResource(source.id, 'shared.md');
  const sourceApi = documentApi(t.host.url, source.id), readerApi = documentApi(t.host.url, reader.id);
  writeFileSync(join(source.dir, 'artifacts', 'shared.md'), '# Shared original');
  writeFileSync(join(source.dir, 'artifacts', 'paper.pdf'), '%PDF-1.7');
  writeFileSync(join(t.home, 'internal.md'), '# Host datum');
  const internal = refResource(t.topics.refsOf(reader.id)[0]!.refId, 'internal.md');
  const summary = topicPathResource(reader.id, 'summary.md');
  const pdf = topicResource(source.id, 'paper.pdf');
  const revision = (await sourceApi.read(topicFile).then((r) => r.json())).revision;
  for (const [api, resource, status] of [
    [readerApi, topicFile, 403], [readerApi, internal, 403], [readerApi, summary, 403], [sourceApi, pdf, 415],
  ] as const) {
    assert.equal((await api.view(resource)).capabilities.editable, false);
    assert.equal((await api.read(resource)).status, status);
    assert.equal((await api.save({ resource, revision, text: 'Overwrite' })).status, status);
  }
  t.topics.archive(source.id);
  assert.equal((await sourceApi.view(topicFile)).capabilities.editable, false);
  assert.equal((await sourceApi.read(topicFile)).status, 409);
  assert.equal((await sourceApi.save({ resource: topicFile, revision, text: 'Overwrite' })).status, 409);
  assert.equal(readFileSync(join(source.dir, 'artifacts', 'shared.md'), 'utf8'), '# Shared original');
  assert.equal(readFileSync(join(t.home, 'internal.md'), 'utf8'), '# Host datum');
  await t.close();
});

test('an agent writes an artifact by the version it read, so nobody\'s change is lost', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const entry = t.host.runtime.get('entry');
  const topic = t.topics.create({ title: 'Report' }), folder = join(topic.dir, 'artifacts');
  const [ann, bob] = ['Ann', 'Bob'].map((name) => t.members.save({ name, handle: name.toLowerCase(), adapter: 'echo' })) as [Member, Member];
  type Written = { resource: ResourceRef; revision: string };
  const write = (content: string, revision?: string, path = 'plan/draft.md') =>
    entry.invoke('works.write', { path, content, ...(revision === undefined ? {} : { revision }) }, { member: ann, topicId: topic.id }) as Promise<Written>;
  const text = () => readFileSync(join(folder, 'plan', 'draft.md'), 'utf8');

  await assert.rejects(write('late', 'a-version', 'gone/none.md'), { status: 409 });
  assert.equal(existsSync(join(folder, 'gone')), false, 'nothing is made for a write that is refused');
  // Two that both believe it is new: one of them makes it.
  const both = await Promise.allSettled([write('# One', ''), write('# Two', '')]);
  assert.deepEqual(both.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
  const { resource, revision } = (both.find((one) => one.status === 'fulfilled') as PromiseFulfilledResult<Written>).value;

  const read = await entry.invoke('files.edit', { resource }, { member: bob, topicId: topic.id }) as { text: string; revision: string };
  assert.deepEqual([read.text, read.revision], [text(), revision]);
  const next = await write('# Three', revision);
  assert.notEqual(next.revision, revision);
  await assert.rejects(write('# Lost', revision), (error: Error & { status: number }) => error.status === 409 && /files\.edit/.test(error.message));
  assert.equal(text(), '# Three');
  const raced = await Promise.allSettled([write('# Four', next.revision), write('# Five', next.revision)]);
  assert.equal(raced.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.equal(text(), raced[0]!.status === 'fulfilled' ? '# Four' : '# Five');

  // Without a version it goes on as before, and the page's own editor sees that.
  await write('# Six');
  const stale = await documentApi(t.host.url, topic.id).save({ resource, revision: next.revision, text: '# From the page' });
  assert.equal(stale.status, 409);
  assert.equal(text(), '# Six');
  assert.match(await entry.say('works.write', { path: 'plan/draft.md', content: '# Seven' }, { member: ann, topicId: topic.id }) as string, /plan\/draft\.md.*版本 [0-9a-f]{64}/);
  assert.deepEqual(readdirSync(join(folder, 'plan')), ['draft.md'], 'no staged file stays behind');
});

test('an agent reads the text of its own topic\'s files alone', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const entry = t.host.runtime.get('entry');
  const mine = t.topics.create({ title: 'Mine' }), other = t.topics.create({ title: 'Private' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  for (const topic of [mine, other]) writeFileSync(join(topic.dir, 'artifacts', 'a.md'), topic.title);
  const as = (op: string, args: object) => entry.say(op, args, { member: ann, topicId: mine.id });
  const own = topicResource(mine.id, 'a.md'), theirs = topicResource(other.id, 'a.md');
  for (const op of ['files.edit', 'files.read']) {
    assert.match(String(await as(op, { resource: own })), /Mine/, op);
    await assert.rejects(as(op, { id: other.id, resource: theirs }), op);
    await assert.rejects(as(op, { resource: theirs }), op);
  }
  assert.match(String(await as('files.roots', {})), new RegExp(`"dir": ?${JSON.stringify(mine.dir)}`));
  assert.match(String(await as('files.list', { dir: 'artifacts' })), /a\.md/);
  for (const [op, args] of [['files.roots', {}], ['files.list', { dir: 'artifacts' }]] as const) await assert.rejects(as(op, { id: other.id, ...args }), op);
  const { revision } = await entry.invoke('files.edit', { id: other.id, resource: theirs }) as { revision: string };
  for (const args of [{ id: other.id, resource: theirs }, { resource: theirs }]) await assert.rejects(as('files.save', { ...args, revision, text: 'taken' }));
  assert.equal(readFileSync(join(other.dir, 'artifacts', 'a.md'), 'utf8'), 'Private');
});

test('what somebody from outside changed is listed under their name, marked as from outside', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const entry = t.host.runtime.get('entry');
  const topic = t.topics.create({ title: 'Shared' });
  await t.host.runtime.load({ name: 'chat', start(plugin) {
    plugin.get('members').register(plugin, { namespace: 'bo', name: 'Bo', handle: 'bo', persona: true, receive() {} });
  } });
  const bo = t.members.get('chat:bo') as Member;
  writeFileSync(join(topic.dir, 'artifacts', 'a.md'), 'one');
  const resource = topicResource(topic.id, 'a.md'), caller = { member: bo, topicId: topic.id };
  const { revision } = await entry.invoke('files.edit', { resource }, caller) as { revision: string };
  await entry.invoke('files.save', { resource, revision, text: 'two' }, caller);
  assert.equal(readFileSync(join(topic.dir, 'artifacts', 'a.md'), 'utf8'), 'two');
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  assert.match(String(await entry.say('works.list', { scope: 'own' }, { member: ann, topicId: topic.id })), /最近修改者 Bo（外部）/);
});
