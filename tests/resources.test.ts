import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { Work } from 'hostlet/sdk';
import { parseResource, refResource, topicPathResource, topicResource, workResource } from '../src/core/resource.ts';
import type { ResourceChange } from '../src/core/resource.ts';
import type { Locator } from '../src/core/resource.ts';
import { mention, testDirectory, testHost, until } from './helpers.ts';

test('HTML preview serves a sandboxed bridge for the canonical file and keeps source and other bytes intact', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const project = testDirectory('hostlet-preview-');
  const topic = t.topics.create({ title: 'Preview', refs: [{ path: project }] });
  const refId = t.topics.refsOf(topic.id)[0]!.refId;
  const directory = 'site/演示 #1';
  mkdirSync(join(project, directory), { recursive: true });
  const original = '<!doctype html><p>One term, another term.</p>';
  const index = join(project, directory, 'index.html');
  writeFileSync(index, original);
  writeFileSync(join(topic.dir, 'artifacts', 'demo.htm'), original);
  writeFileSync(join(project, directory, 'style.css'), 'p { color: blue; }');
  const base = t.host.url;
  const dirUrl = '/p/' + topic.id + '/' + refId + '/site/' + encodeURIComponent('演示 #1') + '/';
  const topicUrl = '/p/' + topic.id + '/0/artifacts/demo.htm';
  for (const [url, resource, title] of [[dirUrl, refResource(refId, directory + '/index.html'), 'index.html'],
    [topicUrl, topicResource(topic.id, 'demo.htm'), 'demo.htm']] as const) {
    const res = await fetch(base + url);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-security-policy'), 'sandbox allow-scripts allow-forms allow-downloads');
    const body = await res.text();
    assert(body.startsWith(original + '\n<script>'));
    const ticket = /connectPreview\("([\w.-]+)"\);/.exec(body)?.[1];
    assert(ticket);
    const query = base + '/api/topics/' + topic.id + '/preview-source?ticket=';
    assert.deepEqual(await fetch(query + ticket).then((r) => r.json()), { topicId: topic.id, path: url, title, resource });
    assert.equal((await fetch(query + ticket + 'changed')).status, 400);
    const target = base + '/api/topics/' + topic.id + '/works/resource?resource=' + encodeURIComponent(resource);
    const view = async (locator: Locator) => fetch(target + '&locator=' + encodeURIComponent(JSON.stringify(locator)))
      .then((r) => r.json()) as Promise<{ open: { url: string; inline?: string; previewUrl?: string } }>;
    const previewUrl = url.endsWith('/') ? url + 'index.html' : url;
    const anchor = { text: 'term' };
    const defaultOpen = (await view(anchor)).open;
    assert.equal(defaultOpen.previewUrl, previewUrl);
    assert.match(defaultOpen.url, /^\/works\/view\.html\?/);
    const renderedOpen = (await view({ ...anchor, view: 'preview' })).open;
    assert.equal(renderedOpen.previewUrl, previewUrl);
    assert.match(renderedOpen.url, /^\/works\/view\.html\?/);
    const sourceOpen = (await view({ ...anchor, view: 'source' })).open;
    assert.match(sourceOpen.url, /^\/works\/view\.html\?/);
    assert.equal(sourceOpen.previewUrl, undefined);
    assert.equal((await view({ ...anchor, range: { start: 4, end: 8 } })).open.previewUrl, undefined);
    assert.equal((await view({})).open.previewUrl, undefined);
    const contents = base + '/api/topics/' + topic.id + '/works/content?resource=' + encodeURIComponent(resource);
    assert.equal(await fetch(contents).then((r) => r.text()), original);
  }
  assert.equal(readFileSync(index, 'utf8'), original);
  assert.equal(await fetch(base + dirUrl + 'style.css').then((r) => r.text()), 'p { color: blue; }');
});

test('registered viewers win by priority and unload to the same basic preview on both entry points', async () => {
  const t = await testHost(undefined, [{
    name: 'custom-viewer',
    start(ctx) {
      ctx.implement('viewer', {
        id: 'mock', match: { exts: ['mockdoc'], kinds: ['file'] }, priority: 10,
        capabilities: { annotatable: true, actions: ['open', 'goto'] },
        open(r, { locator }) {
          return {
            url: '/custom-viewer?resource=' + encodeURIComponent(r.resource), frame: true,
            ...(locator ? { initialUrl: '/custom-viewer?page=' + locator.page } : {}),
          };
        },
      });
      ctx.implement('viewer', {
        id: 'other-mock', match: { exts: ['mockdoc'] }, priority: 2, capabilities: {},
        open: () => ({ url: '/other-viewer', frame: true }),
      });
    },
  }]);
  try {
    const topic = t.topics.create({ title: 'Viewer registry' });
    writeFileSync(join(topic.dir, 'artifacts', 'demo.mockdoc'), 'Custom render source');
    const resource = topicResource(topic.id, 'demo.mockdoc');
    const query = new URLSearchParams({ resource });
    const url = '/custom-viewer?resource=' + encodeURIComponent(resource);
    const endpoint = t.host.url + '/api/topics/' + topic.id;
    const read = (path: string) => fetch(endpoint + path).then((res) => res.json());
    const file = () => read('/file?' + query);
    const row = async () => (await read('/works'))[0];
    const resolve = () => read('/works/resource?' + query);
    assert.deepEqual([(await file()).viewer, (await row()).open.url, (await resolve()).open.url], [url, url, url]);
    assert.equal((await resolve()).capabilities.annotatable, true);
    const commands: { op: { locator?: Locator } }[] = [];
    const stop = t.watchPush('works.op', (value) => commands.push(value as (typeof commands)[number]));
    const entry = t.host.runtime.get('entry');
    const act = (event: string) => entry.invoke('works.act', { id: topic.id, resource, event, locator: { page: 3 } });
    await act('goto');
    await assert.rejects(act('play'), /查看器不支持/);
    assert.deepEqual(commands.map(({ op }) => op.locator), [{ page: 3 }]);
    stop();
    await t.host.runtime.disable('custom-viewer');
    assert.equal((await file()).kind, 'text');
    assert.equal((await file()).text, 'Custom render source');
    assert.equal((await resolve()).open.renderer, 'text');
    assert.equal((await row()).open.url, (await resolve()).open.url);
    await t.host.runtime.enable('custom-viewer');
    assert.equal((await file()).viewer, url);
  } finally {
    await t.close();
  }
});

test('resource addresses round-trip all three kinds with canonical path segments', () => {
  const topic = topicResource('top_example', 'docs/报告 #%.md');
  assert.equal(topic, 'res:topic/top_example/artifacts/docs/%E6%8A%A5%E5%91%8A%20%23%25.md');
  assert.deepEqual(parseResource(topic), { kind: 'topic', topicId: 'top_example', path: 'artifacts/docs/报告 #%.md' });
  assert.deepEqual(parseResource(refResource('ref_example', 'project/notes.txt')),
    { kind: 'ref', refId: 'ref_example', path: 'project/notes.txt' });
  assert.deepEqual(parseResource(refResource('ref_example', '')), { kind: 'ref', refId: 'ref_example', path: '' });
  assert.deepEqual(parseResource(workResource('top_example', 'commit:123')),
    { kind: 'work', topicId: 'top_example', workId: 'commit:123' });
  for (const invalid of ['file:files/a.md', 'res:ref/ref_example/../a.md', 'res:ref/ref_example/a%2Fb.md',
    'res:ref/ref_example/%', 'res:ref/ref_example/%61.md', 'res:topic/top_example/artifacts/%2E%2E/a.md', 'res:work/top_example/a/b']) {
    assert.equal(parseResource(invalid), undefined, invalid);
  }
});

test('the file tree, reading and both work pools identify a topic file by its original address', async () => {
  const t = await testHost();
  const source = t.topics.create({ title: 'Author' });
  const child = t.topics.create({ title: 'Inherited', parentId: source.id });
  const linked = t.topics.create({ title: 'Linked', refs: [{ topicId: source.id }] });
  const unrelated = t.topics.create({ title: 'Unrelated' });
  const at = (id: string) => `${t.host.url}/api/topics/${id}`;
  const json = async (path: string) => {
    const response = await fetch(path);
    assert.equal(response.status, 200);
    return response.json();
  };
  const name = 'read.md', path = 'artifacts/' + name;
  const resource = topicResource(source.id, name);
  const entry = t.host.runtime.get('entry');
  const written = await entry.invoke('works.write', { id: source.id, path: name, content: '# Original' }) as Work;
  const registered = await entry.invoke('works.add', { id: source.id, path, title: 'Reading' }) as Work;
  assert.equal(written.resource, resource);
  assert.equal(registered.resource, resource);
  assert.equal((await json(at(source.id) + '/files?dir=artifacts'))[0].resource, resource);
  assert.equal((await json(at(source.id) + '/file?path=' + encodeURIComponent(path))).resource, resource);
  assert.equal((await json(at(source.id) + '/locate?path=' + encodeURIComponent(join(source.dir, path)))).resource, resource);
  assert.deepEqual((await json(at(source.id) + '/works?scope=own')).map((w: Work) => w.resource), [resource]);
  const fileQuery = '/file?' + new URLSearchParams({ resource });
  const locateQuery = '/locate?' + new URLSearchParams({ path: join(source.dir, path) });
  for (const [reader, via] of [[child, 'ancestor'], [linked, 'ref']] as const) {
    const [work] = await json(at(reader.id) + '/works?scope=shared') as Work[];
    assert.deepEqual([work!.id, work!.resource, work!.from?.topicId, work!.from?.via], [resource, resource, source.id, via]);
    assert.equal(await fetch(at(reader.id) + '/works/content?resource=' + encodeURIComponent(resource)).then((res) => res.text()), '# Original');
    const view = await json(at(reader.id) + '/works/resource?resource=' + encodeURIComponent(resource));
    assert.equal(view.url, '/p/' + source.id + '/0/artifacts/read.md');
    const file = await json(at(reader.id) + fileQuery);
    assert.deepEqual([file.resource, file.capabilities.editable, file.viewer], [resource, false, view.open.url]);
    assert.deepEqual(await json(at(reader.id) + locateQuery), { resource });
    await assert.rejects(entry.invoke('works.pin', { id: reader.id, work: resource, on: true }), /共享产物/);
  }
  for (const query of [fileQuery, locateQuery]) assert.equal((await fetch(at(unrelated.id) + query)).status, 404);
  await t.close();
});

test('file navigation sends an unshared original to its owning topic without changing direct read access', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const original = t.topics.create({ title: 'Original' });
  const reader = t.topics.create({ title: 'Reader' });
  const at = `${t.host.url}/api/topics/${reader.id}`;
  for (const path of ['artifacts/report.md', 'tmp/gate.md']) {
    const file = join(original.dir, path), resource = topicPathResource(original.id, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '# Original');
    const lookup = (params: Record<string, string>) => fetch(at + '/works/resource?' + new URLSearchParams(params));
    const targets: Array<Record<string, string>> = [{ path: file }, { resource, sourceTopicId: reader.id }];
    for (const params of targets) {
      const response = await lookup(params);
      assert.equal(response.status, 200);
      const view = await response.json();
      assert.equal(view.topicId, original.id);
      assert.equal(view.resource, resource);
      assert.equal(new URL(view.open.url, t.host.url).searchParams.get('topic'), original.id);
      assert.equal(view.capabilities.editable, path.startsWith('artifacts/'));
    }
    assert.equal((await lookup({ resource })).status, 404);
    assert.equal((await fetch(at + '/file?' + new URLSearchParams({ resource }))).status, 404);
  }
});

test('file tree mutations update disk, registered works and annotations below a renamed folder', async (test) => {
  const changes: ResourceChange[] = [];
  const t = await testHost(undefined, [{
    name: 'tree-observer',
    start(ctx) { ctx.on('resource.changed', (change) => changes.push(change)); },
  }]);
  test.after(() => t.close());
  const topic = t.topics.create({ title: 'Tree actions' });
  const child = t.topics.create({ title: 'Shared reader', parentId: topic.id });
  const files = realpathSync(join(topic.dir, 'artifacts'));
  const url = `${t.host.url}/api/topics/${topic.id}/files`;
  const mutate = async (op: 'mkdir' | 'rename' | 'remove', path: string, name?: string) => {
    const res = op === 'remove' ? await fetch(url + '?' + new URLSearchParams({ path }), { method: 'DELETE' })
      : await fetch(`${url}/${op}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path, name }) });
    assert.equal(res.status, 200, await res.text());
  };
  const entry = t.host.runtime.get('entry');
  const address = (path: string) => topicResource(topic.id, path);
  await mutate('mkdir', files, 'draft');
  const draft = join(files, 'draft');
  assert.ok(existsSync(draft));
  assert.deepEqual(changes.splice(0), [{ topicId: topic.id, kind: 'created', resource: address('draft'), entry: { path: draft } }]);
  await entry.invoke('works.write', { id: topic.id, path: 'draft/a.md', content: '# Review text' });
  await entry.invoke('works.write', { id: topic.id, path: 'draft-other/keep.md', content: '# Keep this' });
  const resource = address('draft/a.md');
  await entry.invoke('works.add', { id: topic.id, path: join(draft, 'a.md'), title: 'Design notes' });
  await entry.invoke('works.pin', { id: topic.id, work: resource, on: true });
  const annot = await entry.invoke('annotations.create', {
    id: child.id, resource, locator: { text: 'Review text' }, body: 'A note that stays with the file',
  }) as { id: string };
  const card = () => entry.invoke('annotations.read', { id: child.id, annotationId: annot.id }) as Promise<{ resource: string; available: boolean }>;
  const own = () => entry.invoke('works.list', { id: topic.id, scope: 'own' }) as Promise<Work[]>;
  changes.length = 0;
  await mutate('rename', join(draft, 'a.md'), '内容 #.md');
  assert.ok(!existsSync(join(draft, 'a.md')));
  const renamed = address('draft/内容 #.md');
  assert.equal((await card()).resource, renamed);
  await mutate('rename', draft, 'review');
  const review = join(files, 'review'), moved = address('review/内容 #.md');
  assert.equal(readFileSync(join(review, '内容 #.md'), 'utf8'), '# Review text');
  assert.ok(!existsSync(draft));
  const work = (await own()).find((item) => item.resource === moved)!;
  assert.deepEqual([work.title, work.pinned, work.byBasis, work.updatedByBasis], ['Design notes', true, 'write', 'write']);
  assert.equal((await card()).resource, moved);
  assert.equal((await card()).available, true);
  assert.deepEqual(changes.splice(0), [
    { topicId: topic.id, kind: 'moved', resource, nextResource: renamed, entry: { path: join(draft, 'a.md'), nextPath: join(draft, '内容 #.md') } },
    { topicId: topic.id, kind: 'moved', resource: address('draft'), nextResource: address('review'), entry: { path: draft, nextPath: review } },
  ]);
  await mutate('remove', review);
  assert.ok(!existsSync(review));
  assert.deepEqual((await own()).map((item) => item.resource), [address('draft-other/keep.md')]);
  assert.equal((await card()).resource, moved);
  assert.equal((await card()).available, false);
  assert.deepEqual(changes, [{ topicId: topic.id, kind: 'deleted', resource: address('review'), entry: { path: review } }]);
});

test('topic resource cleanup rechecks retention and publishes only the files it removes', async (test) => {
  const changes: ResourceChange[] = [];
  const t = await testHost(undefined, [{
    name: 'cleanup-observer',
    start(ctx) { ctx.on('resource.changed', (change) => changes.push(change)); },
  }]);
  test.after(() => t.close());
  const topic = t.topics.create({ title: 'Topic files' });
  const archive = t.topics.create({ title: 'Archived originals' });
  const base = realpathSync.native(topic.dir);
  const entry = t.host.runtime.get('entry');
  const storage = t.host.runtime.get('storage.topicResources');
  const at = `${t.host.url}/api/topics/${topic.id}/files`;
  const address = (path: string) => topicPathResource(topic.id, path);
  const old = new Date(Date.now() - 45 * 86_400_000);
  const write = (path: string, text: string, dir = topic.dir) => {
    const file = join(dir, path);
    writeFileSync(file, text);
    utimesSync(file, old, old);
    return file;
  };
  for (const path of ['artifacts/资料', 'attachments', 'tmp', 'tmp/mounted', 'tmp/recent', 'handoff']) {
    mkdirSync(join(topic.dir, path), { recursive: true });
  }
  write('artifacts/资料/笔记.md', 'Keep the original');
  const pinned = write('artifacts/pinned.md', 'Pinned');
  const rfc = write('artifacts/rfc.md', 'Documents stay with the topic');
  const chart = write('artifacts/chart.png', 'Formal outputs are never scanned');
  const article = write('attachments/article.txt', '中文');
  const reread = write('attachments/reopened.txt', 'Old version');
  const attachment = write('attachments/old.png', 'image');
  const stray = write('stray.log', 'left at the topic root');
  const records = [write('plans.json', '{}'), write('handoff/ann.md', 'progress'), write('works.jsonl', '')];
  const scratch = write('tmp/check.log', '');
  const mounted = write('tmp/mounted/checkout.txt', 'Mounted worktree');
  const recent = write('tmp/recent/old.txt', 'Old, in a recently used directory');
  const fresh = join(topic.dir, 'tmp/recent/new.txt');
  writeFileSync(fresh, 'Recent work');
  utimesSync(join(topic.dir, 'tmp/mounted'), old, old);
  utimesSync(join(topic.dir, 'tmp/recent'), old, old);
  const archived = write('artifacts/archived.md', 'Archived', archive.dir);
  symlinkSync(archived, join(topic.dir, 'tmp/link.md'));
  const reader = t.topics.create({ title: 'Active reference', refs: [{ path: join(topic.dir, 'tmp/mounted') }] });
  t.topics.archive(archive.id);
  const retain = async (path: string, on: boolean, status = 200) => {
    const reply = await fetch(at + '/retention', { method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resource: address(path), on }) });
    assert.equal(reply.status, status);
    return reply.json();
  };
  assert.deepEqual(await retain('artifacts/资料', true), { retained: true, protected: true });
  await retain('tmp/link.md', true, 403);
  await retain('topic.json', true, 403);
  await assert.rejects(entry.invoke('files.retain', { id: archive.id, resource: topicResource(archive.id, 'archived.md'), on: true }), { status: 409 });
  const rename = await fetch(at + '/rename', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: join(base, 'artifacts/资料'), name: '长期资料' }) });
  assert.equal(rename.status, 200, await rename.text());
  const items = await fetch(at + '?' + new URLSearchParams({ dir: 'artifacts/长期资料' })).then((res) => res.json());
  assert.deepEqual(items[0].retention, { retained: false, protected: true });
  await entry.invoke('works.pin', { id: topic.id, work: address('artifacts/pinned.md'), on: true });
  await assert.rejects(entry.invoke('works.add', { id: topic.id, title: 'Check', path: scratch }), { status: 400 });

  const candidates = () => storage.candidates([topic.id, archive.id, reader.id]);
  const paths = async () => (await candidates()).map(({ path }) => path).sort();
  // Cleanup collapses unprotected directories in tmp/ into whole-directory units while walking attachments/ per file;
  // artifacts/, host/plugin records, retained and mounted trees stay untouched.
  assert.deepEqual(await paths(), ['attachments/article.txt', 'attachments/old.png', 'attachments/reopened.txt', 'stray.log',
    'tmp/check.log', 'tmp/recent']);
  const articleStat = lstatSync(article);
  assert.deepEqual((await candidates()).find(({ path }) => path === 'attachments/article.txt'),
    { topicId: topic.id, resource: address('attachments/article.txt'), path: 'attachments/article.txt', zone: 'attachments',
      category: 'file', isDir: false, files: 1, bytes: 6, modifiedAt: old.getTime(),
      version: [articleStat.dev, articleStat.ino, articleStat.size, articleStat.mtimeMs, articleStat.ctimeMs].join(':') });
  assert.equal((await candidates()).find(({ path }) => path === 'attachments/old.png')?.category, 'image');
  assert.equal((await candidates()).find(({ path }) => path === 'stray.log')?.zone, 'other');
  // A temporary directory collapses into one directory unit whose modifiedAt is its newest entry.
  const recentUnit = (await candidates()).find(({ path }) => path === 'tmp/recent')!;
  assert.equal(recentUnit.isDir, true);
  assert.equal(recentUnit.files, 2);
  assert.equal(recentUnit.modifiedAt, lstatSync(fresh).mtimeMs);
  assert.equal((await candidates()).find(({ path }) => path === 'tmp/check.log')?.bytes, 0);
  const background = test.mock.method(t.host.runtime.get('background'), 'running', () => [{ memberId: 'ann', startedAt: Date.now() }]);
  assert.equal((await candidates()).some(({ zone }) => zone === 'tmp'), false);
  background.mock.restore();
  const turns = test.mock.method(t.a2a, 'live', () => [{}]);
  assert.equal((await candidates()).some(({ zone }) => zone === 'tmp'), false);
  turns.mock.restore();

  const offered = (await candidates()).filter(({ modifiedAt }) => modifiedAt <= old.getTime()).map(({ resource, version }) => ({ resource, version }));
  await retain('attachments/old.png', true);
  writeFileSync(reread, 'Edited after the preview');
  changes.length = 0;
  const removed = await storage.clean(topic.id, [...offered, { resource: address('artifacts/chart.png'), version: '' },
    { resource: topicResource(archive.id, 'archived.md'), version: '' }]);
  assert.deepEqual(removed.map(({ path, bytes }) => [path, bytes]).sort(),
    [['attachments/article.txt', 6], ['stray.log', 22], ['tmp/check.log', 0]]);
  await Promise.resolve();
  assert.deepEqual(changes, removed.map(({ path, resource }) => ({ topicId: topic.id, resource, kind: 'deleted', entry: { path: join(base, path) } })));
  assert.ok(![article, stray, scratch].some(existsSync));
  assert.ok([pinned, rfc, chart, reread, attachment, archived, mounted, recent, fresh, ...records, join(base, 'artifacts/长期资料/笔记.md')].every(existsSync));
  assert.deepEqual(await paths(), ['attachments/reopened.txt', 'tmp/recent']);
  // Cleaning the collapsed directory removes tmp/recent whole with 1 resource.changed event.
  changes.length = 0;
  const removedDir = await storage.clean(topic.id, [{ resource: recentUnit.resource, version: recentUnit.version }]);
  assert.equal(removedDir.length, 1);
  assert.equal(removedDir[0]!.isDir, true);
  assert.equal(removedDir[0]!.files, 2);
  assert.equal(existsSync(join(topic.dir, 'tmp/recent')), false);
  await Promise.resolve();
  assert.deepEqual(changes, [{ topicId: topic.id, resource: recentUnit.resource, kind: 'deleted', entry: { path: join(base, 'tmp/recent') } }]);
});

test('file tree mutation respects archives, topic storage, reference roots, links and name conflicts', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const home = realpathSync.native(t.home);
  const fixture = realpathSync.native(testDirectory('project-files-'));
  const project = join(fixture, 'project'), outside = join(fixture, 'outside');
  mkdirSync(project);
  mkdirSync(outside);
  const parent = t.topics.create({ title: 'Project', refs: [{ path: project }] });
  const topic = t.topics.create({ title: 'Inherited reference', parentId: parent.id, refs: [{ path: home }] });
  const roots = t.topics.refsOf(topic.id);
  const root = roots.find((ref) => ref.path === project)!.refId;
  const data = roots.find((ref) => ref.path === home)!.refId;
  const doc = join(project, 'notes.txt'), occupied = join(project, 'existing.txt'), external = join(outside, 'outside.txt');
  writeFileSync(doc, 'original');
  writeFileSync(occupied, 'occupied');
  writeFileSync(external, 'outside');
  const url = `${t.host.url}/api/topics/${topic.id}/files`;
  const mutate = (op: 'mkdir' | 'rename' | 'remove', path: string, name?: string, key = root) => op === 'remove'
    ? fetch(url + '?' + new URLSearchParams({ root: key, path }), { method: 'DELETE' })
    : fetch(`${url}/${op}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ root: key, path, name }) });
  const entry = t.host.runtime.get('entry');
  await entry.invoke('works.add', { id: parent.id, path: doc, title: 'Registered notes' });
  assert.equal((await mutate('rename', doc, 'existing.txt')).status, 409);
  assert.equal((await mutate('rename', doc, '../outside/notes.txt')).status, 400);
  assert.equal((await mutate('remove', external)).status, 400);
  const local = realpathSync(topic.dir);
  assert.equal((await mutate('remove', project)).status, 403);
  assert.equal((await mutate('rename', join(local, 'artifacts'), 'other', '0')).status, 403);
  assert.equal((await mutate('remove', join(local, 'topic.json'), undefined, '0')).status, 403);
  const managed = join(home, 'managed.txt');
  writeFileSync(managed, 'host data');
  assert.equal((await mutate('remove', managed, undefined, data)).status, 403);
  assert.equal(readFileSync(managed, 'utf8'), 'host data');
  if (process.platform !== 'win32') {
    const linked = join(project, 'linked.txt'), escape = join(project, 'elsewhere');
    symlinkSync(doc, linked);
    symlinkSync(outside, escape, 'dir');
    assert.equal((await mutate('rename', doc, 'linked.txt')).status, 409);
    assert.equal((await mutate('remove', linked)).status, 400);
    assert.equal((await mutate('remove', join(escape, 'outside.txt'))).status, 400);
  }
  t.topics.archive(topic.id);
  assert.equal((await mutate('mkdir', project, 'archive')).status, 409);
  assert.equal((await mutate('rename', doc, 'archived.txt')).status, 409);
  assert.equal((await mutate('remove', doc)).status, 409);
  t.topics.unarchive(topic.id);
  assert.equal((await mutate('mkdir', project, 'new')).status, 200);
  assert.ok(existsSync(join(project, 'new')));
  assert.equal((await mutate('rename', doc, 'moved.txt')).status, 200);
  const moved = join(project, 'moved.txt');
  assert.equal(readFileSync(moved, 'utf8'), 'original');
  const works = () => entry.invoke('works.list', { id: parent.id }) as Promise<Work[]>;
  assert.deepEqual((await works()).map(({ title, resource }) => [title, resource]), [['Registered notes', refResource(root, 'moved.txt')]]);
  assert.equal((await mutate('remove', moved)).status, 200);
  assert.deepEqual(await works(), []);
  assert.ok(!existsSync(moved));
  assert.equal(readFileSync(occupied, 'utf8'), 'occupied');
  assert.equal(readFileSync(external, 'utf8'), 'outside');
});

test('archived claims keep their original addresses while a replacement repository supplies new claims', async (test) => {
  const home = testDirectory('works-archive-');
  const working = join(home, 'project'), archive = join(home, 'archive');
  const git = (dir: string, ...args: string[]) => execFileSync('git',
    ['-C', dir, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' }).trim();
  function firstCommit(dir: string, value: string) {
    mkdirSync(dir);
    git(dir, 'init', '-q');
    writeFileSync(join(dir, 'report.txt'), value + '\n');
    git(dir, 'add', 'report.txt');
    git(dir, 'commit', '-qm', value);
    return git(dir, 'rev-parse', 'HEAD');
  }
  const old = firstCommit(archive, 'archived content');
  const base = firstCommit(working, 'replacement root');
  const seed = await testHost(home);
  const source = seed.topics.create({ title: 'Source', refs: [{ path: working }] });
  const child = seed.topics.create({ title: 'Inherited', parentId: source.id });
  const outside = seed.topics.create({ title: 'Separate' });
  const member = seed.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const ref = seed.topics.refsOf(source.id)[0]!.refId;
  await seed.close(true);
  const id = workResource(source.id, 'commit:' + old.slice(0, 12));
  const record = { id, kind: 'commit', title: 'archived content', repo: ref, hash: old, by: member.id, at: 1234 };
  writeFileSync(join(source.dir, 'works.json'), JSON.stringify({ items: [record], pinned: [], heads: { [ref]: old } }));
  mkdirSync(join(home, 'data', 'works'), { recursive: true });
  writeFileSync(join(home, 'data', 'works', 'commit-archives.json'), JSON.stringify({ [archive]: [ref + ':' + old] }));
  const t = await testHost(home);
  test.after(() => t.close());
  const content = (topicId: string, resource: string) => fetch(t.host.url + '/api/topics/' + topicId + '/works/content?' + new URLSearchParams({ resource }));
  const expected = git(archive, 'show', '--stat', '--patch', '--format=%H%n%an  %ad%n%n%B', old);
  for (const topicId of [source.id, child.id]) {
    const response = await content(topicId, id);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).text, expected);
    assert.deepEqual(t.topics.refsOf(topicId).map((item) => item.path), [working]);
  }
  assert.equal((await content(outside.id, id)).status, 404);
  t.config.set('settings', 'a2a.autoAllow', false);
  t.say(source.id, `${mention('ann')} change the current repository\n!ask`);
  await until(() => t.a2a.live(source.id).some((turn) => turn.dispatchedAt !== undefined), 'opening the turn in the replacement repository');
  writeFileSync(join(working, 'report.txt'), 'new content\n');
  git(working, 'commit', '-qam', 'new change');
  const next = git(working, 'rev-parse', 'HEAD');
  await t.a2a.stop(source.id, member.id, { force: true });
  await t.host.runtime.get('entry').invoke('works.list', { id: source.id, scope: 'own' });
  const book = JSON.parse(readFileSync(join(source.dir, 'works.json'), 'utf8'));
  assert.deepEqual(book.items.map((item: Work) => item.hash), [old, next]);
  assert.deepEqual(book.items[0], record);
  assert.deepEqual(book.heads, { [ref]: next });
  assert.notEqual(next, base);
  const current = await content(child.id, workResource(source.id, 'commit:' + next.slice(0, 12)));
  assert.equal((await current.json()).text, git(working, 'show', '--stat', '--patch', '--format=%H%n%an  %ad%n%n%B', next));
  const detached = await fetch(t.host.url + '/api/topics/' + source.id, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refs: [] }),
  });
  assert.equal(detached.status, 200);
  assert.equal((await content(child.id, id)).status, 404, 'the archive cannot reopen a removed source reference');
});

test('reordering and moving a reference keep its file, preview and commit claim addresses', async () => {
  const changes: ResourceChange[] = [];
  const t = await testHost(undefined, [{
    name: 'resource-observer',
    start(ctx) { ctx.on('resource.changed', (change) => changes.push(change)); },
  }]);
  const project = join(t.home, 'project'), other = join(t.home, 'other');
  const relocated = join(t.home, 'relocated');
  mkdirSync(project);
  mkdirSync(other);
  const git = (...args: string[]) => execFileSync('git', ['-C', project, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  writeFileSync(join(project, 'report.html'), '<p>Original</p>');
  writeFileSync(join(other, 'report.html'), '<p>Other</p>');
  git('add', '.');
  git('commit', '-qm', 'Initial');
  const topic = t.topics.create({ title: 'Projects', refs: [{ path: project }, { path: other }] });
  const [first, second] = t.topics.refsOf(topic.id);
  const refId = first!.refId;
  const resource = refResource(refId, 'report.html');
  const entry = t.host.runtime.get('entry');
  const registered = await entry.invoke('works.add', { id: topic.id, title: 'Project report', path: join(project, 'report.html') }) as Work;
  assert.equal(registered.resource, resource);
  assert.equal((await entry.invoke('files.read', { id: topic.id, resource }) as { text: string }).text, '<p>Original</p>');
  const outside = join(t.home, 'unreferenced.txt');
  writeFileSync(outside, 'Different original');
  const unreferenced = await entry.invoke('works.add', { id: topic.id, title: 'External', path: outside }) as Work;
  assert.equal(parseResource(unreferenced.resource)?.kind, 'work');

  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  t.config.set('settings', 'a2a.autoAllow', false);
  t.say(topic.id, `${mention('ann')} commit a change\n!ask`);
  await until(() => t.a2a.live(topic.id).some((turn) => turn.dispatchedAt !== undefined), 'opening repository snapshot');
  writeFileSync(join(project, 'report.html'), '<p>Revised</p>');
  git('commit', '-qam', 'Claimed edit');
  const hash = git('rev-parse', 'HEAD');
  await t.a2a.stop(topic.id, ann.id, { force: true });
  const commit = (await entry.invoke('works.list', { id: topic.id }) as Work[]).find((w) => w.kind === 'commit')!;
  assert.deepEqual([commit.resource, commit.repo, commit.hash], [workResource(topic.id, 'commit:' + hash.slice(0, 12)), refId, hash]);
  const bookFile = join(topic.dir, 'works.json'), claimsFile = join(t.home, 'plugins', 'works', 'claimed.json');
  const book = readFileSync(bookFile, 'utf8'), claims = readFileSync(claimsFile, 'utf8');
  assert.deepEqual(JSON.parse(book).heads, { [refId]: hash });
  assert.deepEqual(JSON.parse(claims), [refId + ':' + hash]);
  assert.equal(JSON.parse(book).items.find((work: Work) => work.id === resource).path, undefined);
  changes.length = 0;

  const api = `${t.host.url}/api/topics/${topic.id}`;
  const patch = (url: string, body: object) => fetch(url, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await patch(api, { refs: [other, project] })).status, 200);
  assert.deepEqual(t.topics.refsOf(topic.id).map((ref) => ref.refId), [second!.refId, refId]);
  assert.deepEqual(changes, []);
  renameSync(project, relocated);
  assert.equal((await patch(api + '/refs/' + refId, { path: relocated })).status, 200);
  assert.deepEqual(changes, [{ kind: 'updated', topicId: topic.id, resource: refResource(refId, '') }]);
  assert.deepEqual(t.topics.refsOf(topic.id).map(({ refId, path }) => [refId, path]), [[second!.refId, other], [refId, relocated]]);
  assert.equal(readFileSync(bookFile, 'utf8'), book);
  assert.equal(readFileSync(claimsFile, 'utf8'), claims);
  const preview = `/p/${topic.id}/${refId}/report.html`;
  assert.match(await fetch(t.host.url + preview).then((res) => res.text()), /^<p>Revised<\/p>\n<script>/);
  const contents = (url: string, address: string) => fetch(`${url}/api/topics/${topic.id}/works/content?resource=${encodeURIComponent(address)}`);
  assert.equal(await contents(t.host.url, resource).then((res) => res.text()), '<p>Revised</p>');
  assert.match(await contents(t.host.url, commit.resource).then((res) => res.text()), /Claimed edit/);
  await t.close(true);

  const reopened = await testHost(t.home);
  assert.equal(reopened.topics.refsOf(topic.id).at(-1)?.refId, refId);
  const url = reopened.host.url;
  const list = await fetch(url + '/api/plugins').then((res) => res.json()) as { name: string; title: string }[];
  assert.equal(list.filter((plugin) => plugin.name === 'works').length, 1);
  assert.equal(list.find((plugin) => plugin.name === 'works')?.title, '文件与产物');
  assert.equal(list.some((plugin) => plugin.name === 'files'), false);
  const paths = ['/api/fs/dirs?path=' + encodeURIComponent(relocated), `/api/topics/${topic.id}/roots`,
    `/api/topics/${topic.id}/works`, preview];
  for (const path of paths) assert.equal((await fetch(url + path)).status, 200, path);
  await reopened.host.runtime.disable('works');
  for (const path of paths) assert.equal((await fetch(url + path)).status, 404, path);
  await reopened.host.runtime.enable('works');
  for (const path of paths) assert.equal((await fetch(url + path)).status, 200, path);
  assert.equal(await contents(url, resource).then((res) => res.text()), '<p>Revised</p>');
  await reopened.close();
});
