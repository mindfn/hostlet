import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { topicPathResource } from '../src/core/resource.ts';
import { measureEntry } from '../src/core/disk-usage.ts';
import { openStorage } from '../src/core/storage.ts';
import { backupSnapshots, cleanBackups, type BackupSnapshot } from '../src/plugins/storage/inventory.ts';
import { accountUsage, cleanAccount } from '../src/plugins/keys/account-storage.ts';
import type { AccountStorageItem } from '../src/sdk/contracts.ts';
import { cleanupCandidates, removeVerifiedTarget } from '../src/plugins/works/retention.ts';
import { fileVersion } from '../src/sdk/index.ts';
import { testDirectory, testHost } from './helpers.ts';

test('attachment cleanup removes individual files only and keeps a directory target', async (test) => {
  const fixture = await testHost();
  test.after(() => fixture.close());
  const topic = fixture.topics.create({ title: 'Attachment cleanup units' });
  const folder = join(realpathSync(topic.dir), 'attachments', 'batch');
  mkdirSync(folder, { recursive: true });
  for (const name of ['first.txt', 'second.txt']) writeFileSync(join(folder, name), 'draft');
  const resources = fixture.host.runtime.get('storage.topicResources')!;
  const offered = (await resources.candidates([topic.id]))
    .filter((item) => item.zone === 'attachments')
    .sort((a, b) => a.path.localeCompare(b.path));
  assert.deepEqual(offered.map((item) => item.path), ['attachments/batch/first.txt', 'attachments/batch/second.txt']);
  const version = (await measureEntry(folder))!.version;
  const progress: string[] = [];
  const done = await resources.clean(topic.id, [{ resource: topicPathResource(topic.id, 'attachments/batch'), version }],
    { onProgress: (step) => progress.push(step.outcome) });
  assert.deepEqual(done, []);
  assert.deepEqual(progress, ['skipped']);
  assert.ok(existsSync(join(folder, 'first.txt')));
  assert.ok(existsSync(join(folder, 'second.txt')));
  assert.equal((await resources.clean(topic.id, [offered[0]!])).length, 1);
  assert.equal(existsSync(join(realpathSync(topic.dir), offered[0]!.path)), false);
  assert.ok(existsSync(join(realpathSync(topic.dir), offered[1]!.path)));
});

test('cleanup keeps an attachment that changed while a Windows removal retry waited', async () => {
  const root = realpathSync(testDirectory('cleanup-retry-'));
  const topic = { id: 'top_fixture', dir: join(root, 'topic'), deletedAt: null, archivedAt: null } as Parameters<typeof removeVerifiedTarget>[0];
  const dir = join(topic.dir, 'attachments');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'draft.txt');
  writeFileSync(path, 'old');
  const target = { resource: topicPathResource(topic.id, 'attachments/draft.txt'), version: fileVersion(statSync(path)) };
  const policy = { activeTmp: false, mounted: [], marks: { pinned: [] } };
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const original = { rm: fsPromises.rm, unlink: fsPromises.unlink };
  let attempts = 0;
  const once = <T>(method: T): T => (async (p: unknown, ...args: unknown[]) => {
    if (String(p) === path && ++attempts === 1) {
      setTimeout(() => writeFileSync(path, 'new content'), 0);
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return (method as unknown as (path: unknown, ...args: unknown[]) => Promise<unknown>)(p, ...args);
  }) as T;
  try {
    Object.assign(fsPromises, { rm: once(original.rm), unlink: once(original.unlink) });
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    assert.equal(await removeVerifiedTarget(topic, target, policy), undefined);
  } finally {
    Object.defineProperty(process, 'platform', platform!);
    Object.assign(fsPromises, original);
    syncBuiltinESMExports();
  }
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(attempts, 1);
  assert.ok(existsSync(path));
  assert.equal(readFileSync(path, 'utf8'), 'new content');
});

const removedCount = (result: unknown) => {
  if (Array.isArray(result)) return result.length;
  if (!result || typeof result !== 'object' || !('removed' in result)) return 0;
  const removed = (result as { removed?: unknown }).removed;
  return Array.isArray(removed) ? removed.length : Number(removed ?? 0);
};

/** Make the first removal of `path` report a Windows busy error, run `update` (if any) while it backs off, then finish. */
async function removalWhileBusy<T>(path: string, clean: () => Promise<T>, update?: () => unknown) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const original = { rm: fsPromises.rm, unlink: fsPromises.unlink };
  let attempts = 0;
  let amended: Promise<unknown> | undefined;
  const once = <M>(method: M): M => (async (p: unknown, ...args: unknown[]) => {
    if (String(p) === path && ++attempts === 1) {
      if (update) amended = Promise.resolve().then(update);
      throw Object.assign(new Error('busy (test)'), { code: 'EBUSY' });
    }
    return (method as unknown as (path: unknown, ...args: unknown[]) => Promise<unknown>)(p, ...args);
  }) as M;
  try {
    Object.assign(fsPromises, { rm: once(original.rm), unlink: once(original.unlink) });
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const result = await clean();
    await amended;
    assert.ok(attempts > 0);
    return { result, removed: removedCount(result) };
  } finally {
    Object.defineProperty(process, 'platform', platform!);
    Object.assign(fsPromises, original);
    syncBuiltinESMExports();
  }
}

test('cleanup measures a directory once before its first removal attempt', async () => {
  const root = realpathSync(testDirectory('cleanup-measure-once-'));
  const topic = { id: 'top_fixture', dir: root, deletedAt: null, archivedAt: null } as Parameters<typeof cleanupCandidates>[0];
  const target = join(root, 'tmp/folder');
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'note.txt'), 'draft');
  const policy = { activeTmp: false, mounted: [], marks: { pinned: [] } };
  const [item] = await cleanupCandidates(topic, { ...policy, zones: ['tmp'] });
  assert.equal(item?.file, target);
  const original = Worker.prototype.postMessage;
  let measures = 0;
  Worker.prototype.postMessage = function (this: Worker, value: unknown, ...args: unknown[]) {
    if ((value as { dir?: unknown } | undefined)?.dir === target) measures += 1;
    return (original as (...args: unknown[]) => void).call(this, value, ...args);
  } as typeof Worker.prototype.postMessage;
  try {
    const done = await removeVerifiedTarget(topic, item!, policy);
    assert.equal(done?.resource, item!.resource);
  } finally {
    Worker.prototype.postMessage = original;
  }
  assert.equal(measures, 1);
  assert.equal(existsSync(target), false);
});

for (const kind of ['attachment', 'tmp directory'] as const) {
  test(`cleanup keeps a ${kind} retained while a Windows removal retry waits`, async (test) => {
    const fixture = await testHost();
    test.after(() => fixture.close());
    const topic = fixture.topics.create({ title: 'Keep during cleanup' });
    const parent = kind === 'tmp directory' ? 'tmp/folder' : 'attachments';
    const dir = join(realpathSync(topic.dir), parent);
    const file = join(dir, 'sample.txt');
    const target = kind === 'tmp directory' ? dir : file;
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, 'draft');
    const resources = fixture.host.runtime.get('storage.topicResources')!;
    const entry = fixture.host.runtime.get('entry');
    const item = (await resources.candidates([topic.id]))
      .find((candidate) => candidate.path === (kind === 'tmp directory' ? 'tmp/folder' : 'attachments/sample.txt'));
    assert.ok(item);
    const retained = topicPathResource(topic.id, kind === 'tmp directory' ? 'tmp/folder/sample.txt' : 'attachments/sample.txt');
    let reply: { retained?: boolean; protected?: boolean } | undefined;
    const progress: string[] = [];
    const { result } = await removalWhileBusy(target, () => resources.clean(topic.id, [item], {
      onProgress: (step) => progress.push(step.outcome),
    }), async () => {
      reply = await entry.invoke('files.retain', { id: topic.id, resource: retained, on: true }, {}) as typeof reply;
    });
    assert.equal(reply?.retained, true);
    assert.equal(reply?.protected, true);
    assert.equal(removedCount(result), 0);
    assert.deepEqual(progress, ['skipped']);
    assert.equal(readFileSync(file, 'utf8'), 'draft');
  });
}

for (const area of ['backups', 'accounts'] as const) for (const mode of ['file', 'new child', 'modified child'] as const) {
  test(`${area} cleanup keeps the changed ${mode} during a Windows removal retry`, async () => {
    const dir = realpathSync(testDirectory(`cleanup-${area}-`));
    const directory = mode !== 'file';
    const name = directory ? 'snapshot' : 'archive.tar';
    const rel = directory ? 'client/sessions' : 'client/history.db';
    const path = area === 'backups' ? join(dir, 'backups', name) : join(dir, rel);
    const file = directory ? join(path, 'existing.txt') : path;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'old');
    const home = { path: (...parts: string[]) => join(dir, ...parts), topicsDir: join(dir, 'topics') } as unknown as Parameters<typeof backupSnapshots>[0];
    const client = { methods: [], storage: () => [{ path: rel, kind: 'sessions' }] } as unknown as Parameters<typeof accountUsage>[1];
    const measured = area === 'backups' ? await backupSnapshots(home) : (await accountUsage(dir, client, true))!.items;
    assert.equal(measured.length, 1);
    assert.equal(measured[0]!.isDir, directory);
    const version = measured[0]!.version;
    const clean = (): Promise<unknown> => area === 'backups'
      ? cleanBackups(home, [{ name, version }])
      : cleanAccount(dir, client, true, [{ path: rel, version }]);
    const changed = mode === 'new child' ? join(path, 'new.txt') : file;
    const { removed } = await removalWhileBusy(path, clean, () => writeFileSync(changed, 'new data'));
    assert.equal(removed, 0);
    assert.ok(existsSync(changed));
    assert.equal(readFileSync(changed, 'utf8'), 'new data');
  });
}

test('manual cache cleanup keeps an item refreshed while an earlier item is checked', async () => {
  const storage = openStorage(realpathSync(testDirectory('cleanup-cache-refresh-')));
  storage.configure(() => ({ cacheIdleDays: 1, logKeepDays: 0 }));
  const first = storage.cacheFile<string>('first', 'a');
  const second = storage.cacheFile<string>('second', 'b');
  await first.refresh(async () => 'old');
  await second.refresh(async () => 'old');
  const old = new Date(Date.now() - 3 * 86400000);
  const names = readdirSync(storage.paths.cache);
  for (const name of names) utimesSync(join(storage.paths.cache, name), old, old);
  // Reclaimable order is readdir order: refresh the second item while the first is measured.
  const refreshed = names[1]!.includes('second') ? second : first;
  const { revision } = storage.cleanupPreviews().get('cache')!;
  const ongoing = storage.clean('cache', revision!);
  const wrote = await refreshed.refresh(async () => 'new data');
  const result = await ongoing;
  assert.equal(wrote, 'new data');
  assert.equal(refreshed.read(), 'new data');
  assert.equal(result.removed.length, 1);
});

test('a refreshed cache stays after a busy manual cleanup waits on Windows retry', async () => {
  const storage = openStorage(realpathSync(testDirectory('cleanup-cache-')));
  storage.configure(() => ({ cacheIdleDays: 1, logKeepDays: 0 }));
  const cache = storage.cacheFile<string>('probe', 'review');
  await cache.refresh(async () => 'expired');
  const path = join(storage.paths.cache, readdirSync(storage.paths.cache)[0]!);
  const old = new Date(Date.now() - 3 * 86400000);
  utimesSync(path, old, old);
  const { revision } = storage.cleanupPreviews().get('cache')!;
  const { removed } = await removalWhileBusy(path, () => storage.clean('cache', revision!),
    () => cache.refresh(async () => 'fresh'));
  assert.equal(removed, 0);
  assert.equal(cache.read(), 'fresh');
});

for (const area of ['backups', 'accounts'] as const) for (const directory of [false, true]) {
  test(`${area} cleanup still removes the unchanged ${directory ? 'directory' : 'file'} after a Windows busy retry`, async () => {
    const dir = realpathSync(testDirectory(`cleanup-same-${area}-`));
    const name = directory ? 'snapshot' : 'archive.tar';
    const rel = directory ? 'client/sessions' : 'client/history.db';
    const path = area === 'backups' ? join(dir, 'backups', name) : join(dir, rel);
    const file = directory ? join(path, 'existing.txt') : path;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'old');
    const home = { path: (...parts: string[]) => join(dir, ...parts), topicsDir: join(dir, 'topics') } as unknown as Parameters<typeof backupSnapshots>[0];
    const client = { methods: [], storage: () => [{ path: rel, kind: 'sessions' }] } as unknown as Parameters<typeof accountUsage>[1];
    const measured = area === 'backups' ? await backupSnapshots(home) : (await accountUsage(dir, client, true))!.items;
    assert.equal(measured.length, 1);
    const clean = (): Promise<unknown> => area === 'backups'
      ? cleanBackups(home, measured as BackupSnapshot[])
      : cleanAccount(dir, client, true, measured as AccountStorageItem[]);
    const { removed } = await removalWhileBusy(path, clean);
    assert.equal(removed, 1);
    assert.equal(existsSync(path), false);
  });
}

test('manual cache cleanup still removes the unchanged expired cache after a Windows busy retry', async () => {
  const storage = openStorage(realpathSync(testDirectory('cleanup-cache-same-')));
  storage.configure(() => ({ cacheIdleDays: 1, logKeepDays: 0 }));
  const cache = storage.cacheFile<string>('probe', 'review');
  await cache.refresh(async () => 'expired');
  const path = join(storage.paths.cache, readdirSync(storage.paths.cache)[0]!);
  const old = new Date(Date.now() - 3 * 86400000);
  utimesSync(path, old, old);
  const { revision } = storage.cleanupPreviews().get('cache')!;
  const { removed } = await removalWhileBusy(path, () => storage.clean('cache', revision!));
  assert.equal(removed, 1);
  assert.equal(existsSync(path), false);
  assert.equal(cache.read(), undefined);
});

for (const asDirectory of [false, true]) {
  test(`cleanup keeps a ${asDirectory ? 'directory' : 'file'} whose parent becomes a Git checkout during a Windows retry`, async () => {
    const root = realpathSync(testDirectory('cleanup-git-'));
    const topic = { id: 'top_fixture', dir: root, deletedAt: null, archivedAt: null } as Parameters<typeof cleanupCandidates>[0];
    const parent = join(root, 'tmp', 'parent'), target = join(parent, 'target');
    mkdirSync(asDirectory ? target : parent, { recursive: true });
    const name = asDirectory ? 'target/note.txt' : 'target';
    const file = join(parent, name);
    writeFileSync(file, 'draft');
    writeFileSync(join(parent, 'kept.txt'), 'sibling');
    const policy = {
      zones: ['tmp'] as const, activeTmp: false, mounted: [],
      marks: { pinned: [], retained: [topicPathResource(topic.id, 'tmp/parent/kept.txt')] },
    };
    const [item] = await cleanupCandidates(topic, policy);
    assert.equal(item?.file, target);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args],
      { cwd: parent, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const { result, removed } = await removalWhileBusy(target, () => removeVerifiedTarget(topic, item!, policy), () => {
      git('init', '-q');
      git('add', name);
    });
    assert.equal(removed, 0);
    assert.equal(result, undefined);
    assert.equal(git('ls-files').trim(), name);
    assert.ok(existsSync(file));
    assert.equal(readFileSync(file, 'utf8'), 'draft');
  });
}

test('cleanup keeps a directory that becomes a Git checkout during its traversal', async () => {
  const root = realpathSync(testDirectory('cleanup-git-walk-'));
  const topic = { id: 'top_fixture', dir: root, deletedAt: null, archivedAt: null } as Parameters<typeof cleanupCandidates>[0];
  const target = join(root, 'tmp/unit'), inside = join(target, 'sub'), file = join(inside, 'sample.txt');
  mkdirSync(inside, { recursive: true });
  writeFileSync(file, 'draft');
  const policy = { zones: ['tmp'] as const, activeTmp: false, mounted: [], marks: { pinned: [] } };
  const [item] = await cleanupCandidates(topic, policy);
  assert.equal(item?.file, target);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const original = fsPromises.lstat;
  let hooked = false;
  fsPromises.lstat = (async (path: unknown, ...args: unknown[]) => {
    if (!hooked && String(path) === join(target, '.git')) {
      hooked = true;
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'init', '-q'],
        { cwd: target, env, stdio: ['ignore', 'pipe', 'pipe'] });
    }
    return (original as (...args: unknown[]) => Promise<unknown>)(path, ...args);
  }) as typeof fsPromises.lstat;
  try {
    syncBuiltinESMExports();
    assert.equal(await removeVerifiedTarget(topic, item!, policy), undefined);
  } finally {
    fsPromises.lstat = original;
    syncBuiltinESMExports();
  }
  assert.equal(hooked, true);
  assert.ok(existsSync(file));
  assert.equal(readFileSync(file, 'utf8'), 'draft');
});

test('cleanup keeps a tmp directory retained during its last removal traversal retry', async (test) => {
  const fixture = await testHost();
  test.after(() => fixture.close());
  const topic = fixture.topics.create({ title: 'Retain during retry walk' });
  const target = join(realpathSync(topic.dir), 'tmp', 'unit'), inside = join(target, 'sub');
  const file = join(inside, 'sample.txt');
  mkdirSync(inside, { recursive: true });
  writeFileSync(file, 'draft');
  const resources = fixture.host.runtime.get('storage.topicResources')!;
  const entry = fixture.host.runtime.get('entry');
  const item = (await resources.candidates([topic.id])).find((candidate) => candidate.path === 'tmp/unit');
  assert.ok(item?.isDir);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const original = { rm: fsPromises.rm, lstat: fsPromises.lstat };
  let attempts = 0;
  let retained: Promise<unknown> | undefined;
  const progress: string[] = [];
  try {
    fsPromises.lstat = (async (path: unknown, ...args: unknown[]) => {
      if (!retained && attempts === 1 && String(path) === join(target, '.git')) {
        retained = entry.invoke('files.retain', {
          id: topic.id, resource: topicPathResource(topic.id, 'tmp/unit/sub/sample.txt'), on: true,
        }, {});
        await retained;
      }
      return (original.lstat as (...args: unknown[]) => Promise<unknown>)(path, ...args);
    }) as typeof fsPromises.lstat;
    fsPromises.rm = (async (path: unknown, ...args: unknown[]) => {
      if (String(path) === target) {
        attempts += 1;
        if (attempts === 1) throw Object.assign(new Error('busy (test)'), { code: 'EBUSY' });
      }
      return (original.rm as (...args: unknown[]) => Promise<unknown>)(path, ...args);
    }) as typeof fsPromises.rm;
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const result = await resources.clean(topic.id, [item!], { onProgress: (step) => progress.push(step.outcome) });
    const reply = await retained as { protected?: boolean } | undefined;
    assert.equal(reply?.protected, true);
    assert.equal(removedCount(result), 0);
    assert.deepEqual(progress, ['skipped']);
    assert.equal(attempts, 1);
  } finally {
    Object.defineProperty(process, 'platform', platform!);
    Object.assign(fsPromises, original);
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(file, 'utf8'), 'draft');
});


for (const area of ['backups', 'accounts', 'tmp'] as const) {
  for (const when of ['first', 'retry', 'readable'] as const) {
    test(`${area} cleanup needs a complete scan (${when})`, async (test) => {
      if (process.platform === 'win32' || process.getuid?.() === 0) {
        test.skip('POSIX chmod 000 permission test requires non-root POSIX');
        return;
      }
      const dir = realpathSync(testDirectory(`cleanup-readable-${area}-`));
      const storage = openStorage(dir);
      const home = {
        path: (...parts: string[]) => join(dir, ...parts),
        topicsDir: join(dir, 'topics'),
      } as unknown as Parameters<typeof backupSnapshots>[0];
      const client = {
        methods: [],
        storage: () => [{ path: 'client/log', kind: 'log' }],
      } as unknown as Parameters<typeof accountUsage>[1];
      const target = join(dir,
        area === 'backups' ? 'backups/snapshot' : area === 'accounts' ? 'client/log' : 'tmp/hostlet-test-2000000001-aaaaaa');
      const empty = join(target, 'empty'), data = join(target, 'sample.txt');
      mkdirSync(empty, { recursive: true });
      writeFileSync(data, 'keep when unreadable');
      if (area === 'tmp') {
        writeFileSync(join(target, '.hostlet-owner'), '');
        const old = new Date(Date.now() - 2 * 86400000);
        utimesSync(target, old, old);
      }
      test.after(() => {
        try { chmodSync(empty, 0o700); } catch { /* already gone or restored */ }
        rmSync(dir, { recursive: true, force: true });
      });
      const wanted = area === 'backups'
        ? await backupSnapshots(home)
        : area === 'accounts' ? (await accountUsage(dir, client, true))!.items : undefined;
      const preview = area === 'tmp' ? storage.cleanupPreviews().get('tmp')! : undefined;
      const original = await measureEntry(target);
      assert.ok(original?.version);
      const platform = Object.getOwnPropertyDescriptor(process, 'platform');
      const post = Worker.prototype.postMessage;
      const rm = fsPromises.rm;
      let calls = 0;
      let unchangedWhenUnreadable = false;
      const scans: (number | undefined)[] = [];
      let result: unknown;
      try {
        Worker.prototype.postMessage = function (this: Worker, value: unknown, ...args: unknown[]) {
          if ((value as { dir?: unknown } | undefined)?.dir === target) {
            this.prependOnceListener('message', (scan: { files: number; bytes: number; newest: number; unreadable?: number }) => {
              scans.push(scan.unreadable);
              if (scan.unreadable) {
                unchangedWhenUnreadable = scan.files === original.files
                  && scan.bytes === original.bytes && scan.newest === original.newest;
              }
            });
          }
          return (post as (...args: unknown[]) => void).call(this, value, ...args);
        } as typeof Worker.prototype.postMessage;
        fsPromises.rm = (async (path: unknown, ...args: unknown[]) => {
          if (String(path) === target && ++calls === 1 && when !== 'first') {
            if (when === 'retry') chmodSync(empty, 0o000);
            throw Object.assign(new Error('busy (test)'), { code: 'EBUSY' });
          }
          return (rm as (...args: unknown[]) => Promise<unknown>)(path, ...args);
        }) as typeof fsPromises.rm;
        syncBuiltinESMExports();
        if (when !== 'first') Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        const options = { onPlan: () => { if (when === 'first') chmodSync(empty, 0o000); } };
        result = area === 'accounts'
          ? await cleanAccount(dir, client, true, wanted as AccountStorageItem[], options)
          : area === 'backups'
            ? await cleanBackups(home, wanted as BackupSnapshot[], options)
            : await storage.clean('tmp', preview!.revision!, options);
      } finally {
        Object.defineProperty(process, 'platform', platform!);
        fsPromises.rm = rm;
        Worker.prototype.postMessage = post;
        syncBuiltinESMExports();
      }
      if (when === 'readable') {
        assert.deepEqual(scans, [0, 0, 0]);
      } else {
        assert.equal(scans.at(-1), 1);
        assert.equal(unchangedWhenUnreadable, true);
      }
      assert.equal(calls, when === 'readable' ? 2 : when === 'retry' ? 1 : 0);
      assert.equal(removedCount(result), when === 'readable' ? 1 : 0);
      assert.equal(existsSync(data), when !== 'readable');
    });
  }
}
