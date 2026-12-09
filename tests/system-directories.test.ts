import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { openHome, prepareHome, updateEnvFile } from '../src/core/home.ts';
import { startHost } from '../src/main.ts';
import { plainFetch, testDirectory, testHost } from './helpers.ts';

test('prepareHome migrates topics on next startup, preserves data, skips --check, and emits notice', async () => {
  const homeDir = testDirectory('hostlet-mig-topics-home-');
  const nextTopics = testDirectory('hostlet-mig-topics-dst-');
  const t1 = await testHost(homeDir);
  let topicId = '';
  try {
    const topic = t1.topics.create({ title: 'Migrated Topic' });
    topicId = topic.id;
    writeFileSync(join(topic.dir, 'artifacts', 'guide.md'), '# Keep me\n', 'utf8');
    await t1.host.runtime.get('entry').invoke('memory.note_add', { topicId, text: 'Note survives migration' }, {});

    const origin = t1.host.url;
    const putRes = await plainFetch(origin + '/api/host/paths', {
      method: 'PUT',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'topics', path: nextTopics }),
    });
    assert.equal(putRes.status, 200);
    const putBody = await putRes.json() as { restartRequired: boolean; configured: { topics: string } };
    assert.equal(putBody.restartRequired, true);
    assert.equal(putBody.configured.topics, resolve(nextTopics));

    // `--check` must NOT execute the pending migration.
    const checked = await prepareHome(['--home', homeDir, '--check']);
    assert.equal(checked.topicsDir, resolve(homeDir, 'topics'));
    assert.ok(existsSync(join(homeDir, 'pending-migration.json')));
  } finally {
    await t1.host.stop();
  }

  // Next real start executes migration before booting services.
  const prevPort = process.env.HOSTLET_PORT;
  process.env.HOSTLET_PORT = '0';
  const host2 = await startHost(['--home', homeDir]);
  if (prevPort === undefined) delete process.env.HOSTLET_PORT;
  else process.env.HOSTLET_PORT = prevPort;
  try {
    assert.equal(host2.home.topicsDir, resolve(nextTopics));
    const topic = host2.runtime.get('topics').get(topicId);
    assert.ok(topic);
    assert.equal(topic.title, 'Migrated Topic');
    assert.equal(topic.dir, resolve(nextTopics, topicId));
    assert.equal(readFileSync(join(topic.dir, 'artifacts', 'guide.md'), 'utf8'), '# Keep me\n');
    assert.ok(existsSync(join(nextTopics, topicId, 'notes.jsonl')));

    const notice = host2.runtime.get('notices').list().find((n) => n.key === 'storage:migration:topics');
    assert.ok(notice);
    assert.match(notice.text, /迁移到/);
    assert.ok(!existsSync(join(homeDir, 'pending-migration.json')));
  } finally {
    await host2.stop();
  }
});

test('prepareHome migrates runtime data directory on startup while keeping bootstrap pointer and env', async () => {
  const bootstrap = testDirectory('hostlet-mig-home-src-');
  const nextHome = testDirectory('hostlet-mig-home-dst-');
  updateEnvFile(join(bootstrap, '.env'), 'HOSTLET_TEST_MARKER', 'keep-me');

  const t1 = await testHost(bootstrap);
  let topicId = '';
  try {
    t1.members.save({ name: 'Atlas', handle: 'atlas', adapter: 'echo' });
    topicId = t1.topics.create({ title: 'Home Move Topic' }).id;
    t1.config.set('settings', 'topics.maxDepth', 9);
    t1.host.home.setLocation('home', nextHome);
  } finally {
    await t1.host.stop();
  }

  const prevPort = process.env.HOSTLET_PORT;
  process.env.HOSTLET_PORT = '0';
  const host2 = await startHost(['--home', bootstrap]);
  if (prevPort === undefined) delete process.env.HOSTLET_PORT;
  else process.env.HOSTLET_PORT = prevPort;
  try {
    assert.equal(host2.home.root, resolve(nextHome));
    assert.equal(host2.home.topicsDir, resolve(nextHome, 'topics'));
    assert.equal(host2.home.env.HOSTLET_TEST_MARKER, 'keep-me');
    assert.equal(host2.runtime.get('config').get('settings', 'topics.maxDepth'), 9);
    assert.ok(host2.runtime.get('members').list().some((m) => m.handle === 'atlas'));
    assert.equal(host2.runtime.get('topics').get(topicId)?.title, 'Home Move Topic');
    assert.match(readFileSync(join(bootstrap, '.env'), 'utf8'), /HOSTLET_HOME=/);

    const notice = host2.runtime.get('notices').list().find((n) => n.key === 'storage:migration:home');
    assert.ok(notice);
    assert.match(notice.text, /迁移到/);
  } finally {
    await host2.stop();
  }
});

test('while a start copies the home to its new place, no other host can start on either place', async () => {
  const source = testDirectory('hostlet-lock-src-');
  const target = testDirectory('hostlet-lock-dst-');
  const first = await testHost(source);
  for (let i = 0; i < 30; i++) writeFileSync(join(source, `file-${i}.txt`), `content ${i}`);
  first.host.home.setLocation('home', target);
  await first.host.stop();

  // The copy takes a while (a delay per file); meanwhile both places are taken.
  const moving = startHost(['--home', source], [], { forceCopy: true, copyDelayMs: 40, timeoutMs: 30_000 });
  const deadline = Date.now() + 10_000;
  while (!readdirSync(target).length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(readdirSync(target).length > 0, 'the copy has started');
  await assert.rejects(startHost(['--home', target]), /already running/);
  await assert.rejects(startHost(['--home', source]), /already running/);

  const moved = await moving;
  try {
    assert.equal(moved.home.root, resolve(target));
    assert.equal(readFileSync(join(target, 'file-29.txt'), 'utf8'), 'content 29');
    // Running on the new place, it holds that one and has let the old one go.
    await assert.rejects(startHost(['--home', target]), /already running/);
    assert.equal(existsSync(join(target, 'host.lock')), false);
  } finally {
    await moved.stop();
  }
});

test('cross-device copy path succeeds and timeout aborts cleanly without blocking startup', async () => {
  // 1) Cross-device copy path succeeds cleanly.
  const okHome = testDirectory('hostlet-copy-ok-home-');
  const okDst = testDirectory('hostlet-copy-ok-dst-');
  const initialOk = openHome(['--home', okHome]);
  mkdirSync(join(initialOk.topicsDir, 'top_demo', 'artifacts'), { recursive: true });
  writeFileSync(join(initialOk.topicsDir, 'top_demo', 'artifacts', 'doc.md'), 'hello copy', 'utf8');
  initialOk.setLocation('topics', okDst);

  const migrated = await prepareHome(['--home', okHome], { forceCopy: true, timeoutMs: 10_000 });
  assert.equal(migrated.topicsDir, resolve(okDst));
  assert.equal(readFileSync(join(okDst, 'top_demo', 'artifacts', 'doc.md'), 'utf8'), 'hello copy');
  assert.equal(migrated.migrations[0]?.ok, true);

  // 2) Timeout during streaming copy preserves original data, cleans partial target, boots normally, and notifies owner.
  const slowHome = testDirectory('hostlet-copy-slow-home-');
  const slowDst = testDirectory('hostlet-copy-slow-dst-');
  const tSlow = await testHost(slowHome);
  let topicId = '';
  try {
    const topic = tSlow.topics.create({ title: 'Untouched On Timeout' });
    topicId = topic.id;
    writeFileSync(join(topic.dir, 'artifacts', 'a.txt'), 'file-a', 'utf8');
    writeFileSync(join(topic.dir, 'artifacts', 'b.txt'), 'file-b', 'utf8');
    tSlow.host.home.setLocation('topics', slowDst);
  } finally {
    await tSlow.host.stop();
  }

  const prevPort = process.env.HOSTLET_PORT;
  process.env.HOSTLET_PORT = '0';
  const recovered = await startHost(['--home', slowHome], [], { forceCopy: true, copyDelayMs: 80, timeoutMs: 25 });
  if (prevPort === undefined) delete process.env.HOSTLET_PORT;
  else process.env.HOSTLET_PORT = prevPort;
  try {
    // Still running on original topicsDir with all original data intact.
    assert.equal(recovered.home.topicsDir, resolve(slowHome, 'topics'));
    assert.equal(recovered.runtime.get('topics').get(topicId)?.title, 'Untouched On Timeout');
    assert.equal(readFileSync(join(slowHome, 'topics', topicId, 'artifacts', 'a.txt'), 'utf8'), 'file-a');
    // Partial files in destination were cleaned up.
    assert.deepEqual(readdirSync(slowDst), []);
    // Pending migration marker consumed so next restart does not loop.
    assert.ok(!existsSync(join(slowHome, 'pending-migration.json')));
    // Owner warning notice emitted.
    const notice = recovered.runtime.get('notices').list().find((n) => n.key === 'storage:migration:topics');
    assert.ok(notice);
    assert.match(notice.text, /超时/);
  } finally {
    await recovered.stop();
  }
});

test('host.paths_set validates empty/non-overlapping targets, supports cancel, and handles non-empty target on boot', async () => {
  const homeDir = testDirectory('hostlet-val-home-');
  const t = await testHost(homeDir);
  const nextTopics = testDirectory('hostlet-val-dst-');
  try {
    const origin = t.host.url;
    const url = origin + '/api/host/paths';
    const put = (body: unknown, headers: Record<string, string> = { origin }) =>
      plainFetch(url, { method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });

    // Loopback same-origin enforcement.
    assert.equal((await put({ target: 'topics', path: testDirectory('nope-') }, {})).status, 403);
    assert.equal((await put({ target: 'topics', path: testDirectory('nope-') }, { origin: 'https://elsewhere.invalid' })).status, 403);

    // Relative path rejected.
    assert.equal((await put({ target: 'topics', path: 'relative/path' })).status, 400);

    // Overlapping subpath rejected.
    assert.equal((await put({ target: 'topics', path: join(t.host.home.topicsDir, 'nested') })).status, 400);

    // Regular file rejected.
    const notDir = join(t.host.home.root, 'plain-file.txt');
    writeFileSync(notDir, 'hello', 'utf8');
    assert.equal((await put({ target: 'topics', path: notDir })).status, 400);

    // Non-empty directory rejected at save time.
    const occupied = testDirectory('hostlet-occupied-');
    writeFileSync(join(occupied, 'existing.txt'), 'occupied', 'utf8');
    assert.equal((await put({ target: 'topics', path: occupied })).status, 400);

    // Schedule valid empty target, then cancel by passing active path.
    assert.equal((await put({ target: 'topics', path: nextTopics })).status, 200);
    const paths1 = await (await fetch(origin + '/api/host/paths')).json() as { configured: { topics: string } };
    assert.equal(paths1.configured.topics, resolve(nextTopics));

    const cancelRes = await put({ target: 'topics', path: t.host.home.topicsDir });
    assert.equal(cancelRes.status, 200);
    const cancelBody = await cancelRes.json() as { restartRequired: boolean; configured: { topics: string } };
    assert.equal(cancelBody.restartRequired, false);
    assert.equal(cancelBody.configured.topics, t.host.home.topicsDir);

    // Re-schedule, then pollute target before restart -> startup must not fail and must emit notice.
    assert.equal((await put({ target: 'topics', path: nextTopics })).status, 200);
    writeFileSync(join(nextTopics, 'surprise.txt'), 'do not clobber', 'utf8');
  } finally {
    await t.host.stop();
  }

  const prevPort = process.env.HOSTLET_PORT;
  process.env.HOSTLET_PORT = '0';
  const booted = await startHost(['--home', homeDir]);
  if (prevPort === undefined) delete process.env.HOSTLET_PORT;
  else process.env.HOSTLET_PORT = prevPort;
  try {
    assert.equal(booted.home.topicsDir, resolve(homeDir, 'topics'));
    assert.equal(readFileSync(join(nextTopics, 'surprise.txt'), 'utf8'), 'do not clobber');
    const notice = booted.runtime.get('notices').list().find((n) => n.key === 'storage:migration:topics');
    assert.ok(notice);
    assert.match(notice.text, /目标目录不为空/);
  } finally {
    await booted.stop();
  }
});

test('core config exposes presets, units, managedBy, section and enforces maximum', async () => {
  const t = await testHost();
  try {
    const res = await fetch(t.host.url + '/api/config');
    const body = await res.json() as {
      groups: Array<{ fields: Array<{ key: string; minimum?: number; maximum?: number; presets?: number[]; unit?: string; managedBy?: string; section?: string }> }>;
    };
    const byKey = new Map(body.groups.flatMap((group) => group.fields).map((entry) => [entry.key, entry]));
    assert.equal(byKey.get('host.lang')?.section, 'general');
    assert.equal(byKey.get('owner.name')?.managedBy, 'members.owner_set');
    assert.equal(byKey.get('owner.handle')?.managedBy, 'members.owner_set');
    assert.equal(byKey.get('plugins.disabled')?.managedBy, 'host.plugin_switch');
    assert.equal(byKey.get('storage.logKeepDays')?.section, 'storage');
    assert.equal(byKey.get('storage.logKeepDays')?.unit, 'days');
    assert.ok(byKey.get('storage.logKeepDays')?.presets?.includes(30));
    assert.equal(byKey.get('topics.maxDepth')?.maximum, 20);

    const tooBig = await fetch(t.host.url + '/api/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'settings', updates: { 'topics.maxDepth': 999 } }),
    });
    assert.equal(tooBig.status, 400);

    const ok = await fetch(t.host.url + '/api/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'settings', updates: { 'topics.maxDepth': 8 } }),
    });
    assert.equal(ok.status, 200);
  } finally {
    await t.close();
  }
});

test('console.pick_directory enforces localPage and returns picked or cancelled path on macOS', async (tc) => {
  const t = await testHost();
  try {
    const origin = t.host.url;
    const url = origin + '/api/console/directory/pick';
    const post = (body: unknown, headers: Record<string, string> = { origin }) =>
      plainFetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });

    assert.equal((await post({}, {})).status, 403);
    assert.equal((await post({}, { origin: 'https://elsewhere.invalid' })).status, 403);

    const member = t.members.save({ name: 'Member', handle: 'member', adapter: 'echo' });
    const topic = t.topics.create({ title: 'Picker boundary' });
    await assert.rejects(t.host.runtime.get('entry').invoke('console.pick_directory', {}, { member, topicId: topic.id }), { status: 403 });

    if (process.platform === 'darwin') {
      const pickedDir = testDirectory('hostlet-picked-');
      mkdirSync(pickedDir, { recursive: true });
      let reply = `${pickedDir}/\n`;
      const execFile = childProcess.execFile;
      tc.mock.method(childProcess, 'execFile', ((command: string, args: string[], options: childProcess.ExecFileOptionsWithStringEncoding,
        done: (error: childProcess.ExecFileException | null, stdout: string, stderr: string) => void) => {
        if (command === '/usr/bin/osascript') {
          queueMicrotask(() => done(null, reply, ''));
          return;
        }
        return execFile(command, args, options, done);
      }) as typeof childProcess.execFile);

      const picked = await (await post({ title: 'Choose data dir', initial: t.host.home.root })).json() as { path: string | null };
      assert.equal(picked.path, resolve(pickedDir));

      reply = '';
      const cancelled = await (await post({ title: 'Choose data dir' })).json() as { path: string | null };
      assert.equal(cancelled.path, null);
    }
  } finally {
    await t.close();
  }
});

test('the file picker returns only the chosen host paths and their file URLs to a local page', async (tc) => {
  const t = await testHost();
  try {
    const origin = t.host.url;
    const pick = (page = origin) => plainFetch(origin + '/api/console/files/pick', {
      method: 'POST', headers: { origin: page, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '选择文件', accept: '.md,.tar.gz', multiple: true }),
    });
    assert.equal((await pick('https://elsewhere.invalid')).status, 403);
    const member = t.members.save({ name: 'Member', handle: 'member', adapter: 'echo' });
    const topic = t.topics.create({ title: 'Native file picker' });
    await assert.rejects(t.host.runtime.get('entry').invoke('console.pick_files', {}, { member, topicId: topic.id }), { status: 403 });

    const names = ['资料 #100%.md', process.platform === 'win32' ? 'a b.tar.gz' : 'a\nb.tar.gz'];
    const paths = names.map((name) => join(t.host.home.root, name));
    let cancel = false;
    const original = childProcess.execFile;
    tc.mock.method(childProcess, 'execFile', ((command: string, args: string[], options: childProcess.ExecFileOptionsWithStringEncoding,
      done: (error: childProcess.ExecFileException | null, stdout: string, stderr: string) => void) => {
      let output: string;
      if (command === '/usr/bin/osascript') {
        assert.deepEqual(args.slice(args.indexOf('--') + 1), ['选择文件', 'true', 'md', 'gz']);
        output = JSON.stringify(cancel ? [] : paths);
      } else if (command === 'powershell.exe' && options.env?.HOSTLET_PICK_TITLE) {
        assert.equal(options.env.HOSTLET_PICK_MULTIPLE, 'true');
        assert.equal(options.env.HOSTLET_PICK_FILTER, '*.md;*.tar.gz|*.md;*.tar.gz');
        output = cancel ? '' : JSON.stringify(paths);
      } else if (command === 'zenity') {
        const separator = args.find(arg => arg.startsWith('--separator='))!.slice('--separator='.length);
        if (cancel) return queueMicrotask(() => done(Object.assign(new Error('cancelled'), { code: 1 }), '', ''));
        output = paths.join(separator);
      } else return original(command, args, options, done);
      queueMicrotask(() => done(null, output + '\n', ''));
    }) as typeof childProcess.execFile);
    const selected = await pick();
    assert.equal(selected.status, 200);
    assert.deepEqual(await selected.json(), paths.map((path) => ({ path, url: pathToFileURL(path).href })));
    cancel = true;
    assert.deepEqual(await (await pick()).json(), []);
  } finally {
    await t.close();
  }
});
