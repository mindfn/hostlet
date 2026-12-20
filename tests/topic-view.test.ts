import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { FSWatcher, WatchListener, WatchOptionsWithStringEncoding } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { testDirectory, testHost, until } from './helpers.ts';

const basic = (title = '看板') => ({ version: 1, title, blocks: [{ type: 'text', text: title }] });
const write = (dir: string, path: string, value: unknown) => fs.writeFileSync(join(dir, path), JSON.stringify(value));
const fixture = (name: string) => fs.readFileSync(new URL('./fixtures/topic-view/' + name, import.meta.url), 'utf8');
async function request(url: string, method = 'GET', body?: unknown) {
  const response = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

test('a view reads local data, snapshots disk edits, and rolls back an observed version without rewriting data', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: '展会' });
  const dir = topic.dir, url = t.host.url + '/api/topics/' + topic.id + '/view';
  assert.equal((await request(url)).body.exists, false);
  fs.mkdirSync(join(dir, 'data'));
  fs.writeFileSync(join(dir, 'data/board.json'), fixture('board.json'));
  const spec = JSON.parse(fixture('view.json'));
  const first = (await request(url, 'PUT', spec)).body;
  assert.equal(first.error, undefined);
  assert.equal(first.data.board.items[1].id, 'light');
  assert.equal(first.canUndo, false);
  assert.equal((await request(url)).body.revision, first.revision);
  const updated = { ...first.data.board, summary: '有更改' };
  write(dir, 'data/board.json', updated);
  const dataChange = (await request(url)).body;
  assert.notEqual(dataChange.revision, first.revision);
  assert.equal(dataChange.viewRevision, first.viewRevision);
  assert.equal(dataChange.canUndo, false);

  write(dir, 'view.json', { ...spec, title: '新标题' });
  const onDisk = (await request(url)).body;
  assert.equal(onDisk.canUndo, true);
  fs.writeFileSync(join(dir, 'view.json'), '{');
  const invalid = (await request(url + '?history=true')).body;
  assert.equal(invalid.error.code, 'json');
  assert.equal(invalid.history[0].revision, onDisk.viewRevision);
  assert.equal((await request(url + '/undo', 'POST', { expect: first.viewRevision })).status, 409);
  const restored = (await request(url + '/undo', 'POST', { revision: onDisk.viewRevision, expect: invalid.viewRevision })).body;
  assert.equal(restored.spec.title, '新标题');
  assert.deepEqual(restored.data.board, updated);
  assert.equal((await request(url + '/undo', 'POST')).body.spec.title, spec.title);

  for (let i = 1; i <= 24; i++) assert.equal((await request(url, 'PUT', basic('视图 ' + i))).body.error, undefined);
  const lines = fs.readFileSync(join(dir, '.view-history.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 20);
  assert.equal((await request(url + '?history=true')).body.history.length, 19);
  t.topics.archive(topic.id);
  assert.equal((await request(url)).body.spec.title, '视图 24');
  assert.equal((await request(url + '/undo', 'POST')).status, 400);
});

test('topic view files stay inside their bounds and embedded files stay inside files/', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: '文件边界' }), outside = testDirectory('outside-');
  const dir = topic.dir, url = t.host.url + '/api/topics/' + topic.id + '/view';
  fs.mkdirSync(join(dir, 'data'));
  write(outside, 'outside.json', { text: '测试范围之外' });
  fs.symlinkSync(join(outside, 'outside.json'), join(dir, 'data/outside.json'));
  fs.symlinkSync(join(dir, 'topic.json'), join(dir, 'data/metadata.json'));
  fs.symlinkSync(outside, join(dir, 'data/elsewhere'), 'dir');
  const good = (await request(url, 'PUT', basic())).body;
  for (const path of ['../outside.json', '/outside.json', 'data/../topic.json', 'topic.json', 'channel.jsonl', 'traces/turn_1.json', '.view-history.jsonl',
    'data/.hidden.json', 'data/outside.json', 'data/metadata.json', 'data/elsewhere/outside.json']) {
    const issue = (await request(url, 'PUT', { ...basic(), data: { invalid: { file: path } } })).body;
    assert.equal(issue.error.code, 'path', path);
    assert.equal((await request(url)).body.revision, good.revision, 'refused PUT leaves the file intact');
  }
  write(dir, 'data/large.json', { text: 'x'.repeat(1024 * 1024) });
  write(dir, 'view.json', { ...basic(), data: { large: { file: 'data/large.json' } } });
  assert.equal((await request(url)).body.error.code, 'size');
  fs.writeFileSync(join(dir, 'view.json'), ' '.repeat(256 * 1024 + 1));
  assert.equal((await request(url)).body.error.code, 'size');
  let nested: unknown = '深';
  for (let i = 0; i < 34; i++) nested = { next: nested };
  write(dir, 'view.json', { ...basic(), state: { nested } });
  assert.equal((await request(url)).body.error.code, 'depth');
  write(dir, 'view.json', { ...basic(), blocks: Array.from({ length: 2001 }, () => ({ type: 'text' })) });
  assert.equal((await request(url)).body.error.code, 'nodes');

  fs.writeFileSync(join(dir, 'artifacts/preview.html'), '<h1>主题内嵌文件</h1>');
  fs.symlinkSync(join(dir, 'topic.json'), join(dir, 'artifacts/metadata.json'));
  const ref = (path: string) => url + '/files/' + encodeURIComponent(path);
  const frame = await fetch(ref('artifacts/preview.html'));
  assert.equal(frame.status, 200);
  assert.match(frame.headers.get('content-security-policy')!, /^sandbox /);
  assert.match(await frame.text(), /主题内嵌文件/);
  for (const path of ['artifacts/../topic.json', 'artifacts/metadata.json', 'data/outside.json', 'artifacts/.anything.html']) {
    assert.equal((await fetch(ref(path))).status, 400, path);
  }
  write(dir, 'view.json', { ...basic(), blocks: [{ type: 'frame', src: 'artifacts/metadata.json' }] });
  assert.equal((await request(url)).body.error.code, 'path');
});

async function events(url: string) {
  const controller = new AbortController();
  const response = await fetch(url + '/api/events', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let received = '';
  const next = async (kind: string) => {
    const pattern = new RegExp('event: ' + kind.replaceAll('.', '\\.') + '\\ndata: (.+)\\n\\n');
    for (;;) {
      const match = pattern.exec(received);
      if (match) { received = received.slice(match.index + match[0].length); return JSON.parse(match[1]!); }
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      received += chunk.value;
    }
  };
  const { id } = await next('push.connected');
  return { id, next, close: () => controller.abort(), follow: (topicId: string | null) =>
    request(url + '/api/console/view/watch', 'PUT', { client: id, topicId }) };
}

test('leaving a viewless topic skips the watcher and a view created during setup is discovered', async (test) => {
  const t = await testHost();
  const first = t.topics.create({ title: '路过' }), second = t.topics.create({ title: '停留' });
  const client = await events(t.host.url);
  const follow = (topicId: string | null) => t.host.runtime.get('entry').invoke('topic_view.watch', { client: client.id, topicId });
  const watch = test.mock.method(fs, 'watch');
  syncBuiltinESMExports();
  test.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await follow(first.id);
    await follow(second.id);
    assert.equal(watch.mock.callCount(), 0, 'neither PUT opens a watcher');
    const change = client.next('topic.view');
    write(second.dir, 'view.json', basic('新视图'));
    test.mock.timers.tick(200);
    assert.deepEqual(watch.mock.calls.map(c => c.arguments[0]), [fs.realpathSync(second.dir)]);
    const pushed = await change;
    assert.equal(pushed.scope, second.id);
    assert.equal(pushed.items[0].spec.title, '新视图', 'the view comes pushed whole');
    await follow(null);
  } finally {
    client.close();
    test.mock.timers.reset();
    test.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('view watches share directories across open consoles and close on switch and disconnect', async (test) => {
  const t = await testHost();
  const topic = t.topics.create({ title: '正在查看' }), next = t.topics.create({ title: '另一个主题' });
  fs.mkdirSync(join(topic.dir, 'data'));
  write(topic.dir, 'data/board.json', { version: 0 });
  write(topic.dir, 'data/next.json', { version: 1 });
  write(topic.dir, 'view.json', { ...basic(), data: { board: { file: 'data/board.json' } } });
  t.members.save({ name: '回声', handle: 'echo', adapter: 'echo' });
  const watched = new Map<FSWatcher, { path: string; notify: WatchListener<string> }>();
  const opens = test.mock.method(fs, 'openSync');
  const original = fs.watch;
  const dir = fs.realpathSync(topic.dir);
  test.mock.method(fs, 'watch', (path: string, options: WatchOptionsWithStringEncoding, fn: WatchListener<string>) => {
    // Simulate an external edit while fs.watch is opening, before it can deliver any events.
    if (path === join(dir, 'data')) fs.renameSync(join(path, 'next.json'), join(path, 'board.json'));
    const watcher = original(path, options);
    watched.set(watcher, { path, notify: fn });
    watcher.once('close', () => watched.delete(watcher));
    return watcher;
  });
  syncBuiltinESMExports();
  const one = await events(t.host.url), two = await events(t.host.url);
  const reads = (path: string) => opens.mock.calls.filter(c => c.arguments[0] === join(dir, path)).length;
  try {
    assert.equal(watched.size, 0);
    const current = (await one.follow(topic.id)).body.snapshot;
    assert.deepEqual([reads('view.json'), reads('data/board.json')], [1, 1], 'one inspection for the watch and its snapshot');
    assert.deepEqual(current.data.board, { version: 1 });
    assert.equal(current.canUndo, false);
    assert.equal('paths' in current || 'snap' in current, false);
    write(topic.dir, 'data/board.json', { version: 2 });
    const another = (await two.follow(topic.id)).body.snapshot;
    assert.deepEqual(another.data.board, { version: 2 }, 'a second client reads fresh data before the queued refresh');
    assert.notEqual(another.revision, current.revision);
    assert.equal(watched.size, 2, 'topic and data directory, shared by both connections');
    const incoming = one.next('topic.view');
    const dataWatch = Array.from(watched.values()).find(({ path }) => path === fs.realpathSync(join(topic.dir, 'data')))!;
    dataWatch.notify('change', 'board.json');
    const changed = await incoming;
    assert.deepEqual([changed.op, changed.scope], ['replace', topic.id]);
    assert.deepEqual(changed.items, [another], 'the first client is pushed what the second one read');
    assert.deepEqual(await two.next('topic.view'), changed);
    const afterTurn = two.next('topic.view');
    write(topic.dir, 'view.json', basic('回合补查'));
    t.say(topic.id, '@echo 看看文件');
    const fromTurn = await afterTurn;
    assert.equal(fromTurn.scope, topic.id);
    assert.equal(fromTurn.items[0].spec.title, '回合补查');
    await until(() => watched.size === 1, 'the data directory is no longer referenced');
    assert.equal((await one.follow(next.id)).body.snapshot.exists, false);
    await until(() => watched.size === 2, 'the other connection still holds the first topic');
    two.close();
    await until(() => watched.size === 1, 'old topic watches released on disconnect');
    assert.equal(Array.from(watched.values())[0]?.path, fs.realpathSync(next.dir));
    await one.follow(null);
    await until(() => watched.size === 0, 'no watches remain after leaving the topic page');
    const before = reads('view.json');
    assert.deepEqual((await two.follow(topic.id)).body, { watching: false, snapshot: null });
    assert.equal(reads('view.json'), before, 'a disconnected client does no disk work');
  } finally {
    one.close();
    two.close();
    test.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
