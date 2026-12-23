import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { readFeed } from '../src/plugins/signals/content.ts';
import { topicPathResource } from '../src/core/resource.ts';
import { queryScope } from '../src/core/push.ts';
import { testHost, until } from './helpers.ts';
import { echoAdapter } from './fixtures/echo-adapter.ts';
import type { InstanceContext, Plugin, TurnInput } from 'hostlet/sdk';

test('signal feeds keep the plain preview, format full HTML bodies and recognize media', () => {
  const feed = readFeed(`<rss><channel><title>RSS &amp; Atom</title>
    <item><title>Video</title><link>https://example.com/articles/video</link>
      <description><![CDATA[<p>A <b>short</b>&nbsp;preview.</p>]]></description>
      <content:encoded><![CDATA[<h2>Introduction</h2><p>Check <em>this</em> <a href="../notes?x=1&amp;y=2">link</a>.</p>
        <ul><li>First</li><li>Second</li></ul><script>hidden text</script>]]></content:encoded>
      <enclosure url="https://cdn.example.com/play?x=1&amp;y=2" type="video/mp4"/>
    </item>
    <item><title>Audio</title><link>https://example.com/articles/audio</link>
      <media:content url="/episode" medium="audio"/>
    </item>
    <item><title>Image</title><link>https://example.com/photo.WEBP?v=1</link>
      <description>${'字'.repeat(24_000)}</description>
    </item>
  </channel></rss>`, 'https://feeds.example.com/rss');
  assert.equal(feed.title, 'RSS & Atom');
  const [video, audio, image] = feed.entries;
  assert.equal(video!.text, 'A short preview.');
  assert.equal(video!.body, '## Introduction\n\nCheck *this* [link](https://example.com/notes?x=1&y=2).\n\n- First\n- Second');
  assert.equal(image!.text.length, 600);
  assert.equal(Buffer.byteLength(image!.body!), 65_535);
  assert.ok(image!.body!.endsWith('字'));
  assert.deepEqual(feed.entries.map((item) => item.media), [
    { kind: 'video', url: 'https://cdn.example.com/play?x=1&y=2' },
    { kind: 'audio', url: 'https://feeds.example.com/episode' },
    { kind: 'image', url: 'https://example.com/photo.WEBP?v=1' },
  ]);
  assert.equal(audio!.body, '');

  const atom = readFeed(`<feed><title>Atom</title><entry><title>Report</title>
    <link rel="enclosure" type="application/pdf" href="https://example.com/download"/>
    <link rel="alternate" href="https://example.com/report?a=1&amp;b=2"/>
    <summary>Short preview</summary>
    <content type="html">&lt;p&gt;Full &lt;strong&gt;report&lt;/strong&gt;&lt;br&gt;Next line&lt;/p&gt;</content>
    <updated>2026-11-25T07:00:00Z</updated>
  </entry></feed>`).entries[0]!;
  assert.deepEqual(atom, {
    title: 'Report', url: 'https://example.com/report?a=1&b=2', text: 'Short preview',
    body: 'Full **report**\nNext line', at: Date.parse('2026-11-25T07:00:00Z'),
    media: { kind: 'pdf', url: 'https://example.com/download' },
  });
});

test('a feed refresh updates the quoted URL, and an explicit article refresh fetches the original', async (test) => {
  const t = await testHost();
  let cite = '', available = true, articleReads = 0;
  const feed = createServer((req, res) => {
    if (req.url === '/article') {
      articleReads++;
      if (!available) return res.writeHead(200, { 'content-type': 'application/pdf' }).end('PDF');
      return res.writeHead(200, { 'content-type': 'text/html' }).end(
        '<body><nav>Menu</nav><main><article><h1>Full story</h1><p>A <a href="/video"><strong>video link</strong></a> and more text.</p></article></main></body>',
      );
    }
    if (req.url === '/quote') return res.writeHead(404).end();
    return res.end(`<feed><title>Quotes</title><entry><title>Quoted story</title>
      <link rel="alternate" href="/quote"/>
      <summary type="html">&lt;blockquote${cite}&gt;An excerpt.&lt;/blockquote&gt; &amp;mdash; Author</summary>
    </entry></feed>`);
  });
  await new Promise<void>((resolve) => feed.listen(0, '127.0.0.1', resolve));
  test.after(() => { feed.closeAllConnections(); feed.close(); });
  test.after(() => t.close());
  const url = `http://127.0.0.1:${(feed.address() as { port: number }).port}`;
  const home = t.topics.all().find(({ plugin }) => plugin === 'signals')!;
  const topic = t.topics.create({ title: 'Quotes' });
  const { invoke } = t.host.runtime.get('entry');
  await invoke('signals.source_add', { id: topic.id, url });
  const { items: [item] } = await invoke('signals.book', { id: topic.id }) as { items: { id: string }[] };
  const detail = async () => (await invoke('signals.inbox', { topicId: topic.id, selected: item!.id }) as {
    detail: { id: string; url: string; originalUrl: string; text: string }[];
  }).detail[0]!;
  assert.equal((await detail()).originalUrl, url + '/quote');
  const { doc } = await invoke('signals.read', { id: topic.id, item: item!.id }) as { doc: string };
  const path = join(home.dir, doc), prior = readFileSync(path, 'utf8');
  assert.match(prior, /— Author/);
  cite = ' cite="/article"';
  assert.deepEqual(await invoke('signals.refresh', { id: topic.id }), { fresh: 0 });
  const updated = await detail();
  assert.deepEqual([updated.id, updated.url, updated.originalUrl], [item!.id, url + '/quote', url + '/article']);
  await invoke('signals.read', { id: topic.id, item: item!.id });
  assert.equal(readFileSync(path, 'utf8'), prior);
  assert.equal(articleReads, 0);
  const refresh = () => invoke('signals.read', { id: topic.id, item: item!.id, mode: 'refresh' });
  const reading = { doc, topicId: home.id, resource: topicPathResource(home.id, doc) };
  assert.deepEqual(await Promise.all([refresh(), refresh()]), [reading, reading]);
  assert.equal(articleReads, 1, 'concurrent reloads share a single request');
  const full = readFileSync(path, 'utf8');
  assert.equal(full, `# Full story

A [**video link**](${url}/video) and more text.
`);
  available = false;
  await refresh();
  assert.equal(readFileSync(path, 'utf8'), full);

});

test('the signal workbench reads by topic scope and anchors annotations to the selected article', async (test) => {
  const t = await testHost();
  const feed = createServer((req, res) => res.end(req.url === '/parent-story' ? 'non-HTML' : req.url === '/empty' ? '<rss><channel><title>Root Feed</title></channel></rss>' : `<rss><channel><title>Science Feed</title>
    <item><title>Parent story</title><link>/parent-story</link>
      <description>Short preview</description><content:encoded><![CDATA[<p>Evidence from the feed.</p>]]></content:encoded>
      <enclosure url="https://example.com/video.mp4" type="video/mp4"/>
    </item></channel></rss>`));
  await new Promise<void>((resolve) => feed.listen(0, '127.0.0.1', resolve));
  test.after(() => { feed.closeAllConnections(); feed.close(); });
  const url = `http://127.0.0.1:${(feed.address() as { port: number }).port}`;

  const root = t.topics.create({ title: 'Root' });
  const parent = t.topics.create({ title: 'Parent', parentId: root.id });
  const topic = t.topics.create({ title: 'Current', parentId: parent.id });
  const archived = t.topics.create({ title: 'Archived' });
  const removed = t.topics.create({ title: 'Removed' });
  const home = t.topics.all().find(({ plugin }) => plugin === 'signals')!;
  assert.equal(t.topics.get(home.id)?.plugin, 'signals');
  assert.equal(existsSync(join(t.home, 'plugins/signals/topic.json')), false);
  assert.equal(t.config.project('plugin:signals').groups[0]?.fields.some((field) => field.key === 'inboxTopic') ?? false, false);
  const { invoke } = t.host.runtime.get('entry');
  for (const owner of [root, topic, archived, removed]) {
    await invoke('signals.add', { id: owner.id, title: owner.title + ' story', url: `https://example.com/${owner.id}`, text: 'A saved excerpt.' });
  }
  const source = await invoke('signals.source_add', { id: parent.id, url: url + '/rss' }) as { id: string };
  const rootSource = await invoke('signals.source_add', { id: root.id, url: url + '/empty' }) as { id: string };
  await invoke('signals.source_add', { id: archived.id, url: url + '/rss' });
  t.topics.archive(archived.id);
  t.topics.remove(removed.id);

  const inbox = (args: Record<string, string> = {}, topicId = topic.id) => fetch(
    `${t.host.url}/api/plugins/signals/inbox?` + new URLSearchParams({ topicId, ...args }),
  ).then(async (response) => {
    assert.equal(response.status, 200);
    return response.json();
  });
  assert.deepEqual((await inbox()).items.map((item: { title: string }) => item.title), ['Current story']);
  const combined = await inbox({ scope: 'lineage' });
  assert.deepEqual(new Set(combined.items.map((item: { itemTopicId: string }) => item.itemTopicId)), new Set([topic.id, parent.id, root.id]));
  const options = [
    { id: source.id, name: 'Science Feed', topicId: parent.id, topicTitle: parent.title, editable: true },
    { id: rootSource.id, name: 'Root Feed', topicId: root.id, topicTitle: root.title, editable: true },
  ];
  assert.deepEqual(combined.sourceOptions, options);
  const all = await inbox({ scope: 'all' });
  assert.deepEqual((await inbox({}, home.id)).items, all.items, 'the top-level inbox opens on all topics');
  assert.deepEqual((await inbox({ scope: 'topic' }, home.id)).items, []);
  assert.deepEqual(new Set(all.items.map((item: { itemTopicId: string }) => item.itemTopicId)), new Set([root.id, parent.id, topic.id, archived.id]));
  assert.equal(all.sourceGroups.find((item: { topicId: string }) => item.topicId === archived.id).editable, false);
  assert.equal((await inbox({ source: source.id })).items.length, 0);
  assert.equal((await inbox({ scope: 'all', q: 'science feed' })).sourceGroups.length, 2);

  const filters = { scope: 'lineage', source: source.id, q: 'evidence' };
  const filtered = await inbox(filters);
  assert.deepEqual(filtered.sourceGroups, []);
  assert.deepEqual(filtered.sourceOptions, options, 'source options survive the item query and source filter');
  const [item] = filtered.items;
  assert.equal(item.mediaKind, 'video');
  assert.equal(existsSync(join(parent.dir, 'signals')), false);
  const pushed = new Map<string, unknown>();
  const stopWatching = t.watchPush('signals.inbox', (payload) => {
    const change = payload as { op: string; scope: string; items: unknown[] };
    if (change.op === 'replace') pushed.set(change.scope, change.items[0]);
  });
  const selected = { ...filters, selected: item.id };
  const selectedScope = queryScope({ topicId: topic.id, ...selected });
  const [detail] = (await inbox(selected)).detail;
  assert.equal(detail.text, 'Short preview');
  assert.equal(detail.body, undefined);
  assert.equal(detail.doc, undefined);
  assert.equal(detail.itemTopicId, parent.id);
  assert.deepEqual(detail.media, { kind: 'video', url: 'https://example.com/video.mp4' });
  assert.equal(existsSync(join(parent.dir, 'signals')), false, 'opening the summary is read-only');
  const { doc: path } = await invoke('signals.read', { id: parent.id, item: item.id }) as { doc: string };
  assert.match(path, /^signals\/items\/parent-story-[\da-z]+\.md$/);
  const doc = join(home.dir, path);
  assert.equal(readFileSync(doc, 'utf8'), 'Evidence from the feed.\n');
  assert.deepEqual(await invoke('works.list', { id: parent.id, scope: 'own' }), []);
  const stored = JSON.parse(readFileSync(join(home.dir, 'signals.json'), 'utf8'));
  assert.equal(stored.items.find((entry: { id: string }) => entry.id === item.id).doc, path);
  assert.equal(existsSync(join(parent.dir, 'signals')), false, 'materialized only with the central topic');
  assert.equal(existsSync(join(parent.dir, 'signals.json')), false);

  writeFileSync(doc, 'Evidence from the feed.\n\nKeep this file on reopening.\n');
  const [ownDetail] = (await inbox({ selected: item.id }, parent.id)).detail;
  assert.equal(ownDetail.doc, path);
  assert.equal(ownDetail.body, undefined);
  assert.match(readFileSync(doc, 'utf8'), /Keep this file/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((pushed.get(selectedScope) as { detail: { doc?: string }[] }).detail[0].doc, path, 'saving the article is pushed to the inbox view held for it');

  const resource = topicPathResource(home.id, path);
  const anchor = { resource };
  const locator = { text: 'Evidence from the feed.', view: 'rendered', range: { start: 0, end: 23 } };
  const file = await invoke('files.read', { id: home.id, path }) as { resource: string };
  assert.equal(file.resource, resource);
  const card = await invoke('annotations.create', { id: home.id, ...anchor, locator, body: 'Review this claim' });
  const { cards } = await invoke('annotations.list', { topicId: home.id, ...anchor }) as { cards: unknown[] };
  assert.deepEqual(cards, [card]);
  assert.deepEqual((card as { locator: unknown }).locator, locator);
  assert.equal((card as { resource: string }).resource, resource);
  const member = t.members.save({ name: 'Reviewer', handle: 'reviewer', adapter: 'echo' });
  await invoke('signals.mark', { item: item.id }, { member, topicId: parent.id });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((pushed.get(selectedScope) as { detail: { marked: boolean }[] }).detail[0].marked, true, 'a mark from the owning topic is pushed to the inbox view held for it');
  assert.deepEqual(JSON.parse(JSON.stringify(pushed.get(selectedScope))), await inbox(selected), 'the pushed view is what the query returns');
  assert.equal((await inbox({ ...selected, filter: 'marked' })).detail[0].marked, true);
  await invoke('signals.dismiss', { id: parent.id, item: item.id });
  assert.equal((await inbox(selected)).items.length, 0);
  assert.equal((await inbox({ ...selected, filter: 'dismissed' })).detail[0].doc, path);
  stopWatching();
  await t.close();
});

test('signal associations store one navigable reference in the target and keep the original in place', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const source = t.topics.create({ title: 'Signal owner' });
  const target = t.topics.create({ title: 'A related topic' });
  const { invoke } = t.host.runtime.get('entry');
  const { id: item } = await invoke('signals.add', { id: source.id, title: 'Example', url: 'https://example.com/story', text: 'An excerpt.' }) as { id: string };
  const home = t.topics.all().find(({ plugin }) => plugin === 'signals')!;
  const sourceFile = join(home.dir, 'signals.json');
  const original = readFileSync(sourceFile, 'utf8');
  await invoke('signals.link', { id: source.id, item, topicId: target.id });
  await invoke('signals.link', { id: source.id, item, topicId: target.id });
  const links = await invoke('works.list', { id: target.id, scope: 'own' }) as { url: string; kind: string }[];
  assert.equal(links.length, 1);
  assert.equal(links[0]!.kind, 'link');
  const [address, encoded] = links[0]!.url.split('?source=');
  assert.equal(address, '#chat-' + home.id);
  assert.deepEqual(JSON.parse(decodeURIComponent(encoded!)), { surface: 'signals.inbox', target: item, locator: { range: { detail: true } } });
  assert.equal(readFileSync(sourceFile, 'utf8'), original);
  assert.equal(existsSync(join(source.dir, 'signals')), false);
  assert.equal(existsSync(join(target.dir, 'signals')), false);

  const result = await invoke('signals.inbox', { topicId: source.id, selected: item, q: 'unmatched', manage: true }) as {
    detail: { related: { id: string }[] }[]; items: unknown[]; management: { task: { enabled: boolean } };
  };
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.detail[0]!.related, [{ id: target.id, title: target.title }]);
  assert.equal(result.management.task.enabled, true);

  // Lazy link index reflects topic deletion and undo without stale entries.
  t.topics.remove(target.id);
  const afterRemove = await invoke('signals.inbox', { topicId: source.id, selected: item }) as { detail: { related: { id: string }[] }[] };
  assert.deepEqual(afterRemove.detail[0]!.related, []);
  t.topics.undo(t.topics.log()[0]!.id);
  const afterRestore = await invoke('signals.inbox', { topicId: source.id, selected: item }) as { detail: { related: { id: string }[] }[] };
  assert.deepEqual(afterRestore.detail[0]!.related, [{ id: target.id, title: target.title }]);
});

test('global signal runs save centrally, notify associated topics and choose the eligible digest member', async (test) => {
  const t = await testHost();
  let hasItems = false;
  const feed = createServer((req, res) => {
    const path = req.url!;
    res.end('<rss><channel><title>Fixture</title>' + (hasItems
      ? '<item><title>Update ' + path + '</title><link>https://example.invalid' + path + '/one</link><description>New item</description></item>'
      : '') + '</channel></rss>');
  });
  await new Promise<void>((resolve) => feed.listen(0, '127.0.0.1', resolve));
  test.after(() => { feed.closeAllConnections(); feed.close(); });
  const browserURL = 'http://127.0.0.1:' + (feed.address() as { port: number }).port;
  const runtime = t.host.runtime;
  const { invoke } = runtime.get('entry');
  const base = t.members.save({ name: 'Default', handle: 'default', adapter: 'echo' });
  const override = t.members.save({ name: 'Override', handle: 'override', adapter: 'echo' });
  const named = Object.fromEntries(['standard', 'custom', 'restricted', 'archived', 'deleted'].map((name) => [name, t.topics.create({ title: name })]));
  const res = await fetch(`${t.host.url}/api/config`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scope: 'plugin:signals', updates: { defaultMember: base.id } }),
  });
  assert.equal(res.status, 200);
  t.topics.update(named.restricted!.id, { members: [override.id] });
  for (const [path, topic] of Object.entries(named)) await invoke('signals.source_add', { id: topic.id, url: browserURL + '/' + path });
  await invoke('signals.digest', { id: named.custom!.id, member: override.id });
  t.topics.archive(named.archived!.id);
  t.topics.remove(named.deleted!.id);
  t.a2a.hold(true);

  const tasks = await invoke('schedule.tasks', {}) as { id: string; op: string }[];
  const refresh = tasks.find(({ op }) => op === 'signals.refresh')!;
  hasItems = true;
  assert.equal((await invoke('schedule.run', { id: refresh.id }) as { ok: boolean }).ok, true);
  assert.deepEqual(await invoke('signals.refresh', {}), { fresh: 0 });
  const home = t.topics.all().find(({ plugin }) => plugin === 'signals')!;
  const saved = readFileSync(join(home.dir, 'signals.json'), 'utf8');
  assert.ok(Object.values(named).every((topic) => !existsSync(join(topic.dir, 'signals.json'))));
  assert.deepEqual(Object.fromEntries(Object.keys(named).map((name) => [name, saved.includes('/' + name + '/one')])), { standard: true, custom: true, restricted: true, archived: false, deleted: false });
  assert.deepEqual(t.a2a.unread(named.standard!.id).map(({ memberId }) => memberId), [base.id]);
  assert.deepEqual(t.a2a.unread(named.custom!.id).map(({ memberId }) => memberId), [override.id]);
  assert.deepEqual(t.a2a.unread(named.restricted!.id), []);
  const [digest] = t.messages.page(named.standard!.id);
  assert.match(digest!.content, /请按主题摘要里的关注点整理/);
  assert.match(digest!.content, /不要默认调 signals\.discuss 自动开主题/);
  assert.doesNotMatch(digest!.content, /调 signals\.discuss 给值得展开的条目开主题/);
  assert.doesNotMatch(digest!.content, /Update \/standard/);
  assert.match(digest!.parts.find((part) => part.type === 'excerpt')!.text, /Update \/standard/);
  const notices = runtime.get('notices').list().filter(({ key }) => key?.startsWith('signals:'));
  assert.deepEqual(notices.map(({ open }) => open).sort(), ['standard', 'custom', 'restricted'].map((name) => 'chat-' + named[name]!.id).sort());
  assert.ok(notices.every(({ text }) => text.includes('新到 1 条信号')));
  await t.close();
});

test('signal-sources is discovered and read through the skills service while the plugin is enabled', async () => {
  const t = await testHost();
  const entry = t.host.runtime.get('entry');
  const list = async () => (await entry.invoke('skills.list', {}) as { skills: { name: string; plugin?: string }[] }).skills;
  const skill = (await list()).find(({ name }) => name === 'signal-sources');
  assert.equal(skill?.plugin, 'signals');
  const text = await entry.invoke('skills.get', { name: 'signal-sources' }) as { text: string };
  assert.match(text.text, /topic_tree[\s\S]*host_invoke[\s\S]*signals\.source_add[\s\S]*signals\.source_remove/);
  assert.match(text.text, /通用来源默认归「信号」/);
  assert.match(text.text, /不要默认批量调 `signals\.discuss` 开子主题/);
  await t.host.runtime.disable('signals');
  assert.ok(!(await list()).some(({ name }) => name === 'signal-sources'));
  await t.close();
});

test('whole-document notes follow the shared article resource when reading or moving a source', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  let articleReads = 0;
  const feed = createServer((req, res) => {
    if (req.url === '/article') {
      articleReads++;
      return res.writeHead(200, { 'content-type': 'text/html' }).end('<article><p>The complete story.</p></article>');
    }
    res.end('<rss><channel><item><title>Story</title><link>/article</link><description>The subscribed excerpt.</description></item></channel></rss>');
  });
  await new Promise<void>((resolve) => feed.listen(0, '127.0.0.1', resolve));
  test.after(() => { feed.closeAllConnections(); feed.close(); });
  const inbox = t.topics.all().find(({ plugin }) => plugin === 'signals')!;
  const from = t.topics.create({ title: 'Initial topic' });
  const to = t.topics.create({ title: 'New group' });
  const { invoke } = t.host.runtime.get('entry');
  const url = 'http://127.0.0.1:' + (feed.address() as { port: number }).port;
  const { id: source } = await invoke('signals.source_add', { id: from.id, url }) as { id: string };
  const items = async (id: string) => (await invoke('signals.book', { id }) as { items: { id: string }[] }).items;
  const item = (await items(from.id))[0]!.id;

  type Reading = { doc: string; topicId: string; resource: string };
  type Card = { id: string; kind: string; locator?: unknown; entries: { id: string; body: string; history?: { body: string }[] }[] };
  const preview = await invoke('signals.read', { id: from.id, item, mode: 'preview' }) as Reading;
  assert.equal(preview.resource, topicPathResource(inbox.id, preview.doc));
  assert.equal(readFileSync(join(inbox.dir, preview.doc), 'utf8'), 'The subscribed excerpt.\n');
  assert.equal(articleReads, 0, 'preparing a note uses the existing subscription content');
  const card = await invoke('annotations.create', {
    id: inbox.id, resource: preview.resource, kind: 'comment', body: 'First note',
  }) as Card;
  assert.equal(card.kind, 'comment');
  assert.equal(card.locator, undefined);
  const result = await invoke('signals.direct_discuss', { id: from.id, item }) as { topicId: string; reference: { sourceTopicId: string } };
  assert.equal(result.topicId, from.id);
  assert.equal(result.reference.sourceTopicId, inbox.id);

  await invoke('signals.source_move', { source, topicId: to.id });
  assert.deepEqual(await items(from.id), []);
  assert.equal((await items(to.id))[0]!.id, item);
  assert.deepEqual(await invoke('signals.read', { id: to.id, item }), preview);
  assert.equal(articleReads, 1);
  assert.equal(readFileSync(join(inbox.dir, preview.doc), 'utf8'), 'The complete story.\n');
  const [relation] = (await invoke('works.list', { id: from.id, scope: 'own' })) as { url: string }[];
  assert.equal(relation!.url.split('?')[0], '#chat-' + inbox.id);
  const { detail } = await invoke('signals.inbox', { topicId: from.id, selected: item }) as {
    detail: { itemTopicId: string; resource: string }[];
  };
  assert.equal(detail[0]!.itemTopicId, to.id);
  assert.equal(detail[0]!.resource, preview.resource);

  await invoke('annotations.edit_entry', { id: inbox.id, annotationId: card.id, entryId: card.entries[0]!.id, body: 'Revised note' });
  const cards = async () => (await invoke('annotations.list', { topicId: inbox.id, resource: preview.resource }) as { cards: Card[] }).cards;
  assert.equal((await cards())[0]!.entries[0]!.body, 'Revised note');
  assert.equal((await cards())[0]!.entries[0]!.history![0]!.body, 'First note');
  assert.doesNotMatch(readFileSync(join(inbox.dir, 'signals.json'), 'utf8'), /Revised note|"notes"/);
  await invoke('signals.source_move', { source });
  assert.equal((await cards())[0]!.id, card.id);
  await invoke('signals.source_remove', { id: inbox.id, source });
  assert.equal((await items(inbox.id))[0]!.id, item);
  await invoke('annotations.remove', { id: inbox.id, annotationId: card.id });
  assert.deepEqual(await cards(), []);
  const globalDiscussion = await invoke('signals.discuss', { id: inbox.id, item }) as { topicId: string };
  assert.equal(t.topics.get(globalDiscussion.topicId)?.parentId, null);
});

/** An agent whose turns stay open until the test ends them, so a writeback can be made from inside one. */
function heldAgents(calls: { input: TurnInput; emit: InstanceContext['emit'] }[]): Plugin {
  return { name: 'held-agents', start(ctx) {
    ctx.implement('adapter', { name: 'held', adapter: { ...echoAdapter, open(c) {
      return { ...echoAdapter.open(c), send(input: TurnInput) { calls.push({ input, emit: c.emit }); } };
    } } });
  } };
}
const finish = ({ input, emit }: { input: TurnInput; emit: InstanceContext['emit'] }, text = 'NO_REPLY') => {
  emit({ type: 'text', turn: input.turnId, delta: text });
  emit({ type: 'turn_end', turn: input.turnId, outcome: 'completed' });
};

test('a summary request is an ordinary message; only a writeback naming it from the turn holding it settles it', async (test) => {
  const calls: { input: TurnInput; emit: InstanceContext['emit'] }[] = [];
  const t = await testHost(undefined, [heldAgents(calls)]);
  test.after(() => t.close());
  const inbox = t.topics.all().find(({ plugin }) => plugin === 'signals')!;
  const group = t.topics.create({ title: 'Group' });
  const { invoke } = t.host.runtime.get('entry');
  const first = t.members.save({ name: 'First', handle: 'first', adapter: 'held' });
  const second = t.members.save({ name: 'Second', handle: 'second', adapter: 'held' });
  const { id: item } = await invoke('signals.add', { id: group.id, title: 'Story', url: 'https://example.test/article' }) as { id: string };
  const trigger = (member: string) => invoke('signals.summarize', { id: group.id, item, member });
  const book = () => JSON.parse(readFileSync(join(inbox.dir, 'signals.json'), 'utf8'));
  const requested = () => book().items[0].summaryRequest as { messageId: string; by: string; replaces?: unknown } | undefined;
  const write = (request: string, member: typeof first, topicId = inbox.id) =>
    invoke('signals.set_summary', { item, request, text: 'Summary' }, { member, topicId });
  const waiting = (memberId: string) => t.a2a.pending({ topicId: inbox.id, memberId }).map(({ messageId }) => messageId);
  const detail = async () => (await invoke('signals.inbox', { topicId: inbox.id, selected: item }) as {
    detail: { aiSummary?: { text: string; by: string; request?: string; turnId?: string }; summaryPending?: string; summaryRequest?: string }[];
  }).detail[0]!;

  // 1. The request is the message the member reads: the same id, visible to the owner, addressed only to the member.
  await trigger(first.id);
  const one = requested()!;
  const message = t.messages.forMember('owner').get(one.messageId)!;
  assert.deepEqual([message.to, message.visibility], [[first.id], undefined]);
  assert.match(message.content, new RegExp(`request: ${one.messageId}`));
  assert.doesNotMatch(message.content, /NO_REPLY/);
  assert.deepEqual(waiting('owner'), [], 'it waits for the member, not in the owner inbox');
  assert.deepEqual([(await detail()).summaryPending, (await detail()).summaryRequest], [first.id, one.messageId]);
  await until(() => calls.length === 1, 'first starts on it');

  // 2. While first holds it, it is not reassigned; a writeback outside the turn's topic or for another id is refused.
  await assert.rejects(trigger(second.id), /正在处理这条请求/);
  assert.equal(requested()!.messageId, one.messageId);
  await assert.rejects(write(one.messageId, first, group.id), /在「信号」写回/);
  await assert.rejects(write('msg_unknown', first), /请求已失效/);
  await assert.rejects(write(one.messageId, second), /请求已失效/);
  const written = await write(one.messageId, first) as { request: string; turnId: string };
  assert.deepEqual([written.request, written.turnId], [one.messageId, calls[0]!.input.turnId]);
  assert.deepEqual(waiting(first.id), [], 'exactly that request is settled');
  await assert.rejects(write(one.messageId, first), /请求已失效/, 'a replay changes nothing');
  finish(calls[0]!);
  await until(() => !t.a2a.live(inbox.id).length, 'first ends');
  assert.equal((await detail()).aiSummary?.turnId, calls[0]!.input.turnId);

  // 3. Reassigning a request nobody holds settles the old one once the new one is sent.
  t.a2a.hold(true);
  await trigger(first.id);
  const old = requested()!.messageId;
  await trigger(second.id);
  const fresh = requested()!;
  assert.deepEqual([fresh.by, fresh.replaces], [second.id, undefined]);
  assert.deepEqual([waiting(first.id), waiting(second.id)], [[], [fresh.messageId]]);
  await assert.rejects(write(old, first), /请求已失效/);

  // 4. A send whose saving fails leaves the request it would replace in place.
  // A directory where the save stages its file fails it on every platform; a read-only folder does not on Windows.
  const staged = join(inbox.dir, 'signals.json.tmp');
  mkdirSync(staged);
  try {
    await assert.rejects(trigger(first.id), (error: NodeJS.ErrnoException) => error.path === staged);
  } finally {
    rmdirSync(staged);
  }
  assert.equal(requested()!.messageId, fresh.messageId);
  assert.deepEqual([waiting(first.id), waiting(second.id)], [[], [fresh.messageId]]);

  // 5. If the old request was never settled (the host stopped in between), the first writeback settles both.
  const stranded = t.a2a.send({ topicId: inbox.id, from: { kind: 'system', id: 'fixture' }, targets: [first.id], content: 'left over' }).message;
  const saved = book();
  saved.items[0].summaryRequest = { ...fresh, replaces: { messageId: stranded.id, by: first.id } };
  writeFileSync(join(inbox.dir, 'signals.json'), JSON.stringify(saved));
  t.a2a.hold(false);
  await until(() => calls.length >= 3, 'both members start');
  const secondCall = calls.find(({ input }) => t.a2a.live(inbox.id).some((turn) => turn.turnId === input.turnId && turn.memberId === second.id))!;
  await write(fresh.messageId, second);
  assert.deepEqual([waiting(first.id), waiting(second.id)], [[], []]);
  assert.equal(requested(), undefined);
  await assert.rejects(write(stranded.id, first), /请求已失效/);
  for (const call of calls.slice(1)) if (t.a2a.live(inbox.id).some((turn) => turn.turnId === call.input.turnId)) finish(call);
  assert.ok(secondCall);
  const shown = await detail();
  assert.deepEqual([shown.aiSummary?.by, shown.summaryPending], [second.id, undefined]);
});

test('the publisher PDF is archived once on request and shared read-only by its resource address', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const paper = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from([0, 255, 128, 13, 10, 7]), Buffer.from('\n%%EOF\n')]);
  const served = { page: 0, pdf: 0 };
  let extra = 0, body = paper, release: (() => void) | undefined;
  const site = createServer((req, res) => {
    if (req.url === '/abs/1') {
      served.page++;
      return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(
        '<head><meta content="/pdf/1?a=1&amp;b=2" name="citation_pdf_url"></head><article><p>The abstract in full.</p></article>');
    }
    if (req.url === '/pdf/1?a=1&b=2') {
      served.pdf++;
      res.writeHead(200, { 'content-type': 'application/pdf' });
      release = () => { res.end(body); };
      return;
    }
    res.end(`<rss><channel><item><title>Paper</title><link>/abs/1</link><description>The abstract.</description>
      <pubDate>${new Date(Date.UTC(2020, 0, 1)).toUTCString()}</pubDate></item>${Array.from({ length: extra }, (_, i) =>
        `<item><title>Later ${i}</title><link>/later/${i}</link></item>`).join('')}</channel></rss>`);
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  test.after(() => { site.closeAllConnections(); site.close(); });
  const url = 'http://127.0.0.1:' + (site.address() as { port: number }).port;
  const inbox = t.topics.all().find(({ plugin }) => plugin === 'signals')!;
  const group = t.topics.create({ title: 'Papers' });
  const { invoke } = t.host.runtime.get('entry');
  await invoke('signals.source_add', { id: group.id, url });
  await invoke('signals.refresh', { id: group.id });
  const { items: [{ id: item }] } = await invoke('signals.book', { id: group.id }) as { items: [{ id: string }] };
  type Archived = { resource: string; path: string; page: string; url: string; bytes: number; sha256: string };
  type Detail = { original?: Archived; archiving: boolean; originalError?: string; resource: string };
  const detail = async () => (await invoke('signals.inbox', { topicId: inbox.id, selected: item }) as { detail: [Detail] }).detail[0];

  const reading = await invoke('signals.read', { id: group.id, item }) as { doc: string; resource: string };
  const text = readFileSync(join(inbox.dir, reading.doc), 'utf8');
  const quote = await invoke('annotations.create', { id: inbox.id, resource: reading.resource, body: 'Check this', locator: { text: 'abstract' } }) as { id: string };
  assert.deepEqual([(await detail()).original, (await detail()).archiving, served.pdf], [undefined, false, 0], 'refreshing and reading archive nothing');
  assert.equal(existsSync(join(inbox.dir, 'signals/originals')), false);

  const archive = () => invoke('signals.archive', { id: group.id, item }) as Promise<Archived>;
  const both = Promise.all([archive(), archive()]);
  await until(() => !!release, 'the PDF request');
  assert.equal((await detail()).archiving, true);
  release!();
  const [original, same] = await both;
  assert.deepEqual(same, original);
  assert.deepEqual([original.resource, original.page, original.url, original.bytes, original.sha256], [
    topicPathResource(inbox.id, `signals/originals/${item}.pdf`), url + '/abs/1', url + '/pdf/1?a=1&b=2',
    paper.length, createHash('sha256').update(paper).digest('hex'),
  ]);
  body = Buffer.from('%PDF-1.7 a later version');
  assert.deepEqual(await archive(), original);
  assert.equal(served.pdf, 1, 'one download serves concurrent and later requests');
  assert.deepEqual(readFileSync(join(inbox.dir, original.path)), paper);
  assert.deepEqual(readdirSync(join(inbox.dir, 'signals/originals')), [item + '.pdf']);
  const shown = await detail();
  assert.deepEqual([shown.original!.resource, shown.archiving, shown.resource], [original.resource, false, reading.resource]);
  assert.equal(readFileSync(join(inbox.dir, reading.doc), 'utf8'), text);
  const { cards } = await invoke('annotations.list', { topicId: inbox.id, resource: reading.resource }) as { cards: { id: string }[] };
  assert.deepEqual(cards.map(({ id }) => id), [quote.id]);

  // Topics that reference 信号 open the one file in place; any other topic is sent to 信号.
  const open = (id: string) => invoke('works.resource', { id, resource: original.resource, sourceTopicId: id }) as Promise<{
    topicId?: string; content: string; open: { renderer: string }; capabilities: { editable: boolean };
  }>;
  for (const title of ['Diagram', 'Video']) {
    const topic = t.topics.create({ title });
    assert.equal((await open(topic.id)).topicId, inbox.id);
    await invoke('topics.ref_add', { id: topic.id, topicId: inbox.id });
    const view = await open(topic.id);
    assert.deepEqual([view.topicId, view.open.renderer, view.capabilities.editable], [undefined, 'pdf', false]);
    assert.deepEqual(Buffer.from(await (await fetch(t.host.url + view.content)).arrayBuffer()), paper);
    await assert.rejects(invoke('files.edit', { id: topic.id, resource: original.resource }), { status: 403 });
    assert.deepEqual(readdirSync(topic.dir).filter((name) => name === 'signals'), []);
  }
  await assert.rejects(invoke('files.remove', { id: inbox.id, root: '0', path: join(realpathSync.native(inbox.dir), original.path) }), { status: 403 });

  extra = 502;
  await invoke('signals.refresh', { id: group.id });
  assert.ok((await invoke('signals.book', { id: group.id }) as { items: { id: string }[] }).items.some(({ id }) => id === item));
});

test('an original that cannot be archived says why, leaves nothing behind and can be tried again', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const page = (pdf: string) => `<head><meta name="citation_pdf_url" content="${pdf}"></head>`;
  let abs: string | undefined = '<article>No file here.</article>';
  const site = createServer((req, res) => {
    if (req.url === '/abs') return res.writeHead(abs ? 200 : 503, { 'content-type': 'text/html' }).end(abs);
    if (req.url === '/login') return res.writeHead(200, { 'content-type': 'application/pdf' }).end('<html>Sign in</html>');
    if (req.url === '/cut') {
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': 4096 });
      return res.write('%PDF-1.7 half', () => res.destroy());
    }
    return res.writeHead(200, { 'content-type': 'application/pdf' }).end('%PDF-1.7 whole');
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  test.after(() => { site.closeAllConnections(); site.close(); });
  const url = 'http://127.0.0.1:' + (site.address() as { port: number }).port;
  const inbox = t.topics.all().find(({ plugin }) => plugin === 'signals')!;
  const { invoke } = t.host.runtime.get('entry');
  const { id: item } = await invoke('signals.add', { id: inbox.id, title: 'Paper', url: url + '/abs' }) as { id: string };
  const detail = async () => (await invoke('signals.inbox', { topicId: inbox.id, selected: item }) as {
    detail: [{ original?: unknown; archiving: boolean; originalError?: string; originalUrl: string }];
  }).detail[0];
  const archive = () => invoke('signals.archive', { id: inbox.id, item });
  for (const [served, reason] of [
    ['<article>No file here.</article>', /没有提供正式 PDF/], [undefined, /HTTP 503/], [page('/login'), /不是 PDF/], [page('/cut'), /下载中断/],
  ] as const) {
    abs = served;
    await assert.rejects(archive(), (error: Error & { status: number }) => error.status === 502 && reason.test(error.message));
    const shown = await detail();
    assert.match(shown.originalError!, reason);
    assert.deepEqual([shown.original, shown.archiving, shown.originalUrl], [undefined, false, url + '/abs']);
    assert.deepEqual(readdirSync(join(inbox.dir, 'signals/originals')), []);
  }
  abs = page('/whole');
  await archive();
  const shown = await detail();
  assert.ok(shown.original);
  assert.equal(shown.originalError, undefined);
});

test('notes protect older entries from the per-group retention limit', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const inbox = t.topics.all().find(({ plugin }) => plugin === 'signals')!;
  const { invoke } = t.host.runtime.get('entry');
  let count = 2;
  const feed = createServer((_req, res) => res.end('<rss><channel>' +
    Array.from({ length: count }, (_, i) => `<item><title>Story ${i}</title><link>https://example.test/${i}</link>
    <pubDate>${new Date(Date.UTC(2025, 0, 1 + i)).toUTCString()}</pubDate></item>`).join('') + '</channel></rss>'));
  await new Promise<void>((resolve) => feed.listen(0, '127.0.0.1', resolve));
  test.after(() => { feed.closeAllConnections(); feed.close(); });
  const url = 'http://127.0.0.1:' + (feed.address() as { port: number }).port;
  const items = async () => (await invoke('signals.book', { id: inbox.id }) as { items: { id: string; title: string }[] }).items;
  await invoke('signals.source_add', { id: inbox.id, url });
  const prior = await items(), kept = prior.find((i) => i.title === 'Story 0')!;
  const { resource } = await invoke('signals.read', { id: inbox.id, item: kept.id, mode: 'preview' }) as { resource: string };
  await invoke('annotations.create', { id: inbox.id, resource, body: 'Keep this' });
  count = 502;
  await invoke('signals.refresh', {});
  const all = await items();
  assert.equal(all.length, 501);
  assert.ok(all.some((i) => i.id === kept.id));
  assert.ok(!all.some((i) => i.title === 'Story 1'));
});

test('signals.inbox detail keeps a single detail head and wraps subsections in sections', () => {
  const pdl = JSON.parse(readFileSync(new URL('../src/plugins/signals/console/pdl.json', import.meta.url), 'utf8')) as {
    views: { 'signals.inbox': { blocks: Array<Record<string, unknown>> } };
  };
  const split = pdl.views['signals.inbox'].blocks.find((block) => block.type === 'split') as {
    left: Array<Record<string, unknown>>;
    right: Array<Record<string, unknown>>;
  };
  const heads = [...split.left, ...split.right].filter((block) => block.type === 'head');
  assert.equal(heads.length, 1);
  assert.equal(heads[0]!.variant, 'detail');
  assert.equal(heads[0]!.title, '$.detail.title');

  const leftSections = split.left.filter((block) => block.type === 'section');
  assert.deepEqual(leftSections.map((section) => [section.title, section.keep]), [
    ['t:signals.originalFile', undefined],
    ['t:signals.body', true],
  ]);

  const rightSections = split.right.filter((block) => block.type === 'section');
  assert.deepEqual(rightSections.map((section) => [section.title, section.keep]), [
    ['t:signals.relatedTopics', undefined],
    ['t:signals.summary', true],
    ['t:signals.notes', undefined],
  ]);
});
