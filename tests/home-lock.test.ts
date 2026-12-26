import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import {
  chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { openHome, updateEnvFile, validateMigrationTarget } from '../src/core/home.ts';
import { startHost } from '../src/main.ts';
import { testDirectory, until } from './helpers.ts';

const start = (path: string) => startHost(['--home', path]);
const lockId = (path: string) => statSync(join(path, '.hostlet.lock'), { bigint: true }).ino;

test('TCP, a desktop socket and --check contend on the real directory even with a read-only parent', async () => {
  const parent = testDirectory('home-parent-');
  const root = join(parent, 'writable');
  const alias = join(parent, 'alias');
  mkdirSync(root);
  symlinkSync(root, alias, 'junction');
  const previous = process.env.HOSTLET_LISTEN;
  if (process.platform !== 'win32') chmodSync(parent, 0o555);
  try {
    delete process.env.HOSTLET_LISTEN;
    const host = await start(alias);
    try {
      const pending = join(root, 'pending-migration.json');
      const next = join(testDirectory('move-'), 'target');
      host.home.setLocation('home', next);
      const before = readFileSync(pending, 'utf8');
      process.env.HOSTLET_LISTEN = join(parent, 'other.sock');
      await assert.rejects(start(root), /already running/);
      await assert.rejects(startHost(['--home', alias, '--check']), /already running/);
      assert.equal(readFileSync(pending, 'utf8'), before);
      assert.ok(!existsSync(next));
      assert.ok(existsSync(join(root, 'hostlet.db')));
      host.home.setLocation('home', alias);
    } finally {
      await host.stop();
    }
    assert.deepEqual(readdirSync(parent).sort(), ['alias', 'writable']);
    delete process.env.HOSTLET_LISTEN;
    await (await start(root)).stop();
  } finally {
    if (process.platform !== 'win32') chmodSync(parent, 0o700);
    if (previous === undefined) delete process.env.HOSTLET_LISTEN;
    else process.env.HOSTLET_LISTEN = previous;
  }
});

test('an independent host owns its home until exit, including an unclean exit', async () => {
  const home = testDirectory('killed-');
  const url = new URL('../src/main.ts', import.meta.url);
  const child = spawn(process.execPath, ['--conditions=source', '--input-type=module', '-e',
    `import { startHost } from ${JSON.stringify(url.href)}; await startHost(['--home', process.argv[1]]); process.send('ready');`, home],
  { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  try {
    const [status] = await Promise.race([once(child, 'message'), exited]);
    assert.equal(status, 'ready');
    await assert.rejects(start(home), /already running/);
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
  await (await start(home)).stop();
});

test('a failed database open gives the home back in the same process', async () => {
  const home = testDirectory('failed-');
  const db = join(home, 'hostlet.db');
  mkdirSync(db);
  await assert.rejects(start(home), /unable to open database|disk I\/O error/i);
  rmSync(db, { recursive: true });
  await (await start(home)).stop();
});

test('first use records pre-existing home entries as foreign files before a move', async () => {
  const source = testDirectory('foreign-source-');
  const target = testDirectory('foreign-target-');
  const userFile = join(source, 'from-before-hostlet.txt');
  writeFileSync(userFile, 'keep');

  const first = await start(source);
  try {
    const manifest = JSON.parse(readFileSync(join(source, '.hostlet-migration.json'), 'utf8')) as { foreign: string[] };
    assert.deepEqual(manifest.foreign, ['from-before-hostlet.txt']);
    first.home.setLocation('home', target);
  } finally {
    await first.stop();
  }

  const moved = await start(source);
  try {
    assert.equal(moved.home.root, target);
    assert.equal(readFileSync(userFile, 'utf8'), 'keep');
    assert.equal(existsSync(join(target, 'from-before-hostlet.txt')), false);
  } finally {
    await moved.stop();
  }
});

test('an old home without a manifest still moves its database and secrets', async () => {
  const source = testDirectory('legacy-source-');
  const target = testDirectory('legacy-target-');
  const first = await start(source);
  await first.stop();
  rmSync(join(source, '.hostlet-migration.json'), { force: true });
  const db = new DatabaseSync(join(source, 'hostlet.db'));
  db.exec('CREATE TABLE probe(value); INSERT INTO probe VALUES (1),(2),(3)');
  db.close();
  mkdirSync(join(source, 'secrets'), { recursive: true });
  writeFileSync(join(source, 'secrets', 'probe'), 'secret');

  const running = await start(source);
  try {
    assert.equal(existsSync(join(source, '.hostlet-migration.json')), false);
    running.home.setLocation('home', target);
  } finally {
    await running.stop();
  }

  const moved = await start(source);
  try {
    const movedDb = new DatabaseSync(join(target, 'hostlet.db'), { readOnly: true });
    assert.equal((movedDb.prepare('SELECT count(*) n FROM probe').get() as { n: number }).n, 3);
    movedDb.close();
    assert.equal(readFileSync(join(target, 'secrets', 'probe'), 'utf8'), 'secret');
  } finally {
    await moved.stop();
  }
});

test('a busy destination stops the start before consuming either migration or moving any data', async () => {
  const source = testDirectory('pending-');
  const target = testDirectory('occupied-');
  const topics = testDirectory('next-topics-');
  const home = openHome(['--home', source]);
  writeFileSync(home.topicsPath('data'), 'keep');
  home.setLocation('topics', topics);
  home.setLocation('home', target);
  const marker = home.path('pending-migration.json');
  const before = readFileSync(marker, 'utf8');
  const running = await start(target);
  try {
    await assert.rejects(start(source), (error: Error) => error.message.includes('already running on ' + target));
    assert.equal(readFileSync(marker, 'utf8'), before);
    assert.equal(readFileSync(home.topicsPath('data'), 'utf8'), 'keep');
    assert.deepEqual(readdirSync(topics), []);
    await (await startHost(['--home', source, '--check'])).stop();
  } finally {
    await running.stop();
  }
});

test('a streaming home copy excludes both endpoints, then releases only the old one', async () => {
  const bootstrap = testDirectory('bootstrap-');
  const source = testDirectory('copy-source-');
  const target = join(testDirectory('copy-parent-'), 'new');
  updateEnvFile(join(bootstrap, '.env'), 'HOSTLET_HOME', source);
  const first = await start(bootstrap);
  const sourceLock = lockId(source);
  try {
    for (let i = 0; i < 10; i++) writeFileSync(join(source, `file-${i}`), String(i));
    first.home.setLocation('home', target);
  } finally {
    await first.stop();
  }
  const moving = startHost(['--home', bootstrap], [], { forceCopy: true, copyDelayMs: 40, timeoutMs: 30_000 });
  try {
    // Wait for data, not just the creation of the lock file.
    await until(() => existsSync(join(target, 'file-0')), 'copying data into the target');
    const targetLock = lockId(target);
    await assert.rejects(start(target), /already running/);
    await assert.rejects(start(source), /already running/);
    assert.ok(existsSync(join(source, 'file-9')));
    const moved = await moving;
    assert.equal(moved.home.root, target);
    assert.equal(readFileSync(join(target, 'file-9'), 'utf8'), '9');
    assert.equal(lockId(target), targetLock);
    assert.equal(lockId(source), sourceLock);
    await assert.rejects(start(target), /already running/);
    await assert.rejects(start(bootstrap), /already running/);
    await (await start(source)).stop();
  } finally {
    await (await moving).stop();
  }
});

test('a timeout gives the destination back for a same-volume retry and leaves both lock files in place', async () => {
  const source = testDirectory('retry-');
  const target = testDirectory('retry-target-');
  const home = openHome(['--home', source]);
  writeFileSync(home.path('important'), 'saved');
  home.setLocation('home', target);
  const stayed = await startHost(['--home', source], [], { forceCopy: true, copyDelayMs: 100, timeoutMs: 20 });
  const sourceLock = lockId(source);
  const targetLock = lockId(target);
  try {
    assert.ok(stayed.home.migrations[0]?.timedOut);
    assert.equal(readFileSync(home.path('important'), 'utf8'), 'saved');
    assert.deepEqual(readdirSync(target), ['.hostlet.lock']);
    await assert.rejects(start(source), /already running/);
    const response = await fetch(stayed.url + '/api/host/paths', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ target: 'home', path: target }),
    });
    assert.equal(response.status, 200);
  } finally {
    await stayed.stop();
  }
  const moved = await start(source);
  try {
    assert.equal(moved.home.root, target);
    assert.equal(lockId(source), sourceLock);
    assert.equal(lockId(target), targetLock);
    assert.equal(readFileSync(join(target, 'important'), 'utf8'), 'saved');
    await assert.rejects(start(target), /already running/);
  } finally {
    await moved.stop();
  }
});

test('a missing destination inside the source through a directory alias is still an overlap', () => {
  const root = testDirectory('overlap-');
  const alias = join(testDirectory('links-'), 'link');
  symlinkSync(root, alias, 'junction');
  assert.deepEqual(validateMigrationTarget(root, join(alias, '..nested', 'child'), 'home'), { ok: false, code: 'pathOverlap' });
});

test('a misconfigured topics tree cannot move the active home and its lock', async () => {
  const source = testDirectory('home-in-topics-');
  const target = testDirectory('topics-move-');
  updateEnvFile(join(source, '.env'), 'HOSTLET_TOPICS_DIR', source);
  openHome(['--home', source]).setLocation('topics', target);
  const host = await start(source);
  try {
    assert.equal(host.home.migrations[0]?.error, 'pathOverlap');
    assert.deepEqual(readdirSync(target), []);
    await assert.rejects(start(source), /already running/);
  } finally {
    await host.stop();
  }
});
