import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { readFeed } from '../src/plugins/signals/content.ts';
import { topicPathResource } from '../src/core/resource.ts';
import { queryScope } from '../src/core/push.ts';
import { testHost } from './helpers.ts';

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

test('one summary request grants writeback to the selected member for that article and attempt only', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  t.a2a.hold(true);
  const inbox = t.topics.all().find(({ plugin }) => plugin === 'signals')!;
  const group = t.topics.create({ title: 'Group' });
  const { invoke } = t.host.runtime.get('entry');
  const first = t.members.save({ name: 'First', handle: 'first', adapter: 'echo' });
  const second = t.members.save({ name: 'Second', handle: 'second', adapter: 'echo' });
  const { id: item } = await invoke('signals.add', { id: group.id, title: 'Story', url: 'https://example.test/article' }) as { id: string };
  const trigger = (member: string) => invoke('signals.summarize', { id: group.id, item, member });
  const pending = () => JSON.parse(readFileSync(join(inbox.dir, 'signals.json'), 'utf8')).items[0].summaryRequest.id as string;
  const write = (request: string, member: typeof first, topicId = inbox.id) =>
    invoke('signals.set_summary', { item, request, text: 'Summary' }, { member, topicId });
  const pushed: { detail: { aiSummary?: { text: string } }[] }[] = [];
  t.watchPush('signals.inbox', (data) => { const change = data as { op: string; items: typeof pushed }; if (change.op === 'replace') pushed.push(change.items[0]!); });
  await invoke('signals.inbox', { topicId: inbox.id, selected: item });   /* a console holds this view */
  await trigger(first.id);
  const stale = pending();
  assert.equal(t.a2a.unread(inbox.id)[0]?.memberId, first.id);
  await trigger(second.id);
  const request = pending();
  await assert.rejects(write(stale, first), /请求已失效/);
  await assert.rejects(write(request, first), /请求已失效/);
  await assert.rejects(write(request, second, group.id), /在「信号」写回/);
  await write(request, second);
  await assert.rejects(write(request, second), /请求已失效/);
  const { detail: [detail] } = await invoke('signals.inbox', { topicId: inbox.id, selected: item }) as {
    detail: { aiSummary: { text: string; by: string }; summaryPending?: string; digestBy?: string }[];
  };
  assert.equal(detail!.aiSummary.text, 'Summary');
  assert.equal(detail!.aiSummary.by, second.id);
  assert.equal(detail!.summaryPending, undefined);
  assert.equal(detail!.digestBy, undefined);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(pushed.at(-1)?.detail[0]?.aiSummary?.text, 'Summary', 'the summary written back is pushed to the held view');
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
    ['t:signals.body', true],
  ]);

  const rightSections = split.right.filter((block) => block.type === 'section');
  assert.deepEqual(rightSections.map((section) => [section.title, section.keep]), [
    ['t:signals.relatedTopics', undefined],
    ['t:signals.summary', true],
    ['t:signals.notes', undefined],
  ]);
});
