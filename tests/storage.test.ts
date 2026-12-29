import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { measureTree } from '../src/core/disk-usage.ts';
import { openHome } from '../src/core/home.ts';
import { topicPathResource } from '../src/core/resource.ts';
import { startChild } from '../src/core/spawn.ts';
import { homePlugin } from '../src/core/storage.ts';
import { a2aPlugin } from '../src/core/a2a.ts';
import { configOwnership, configPlugin } from '../src/core/config.ts';
import { entryPlugin } from '../src/core/entry.ts';
import { i18nPlugin } from '../src/core/i18n.ts';
import { instancesPlugin } from '../src/core/instances.ts';
import { membersPlugin } from '../src/core/members.ts';
import { messagesPlugin } from '../src/core/messages.ts';
import { noticesPlugin } from '../src/core/notices.ts';
import { readPluginPackage } from '../src/core/plugins/plugin-manifest.ts';
import { pushPlugin } from '../src/core/push.ts';
import { storePlugin } from '../src/core/store.ts';
import { topicsPlugin } from '../src/core/topics.ts';
import { setLogWriter } from '../src/core/util.ts';
import { storagePlugin } from '../src/plugins/storage/index.ts';
import type { StorageCleanJob } from '../src/plugins/storage/clean.ts';
import { cleanBackups, type storageInventory } from '../src/plugins/storage/inventory.ts';
import type { StorageScanItem } from '../src/plugins/storage/scan.ts';
import { isRecordName } from '../src/plugins/works/retention.ts';
import { Runtime } from '../src/runtime/runtime.ts';
import type { ExternalPluginContext } from '../src/sdk/index.ts';
import { testDirectory, testHost, until } from './helpers.ts';

const storageManifestDir = fileURLToPath(new URL('../src/plugins/storage', import.meta.url));
function storageTestExt(runtime: Runtime): ExternalPluginContext {
  const { manifest } = readPluginPackage(storageManifestDir);
  const cfg = configOwnership(runtime.get('config'));
  cfg.declare({ scope: 'plugin:storage', owner: 'storage', source: 'builtin', fields: manifest?.configuration ?? [] }, 'manifest');
  return {
    id: 'storage',
    dir: storageManifestDir,
    manifest,
    config: {
      get: (key) => cfg.get('plugin:storage', key, { owner: 'storage' }),
      all: () => cfg.all('plugin:storage', { owner: 'storage' }) as never,
      set: (key, value) => cfg.set('plugin:storage', key, value, { owner: 'storage' }),
      declare: (fields) => cfg.declare({ scope: 'plugin:storage', owner: 'storage', fields }),
      applyOperation: async () => ({ saved: true as const, scope: 'plugin:storage' }),
    },
    secrets: { get: (key) => cfg.get('plugin:storage', key, { owner: 'storage', includeSecret: true }) },
    topicOptions: () => { throw new Error('unused'); },
    topic: () => { throw new Error('unused'); },
    reload: () => {},
  };
}

const DAY = 86_400_000;
const ago = (path: string, ms: number) => {
  const at = new Date(Date.now() - ms);
  utimesSync(path, at, at);
};
const json = (method: string, value: unknown) => ({
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
});
async function inventory(url: string) {
  const res = await fetch(`${url}/api/host/storage`);
  assert.equal(res.status, 200);
  return await res.json() as Awaited<ReturnType<typeof storageInventory>>;
}
async function readCleanJob(url: string): Promise<StorageCleanJob | null> {
  const res = await fetch(`${url}/api/host/storage/clean`);
  assert.equal(res.status, 200);
  return ((await res.json()) as { job: StorageCleanJob | null }).job;
}
async function waitClean(url: string, id: string): Promise<StorageCleanJob> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const latest = await readCleanJob(url);
    if (latest?.id === id && latest.status !== 'running' && latest.status !== 'cancelling') return latest;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for storage clean job ${id} to finish`);
}
async function runClean(url: string, body: unknown): Promise<{ status: number; job: StorageCleanJob | null }> {
  const res = await fetch(`${url}/api/host/storage/clean`, json('POST', body));
  if (res.status !== 200) return { status: res.status, job: null };
  const initial = await res.json() as StorageCleanJob;
  assert.ok(initial.id.startsWith('clean_'));
  const job = await waitClean(url, initial.id);
  return { status: job.status === 'failed' ? (job.error?.status ?? 500) : 200, job };
}

test('startup and later writes rotate host.log while preserving records and obeying live retention', async () => {
  const home = openHome(['--home', testDirectory('hostlet-log-')]);
  const { logs, hostLog } = home.storage.paths;
  writeFileSync(hostLog, 'legacy record\n');
  ago(hostLog, DAY);
  const startupExpired = join(logs, `host.log.${Date.now() - 31 * DAY}.123456789abc`);
  writeFileSync(startupExpired, 'expired before the host starts');
  let t = await testHost(home.root);
  const retention = () => {
    const { cacheIdleDays, logKeepDays } = t.host.home.storage.retention();
    return [cacheIdleDays, logKeepDays];
  };
  assert.deepEqual(retention(), [7, 30]);
  assert.ok(!existsSync(startupExpired));
  const report = (message: string) => fetch(`${t.host.url}/api/console/report`, json('POST', { kind: 'request', message }));
  const archives = () => readdirSync(logs).filter((name) => name.startsWith('host.log.'));
  const [legacy] = archives();
  assert.ok(legacy);
  assert.equal(readFileSync(join(logs, legacy), 'utf8'), 'legacy record\n');

  const old = join(logs, legacy.replace(/\.\d{13}\./, `.${Date.now() - 40 * DAY}.`));
  renameSync(join(logs, legacy), old);
  const unrelated = join(logs, 'user.log');
  writeFileSync(unrelated, 'keep');
  assert.equal((await report('before size rotation')).status, 200);
  truncateSync(hostLog, t.host.home.storage.retention().logRotateBytes - 1);
  assert.equal((await report('after size rotation')).status, 200);
  assert.match(readFileSync(hostLog, 'utf8'), /after size rotation/);
  const rolled = archives().filter((name) => name !== basename(old));
  assert.equal(rolled.length, 1);
  assert.match(readFileSync(join(logs, rolled[0]!), 'utf8').slice(0, 4096), /before size rotation/);

  ago(hostLog, DAY);
  assert.equal((await report('after daily rotation')).status, 200);
  assert.match(readFileSync(hostLog, 'utf8'), /after daily rotation/);
  assert.ok(archives().filter((name) => name !== basename(old)).some((name) => readFileSync(join(logs, name), 'utf8').includes('after size rotation')));
  const set = (key: string, value: unknown) => fetch(`${t.host.url}/api/config`, json('PUT', { scope: 'settings', updates: { [key]: value } }));
  const setLogs = (value: unknown) => set('storage.logKeepDays', value);
  assert.equal((await set('storage.cacheIdleDays', 12)).status, 200);
  assert.ok(existsSync(old), 'saving cache retention only sweeps the cache');
  await t.host.home.storage.cacheFile('test', 'retention').refresh(async () => ['tool']);
  const cache = join(home.storage.paths.cache, readdirSync(home.storage.paths.cache)[0]!);
  ago(cache, 13 * DAY);
  assert.equal((await setLogs(0)).status, 200);
  assert.ok(existsSync(cache), 'saving log retention only sweeps old logs');
  assert.equal((await setLogs(-1)).status, 400);
  assert.equal((await setLogs('not-a-number')).status, 400);
  await t.close(true);
  t = await testHost(home.root);
  assert.deepEqual(retention(), [12, 0], 'explicit zero and a custom cache lifetime survive restart');
  assert.ok(!existsSync(cache));
  assert.ok(existsSync(old), 'zero keeps rotated archives');
  assert.equal((await setLogs(30)).status, 200);
  assert.equal((await setLogs(30)).status, 200);
  assert.ok(!existsSync(old));
  assert.ok(existsSync(unrelated));
  assert.equal(archives().length, 2, 'both fresh volumes are still readable');
  await t.close();
});

test('temporary inventory measures occupancy and only cleans the confirmed aged owned set', async () => {
  const t = await testHost();
  const { tmp } = t.host.home.storage.paths;
  const child = startChild(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: t.home, onLine() {} });
  try {
    const createAbandoned = (pid?: number) => execFileSync(process.execPath, ['--conditions=source', '--input-type=module', '-e', `
      import { openHome } from ${JSON.stringify(new URL('../src/core/home.ts', import.meta.url).href)};
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const temp = openHome(['--home', process.argv[1]]).storage.temporary('trial-fixture');
      if (process.argv[2]) temp.track(Number(process.argv[2]));
      writeFileSync(join(temp.path, 'sample'), 'orphan');
      console.log(temp.path);
    `, t.home, ...(pid === undefined ? [] : [String(pid)])], { encoding: 'utf8' }).trim();
    const aged = createAbandoned();
    const held = createAbandoned(child.pid);
    const young = createAbandoned();
    const active = t.host.home.storage.temporary('active-fixture');
    const unregistered = join(tmp, basename(aged).replace('trial-fixture', 'manual'));
    mkdirSync(unregistered);
    writeFileSync(join(unregistered, 'other'), 'mine');

    const topic = t.topics.create({ title: 'a topic with a development workspace' });
    const project = join(topic.dir, 'tmp', 'project');
    mkdirSync(project);
    const source = join(project, 'working.ts');
    writeFileSync(source, 'in progress');
    symlinkSync(source, join(aged, 'outside'));
    symlinkSync(project, join(tmp, basename(aged).replace('trial-fixture', 'linked')), 'dir');
    for (const dir of [aged, held, active.path, unregistered, project]) ago(dir, DAY);

    const tmpReport = async () => {
      const report = await inventory(t.host.url);
      return { bytes: report.areas.find((area) => area.path === 'tmp')!.bytes, reclaimable: report.categories.cache.kinds.tmp! };
    };
    for (let i = 0; i < 2; i++) {
      const { bytes, reclaimable } = await tmpReport();
      assert.equal(bytes, 22, 'only direct file contents count, even when a link points to a second copy');
      assert.deepEqual([reclaimable.files, reclaimable.bytes], [1, 6]);
      assert.equal(readFileSync(join(aged, 'sample'), 'utf8'), 'orphan');
    }
    const clean = (revision: string) => runClean(t.host.url, { area: 'tmp', revision });
    const before = (await tmpReport()).reclaimable.revision!;
    writeFileSync(join(aged, 'sample'), 'changed orphan');
    assert.equal((await clean(before)).status, 409);
    assert.equal(readFileSync(join(aged, 'sample'), 'utf8'), 'changed orphan');
    const after = (await tmpReport()).reclaimable.revision!;
    assert.notEqual(before, after);
    const removed = await clean(after);
    assert.equal(removed.status, 200);
    assert.equal(removed.job?.status, 'done');
    assert.equal(removed.job?.done.units, 1);
    assert.equal(removed.job?.failed, 0);
    assert.equal((await clean(after)).status, 409);
    const sweep = () => t.host.home.storage.maintain();
    sweep();
    sweep();
    assert.ok(!existsSync(aged));
    for (const dir of [held, young, active.path, unregistered]) assert.ok(existsSync(dir), dir);
    assert.equal(readFileSync(source, 'utf8'), 'in progress');
    await child.stop();
    // The child's pipes can close before the OS reaps the rest of its process group.
    await until(() => t.host.home.storage.cleanupPreviews().get('tmp')?.files === 1, 'the held directory to become reclaimable');
    sweep();
    assert.ok(!existsSync(held), 'reclaimed after the orphan process group exits');
    active.release();
    assert.ok(!existsSync(active.path));
  } finally {
    await child.stop();
    await t.close();
  }
});

test('inventory separates the configured topics root and groups host data into categories', async () => {
  const home = testDirectory('hostlet-inventory-');
  const topicsDir = testDirectory('hostlet-inventory-topics-');
  writeFileSync(join(home, '.env'), `HOSTLET_TOPICS_DIR=${topicsDir}\n`);
  const t = await testHost(home);
  const parent = t.topics.create({ title: 'Parent' });
  const child = t.topics.create({ title: 'Child', parentId: parent.id });
  assert.equal(child.dir, join(topicsDir, child.id));
  mkdirSync(join(child.dir, 'attachments'));
  writeFileSync(join(parent.dir, 'artifacts', 'research'), 'parent contents');
  writeFileSync(join(child.dir, 'tmp', 'scratch'), 'child contents');
  writeFileSync(join(child.dir, 'attachments', 'shot'), 'attachment');
  writeFileSync(join(topicsDir, 'unassigned'), 'misc');
  const outside = join(testDirectory('hostlet-inventory-external-'), 'outside');
  writeFileSync(outside, 'outside file');
  symlinkSync(outside, join(child.dir, 'artifacts', 'external'));
  symlinkSync(topicsDir, join(home, 'outside-topics'), 'dir');
  mkdirSync(join(home, 'backups'));
  mkdirSync(join(home, 'plugins', 'fixture'));
  writeFileSync(join(home, 'backups', 'saved'), 'backup');
  writeFileSync(join(home, 'plugins', 'fixture', 'data'), 'plugin data');
  writeFileSync(join(home, 'data.db'), 'old');
  // A volume rotated an hour ago is far inside the 30-day retention, yet the owner may clean it by hand.
  const rotated = join(home, 'logs', `host.log.${Date.now() - 3_600_000}.0123456789ab`);
  writeFileSync(rotated, 'old log lines');
  const report = await inventory(t.host.url);
  const logs = report.categories.cache.kinds.logs!;
  assert.deepEqual([logs.files, logs.bytes], [1, 13]);
  const cleaned = await runClean(t.host.url, { area: 'logs', revision: logs.revision });
  assert.equal(cleaned.status, 200);
  assert.equal(cleaned.job?.done.units, 1);
  assert.equal(cleaned.job?.failed, 0);
  assert.ok(!existsSync(rotated) && existsSync(join(home, 'logs', 'host.log')), 'the live log stays');
  const leaf = report.topics.find((row) => row.id === child.id)!;
  assert.deepEqual(leaf.path, ['Parent']);
  assert.equal(leaf.reclaimable.bytes, 24);
  assert.equal(leaf.categories.file.bytes, 24);
  assert.equal(leaf.items.map((item) => item.path).sort().join(','), 'attachments/shot,tmp/scratch');
  assert.equal(leaf.items.some((item) => item.path.startsWith('artifacts/')), false, 'artifacts and links are never offered');
  const { categories } = report;
  assert.ok(categories.topics.bytes >= report.topics.reduce((sum, row) => sum + row.usage.bytes, 4));
  const byArea = new Map(report.areas.map((area) => [area.path, area]));
  assert.equal(byArea.get('outside-topics')?.bytes, 0);
  assert.equal(categories.backups.bytes, 6);
  assert.deepEqual(categories.backups.items.map((item) => [item.name, item.isDir, item.bytes]), [['saved', false, 6]]);
  assert.equal(byArea.get('plugins/fixture')?.bytes, 11);
  assert.ok(byArea.get('hostlet.db')!.bytes > 0);
  // "Other" is shown in parts: account directories, plugin data, databases, and what is left.
  assert.ok(categories.plugins.bytes >= 11 && categories.database.bytes === byArea.get('hostlet.db')!.bytes + 3);
  assert.equal(categories.database.legacy, 3, 'a data.db of an old version is told apart');
  const parts = [categories.other, categories.accounts, categories.plugins, categories.database, categories.cache, categories.backups];
  assert.equal(parts.reduce((sum, part) => sum + part.bytes, 0), report.areas.reduce((sum, area) => sum + area.bytes, 0));
  assert.equal(report.usage.bytes, parts.reduce((sum, part) => sum + part.bytes, 0) + categories.topics.bytes);
  // The topics root sits in its own directory here, usually on the same disk: each disk counts only the Hostlet bytes on it.
  assert.ok(report.disks.length >= 1 && report.disks.every((disk) => disk.total >= disk.free));
  assert.equal(report.disks.reduce((sum, disk) => sum + disk.hostlet, 0), report.usage.bytes);
  // Concurrent storage scans share a single in-flight pass instead of walking the filesystem twice.
  const [first, second] = await Promise.all([inventory(t.host.url), inventory(t.host.url)]);
  assert.equal(first.checkedAt, second.checkedAt);
  await t.close();
});

test('topic cleanup groups by image/media/file, removes tmp directories whole (including hidden folders, symlinks and empty dirs), never scans artifacts, and keeps protected files', async () => {
  const t = await testHost();
  const url = t.host.url;
  const parent = t.topics.create({ title: 'Parent' });
  const topic = t.topics.create({ title: 'Child', parentId: parent.id });
  const archived = t.topics.create({ title: 'Archive' });
  const changes: unknown[] = [];
  t.watchPush('resource.changed', (change) => changes.push(change));
  mkdirSync(join(topic.dir, 'attachments'), { recursive: true });
  mkdirSync(join(topic.dir, 'tmp/worktree/.cache'), { recursive: true });
  mkdirSync(join(topic.dir, 'tmp/worktree/empty-dir'), { recursive: true });
  mkdirSync(join(topic.dir, 'tmp/partial'), { recursive: true });
  const file = (dir: string, path: string, text: string, days: number) => {
    const at = join(dir, path);
    writeFileSync(at, text);
    ago(at, days * DAY);
    return at;
  };
  const img = file(topic.dir, 'attachments/expired.png', '过期资料', 40);
  const img2 = file(topic.dir, 'attachments/recent.png', 'recent', 2);
  const clip = file(topic.dir, 'attachments/demo.mp4', 'video-bytes', 1);
  const kept = file(topic.dir, 'attachments/kept.png', '保留', 40);
  const rfc = file(topic.dir, 'artifacts/rfc.md', 'document', 40);
  const artifactImg = file(topic.dir, 'artifacts/old.png', 'a formal output', 40);
  const wtGit = file(topic.dir, 'tmp/worktree/.cache/state', 'cached build state..\n', 5);
  const wtCode = file(topic.dir, 'tmp/worktree/index.ts', 'export const ok = 1;\n', 5);
  symlinkSync(wtCode, join(topic.dir, 'tmp/worktree/link.ts'));
  const partialKeep = file(topic.dir, 'tmp/partial/keep.txt', 'stay', 5);
  const partialDrop = file(topic.dir, 'tmp/partial/drop.txt', 'remove', 5);
  mkdirSync(join(archived.dir, 'attachments'));
  const archivedFile = file(archived.dir, 'attachments/archived.png', 'archived', 40);
  t.topics.archive(archived.id);

  const keptAddress = topicPathResource(topic.id, 'attachments/kept.png');
  const partialKeepAddress = topicPathResource(topic.id, 'tmp/partial/keep.txt');
  const scan = async () => {
    const report = await inventory(url);
    return { report, row: report.topics.find(({ id }) => id === topic.id)! };
  };
  const retain = (resource: string, on: boolean) => fetch(`${url}/api/topics/${topic.id}/files/retention`, json('PUT', { resource, on }));
  assert.equal((await retain(keptAddress, true)).status, 200);
  assert.equal((await retain(partialKeepAddress, true)).status, 200);

  const before = (await scan()).row;
  // Categorized into image / media / file; artifacts/ and retained files are never offered.
  assert.equal(before.categories.image.files, 2);
  assert.equal(before.categories.media.files, 1);
  // tmp/worktree collapses into 1 whole-directory unit (with 2 regular files including .cache/state) + tmp/partial/drop.txt.
  assert.equal(before.categories.file.units, 2);
  assert.equal(before.categories.file.files, 3);
  const wtItem = before.items.find((item) => item.path === 'tmp/worktree')!;
  assert.equal(wtItem.isDir, true);
  assert.equal(wtItem.retainable, false);
  assert.equal(wtItem.files, 2);
  assert.equal(before.items.some((item) => item.path.startsWith('artifacts/')), false);
  assert.equal(before.items.some((item) => item.path === 'attachments/kept.png'), false);
  assert.equal(before.items.some((item) => item.path === 'tmp/partial/keep.txt'), false);

  const clean = (body: object) => runClean(url, body);
  const confirm = (scanned: Awaited<ReturnType<typeof scan>>, cats: ('image' | 'media' | 'file')[]) => clean({
    topics: cats.map((category) => ({ topicId: topic.id, category, revision: scanned.row.categories[category].revision })),
  });
  assert.equal((await clean({})).status, 400);

  // Adding a file or changing retention after scan causes a 409 and removes nothing.
  let shown = await scan();
  const copied = file(topic.dir, 'attachments/copied.png', 'copied', 40);
  assert.equal((await confirm(shown, ['image'])).status, 409);
  rmSync(copied);
  shown = await scan();
  assert.equal((await retain(keptAddress, false)).status, 200);
  assert.equal((await confirm(shown, ['image'])).status, 409);
  assert.ok([img, img2, kept].every(existsSync), 'nothing is removed when the set changed');
  assert.equal((await retain(keptAddress, true)).status, 200);

  // Replacing a file with another of the same path, size and mtime still changes version -> 409.
  const same = file(topic.dir, 'attachments/same.png', 'first file', 40);
  shown = await scan();
  rmSync(same);
  const swapped = file(topic.dir, 'attachments/same.png', 'other file', 40);
  assert.equal(lstatSync(swapped).size, 10);
  assert.equal((await confirm(shown, ['image'])).status, 409);
  assert.ok([img, swapped].every(existsSync), 'nothing is removed when a file was replaced');
  assert.equal(readFileSync(swapped, 'utf8'), 'other file');
  rmSync(swapped);

  // Single-topic clean of media item (with 409 check on stale version first).
  shown = await scan();
  const clipItem = shown.row.items.find((item) => item.path === 'attachments/demo.mp4')!;
  assert.equal((await clean({ topicId: topic.id, items: [{ resource: clipItem.resource, version: 'stale' }] })).status, 409);
  const mediaRes = await clean({ topicId: topic.id, items: [{ resource: clipItem.resource, version: clipItem.version }] });
  assert.equal(mediaRes.status, 200);
  assert.deepEqual(mediaRes.job?.done, { units: 1, files: 1, bytes: 11 });
  assert.equal(mediaRes.job?.failed, 0);
  assert.equal(existsSync(clip), false);

  // Batch clean of file category removes tmp/worktree whole (including a hidden folder, symlink, empty dir) and tmp/partial/drop.txt.
  shown = await scan();
  const fileRes = await confirm(shown, ['file']);
  assert.equal(fileRes.status, 200);
  assert.deepEqual(fileRes.job?.done, {
    units: 2,
    files: 3,
    bytes: Buffer.byteLength('ref: refs/heads/main\n') + Buffer.byteLength('export const ok = 1;\n') + Buffer.byteLength('remove'),
  });
  assert.equal(fileRes.job?.failed, 0);
  assert.equal(existsSync(join(topic.dir, 'tmp/worktree')), false, 'whole directory including hidden folder/symlinks/empty-dir is gone');
  assert.equal(existsSync(partialDrop), false);
  assert.ok([partialKeep, img, img2, kept, rfc, artifactImg, archivedFile].every(existsSync));

  // Batch clean of image category removes both unprotected images.
  shown = await scan();
  const imgRes = await confirm(shown, ['image']);
  assert.equal(imgRes.status, 200);
  assert.deepEqual(imgRes.job?.done, { units: 2, files: 2, bytes: 18 });
  assert.equal(imgRes.job?.failed, 0);
  assert.ok(![img, img2, wtGit].some(existsSync));
  assert.ok([kept, partialKeep, rfc, artifactImg, archivedFile].every(existsSync));

  const filesDir = realpathSync(join(topic.dir, 'attachments'));
  assert.deepEqual(
    changes.filter((change) => (change as { kind: string }).kind === 'deleted').map((change) => (change as { resource: string }).resource).sort(),
    [
      topicPathResource(topic.id, 'attachments/demo.mp4'),
      topicPathResource(topic.id, 'attachments/expired.png'),
      topicPathResource(topic.id, 'attachments/recent.png'),
      topicPathResource(topic.id, 'tmp/partial/drop.txt'),
      topicPathResource(topic.id, 'tmp/worktree'),
    ],
  );
  assert.deepEqual(changes.find((change) => (change as { kind: string }).kind === 'retention'),
    { kind: 'retention', topicId: topic.id, resource: keptAddress, entry: { path: join(filesDir, 'kept.png') } });

  // Multi-topic batch isolates revision checks per topic: if one topic changes after scan, unchanged topics still clean cleanly.
  mkdirSync(join(parent.dir, 'attachments'), { recursive: true });
  const parentImg = file(parent.dir, 'attachments/parent.png', 'parent-img', 1);
  const childImg = file(topic.dir, 'attachments/child.png', 'child-img', 1);
  const multiReport = await inventory(url);
  const parentRev = multiReport.topics.find((row) => row.id === parent.id)!.categories.image.revision!;
  const childRev = multiReport.topics.find((row) => row.id === topic.id)!.categories.image.revision!;
  // Modify child after scan while leaving parent untouched.
  const childExtra = file(topic.dir, 'attachments/extra.png', 'extra', 0);
  const multiRes = await clean({
    topics: [
      { topicId: parent.id, category: 'image', revision: parentRev },
      { topicId: topic.id, category: 'image', revision: childRev },
    ],
  });
  assert.equal(multiRes.status, 200);
  assert.deepEqual(multiRes.job?.done, { units: 1, files: 1, bytes: 10 });
  assert.equal(multiRes.job?.failed, 0);
  assert.equal(multiRes.job?.skippedTopics, 1);
  assert.equal(existsSync(parentImg), false, 'unchanged topic is cleaned');
  assert.ok(existsSync(childImg) && existsSync(childExtra), 'changed topic is skipped untouched');
  const notices = t.host.runtime.get('notices').list();
  const cleanNotice = notices.find((n) => n.key === 'storage:clean');
  assert.ok(cleanNotice && /1 个文件/.test(cleanNotice.text) && /跳过 1 个已变化的主题/.test(cleanNotice.text), 'completion notice reports removed and skipped counts');
  await t.close();
});

test('Git checkouts in a topic are never cleanup units, whole or by item, and protection() reports the same rules', async () => {
  const t = await testHost();
  const url = t.host.url;
  const topic = t.topics.create({ title: 'Worktrees' });
  const base = realpathSync(topic.dir);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' }).toString();
  // A repository outside the topic, with two linked worktrees inside its tmp/: one at the top, one nested.
  const repo = testDirectory('storage-git-repo-');
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'one');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'first');
  const top = join(base, 'tmp/wt'), nested = join(base, 'tmp/sub/wt');
  mkdirSync(join(base, 'tmp/sub'), { recursive: true });
  for (const [dir, branch] of [[top, 'top'], [nested, 'nested']] as const) {
    git(repo, 'worktree', 'add', '-q', '-b', branch, dir);
    writeFileSync(join(dir, 'a.txt'), 'unmerged change');
    git(repo, 'worktree', 'lock', dir);
  }
  // A tracked folder holding a nested repository with its own commit.
  const vendored = join(base, 'tmp/sub/tracked/inner');
  mkdirSync(vendored, { recursive: true });
  git(vendored, 'init', '-q', '-b', 'main');
  writeFileSync(join(vendored, 'b.txt'), 'own');
  git(vendored, 'add', '.');
  git(vendored, 'commit', '-qm', 'own');
  // Plain scratch beside them still goes.
  writeFileSync(join(base, 'tmp/sub/scratch.log'), 'drop');
  writeFileSync(join(base, 'tmp/sub/tracked/notes.txt'), 'drop too');
  mkdirSync(join(base, 'tmp/plain'));
  writeFileSync(join(base, 'tmp/plain/x.txt'), 'drop whole');
  const registered = () => git(repo, 'worktree', 'list', '--porcelain');
  const before = registered();

  const scan = async () => (await inventory(url)).topics.find(({ id }) => id === topic.id)!;
  const row = await scan();
  const paths = row.items.map(({ path }) => path).sort();
  assert.deepEqual(paths, ['tmp/plain', 'tmp/sub/scratch.log', 'tmp/sub/tracked/notes.txt'],
    'checkouts are not units; folders holding one are split down to what is not a checkout');

  const clean = (body: object) => runClean(url, body);
  // Item by item: asking for the checkouts themselves (at any version) removes nothing.
  const resources = t.host.runtime.get('storage.topicResources');
  const forced = await resources.clean(topic.id, ['tmp/wt', 'tmp/sub/wt', 'tmp/sub', 'tmp/sub/tracked/inner', 'tmp/wt/a.txt']
    .map((path) => ({ resource: topicPathResource(topic.id, path), version: 'dir:0:0:0:0:0:0' })));
  assert.deepEqual(forced, []);
  // The whole file category.
  const response = await clean({ topics: [{ topicId: topic.id, category: 'file', revision: row.categories.file.revision }] });
  assert.equal(response.status, 200);
  assert.ok([top, nested, vendored, join(top, '.git'), join(vendored, '.git')].every(existsSync));
  assert.equal(readFileSync(join(top, 'a.txt'), 'utf8'), 'unmerged change');
  assert.equal(registered(), before, 'the repository still knows both locked worktrees');
  assert.ok(!existsSync(join(base, 'tmp/plain')) && !existsSync(join(base, 'tmp/sub/scratch.log')) && !existsSync(join(base, 'tmp/sub/tracked/notes.txt')));

  const protection = (path: string) => resources.protection(topic.id, topicPathResource(topic.id, path));
  assert.deepEqual(await protection('tmp/wt'), { retained: false, pinned: false, mounted: false, protectedDescendant: false, gitSelf: true, gitDescendant: false });
  assert.equal((await protection('tmp/wt/a.txt'))?.gitSelf, true);
  assert.deepEqual(await protection('tmp/sub'), { retained: false, pinned: false, mounted: false, protectedDescendant: false, gitSelf: false, gitDescendant: true });
  assert.equal((await protection('tmp/sub/tracked'))?.gitDescendant, true);
  // Kept and pinned rules answer the same way cleanup applies them.
  writeFileSync(join(base, 'tmp/sub/keep.txt'), 'keep');
  const kept = topicPathResource(topic.id, 'tmp/sub/keep.txt');
  assert.equal((await fetch(`${url}/api/topics/${topic.id}/files/retention`, json('PUT', { resource: kept, on: true }))).status, 200);
  assert.equal((await protection('tmp/sub/keep.txt'))?.retained, true);
  assert.equal((await protection('tmp/sub'))?.protectedDescendant, true);
  assert.equal((await scan()).items.some(({ path }) => path === 'tmp/sub/keep.txt'), false);
  // The synchronous marks read agrees, and sees a mark the moment it is saved, including one on a parent.
  const marks = (path: string) => resources.marks(topic.id, topicPathResource(topic.id, path));
  for (const path of ['tmp/sub/keep.txt', 'tmp/sub', 'tmp/wt']) {
    const { gitSelf: _self, gitDescendant: _below, ...same } = (await protection(path))!;
    assert.deepEqual(marks(path), same, path);
  }
  assert.equal(marks('tmp/sub')?.protectedDescendant, true);
  assert.equal((await fetch(`${url}/api/topics/${topic.id}/files/retention`, json('PUT', { resource: topicPathResource(topic.id, 'tmp'), on: true }))).status, 200);
  assert.equal(marks('tmp/wt')?.retained, true);
  assert.equal(marks('tmp/missing/anything')?.retained, true, 'marks are read from the record, the path need not exist');
  assert.equal((await fetch(`${url}/api/topics/${topic.id}/files/retention`, json('PUT', { resource: topicPathResource(topic.id, 'tmp'), on: false }))).status, 200);
  assert.equal(marks('tmp/wt')?.retained, false);
  assert.equal(resources.marks('top_missing', 'res:topic/top_missing/tmp'), undefined);
  // A tracked folder in a clean worktree that holds its own repository: the worktree reports both.
  const inner = join(top, 'vendor/lib');
  mkdirSync(inner, { recursive: true });
  git(inner, 'init', '-q', '-b', 'main');
  writeFileSync(join(inner, 'c.txt'), 'c');
  git(inner, 'add', '.');
  git(inner, 'commit', '-qm', 'inner');
  assert.deepEqual(await protection('tmp/wt'), { retained: false, pinned: false, mounted: false, protectedDescendant: false, gitSelf: true, gitDescendant: true });
  assert.deepEqual({ ...await protection('tmp/wt/vendor') }, { retained: false, pinned: false, mounted: false, protectedDescendant: false, gitSelf: true, gitDescendant: true });
  // An upper-case `.GIT` is a checkout too (case-insensitive volumes accept it).
  mkdirSync(join(base, 'tmp/upper/repo/.GIT'), { recursive: true });
  writeFileSync(join(base, 'tmp/upper/repo/.GIT/HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(base, 'tmp/upper/repo/d.txt'), 'd');
  writeFileSync(join(base, 'tmp/upper/loose.txt'), 'loose');
  const upper = await scan();
  assert.deepEqual(upper.items.map(({ path }) => path).filter((path) => path.startsWith('tmp/upper')), ['tmp/upper/loose.txt']);
  assert.equal((await protection('tmp/upper'))?.gitDescendant, true);
  // A folder scanned as plain scratch that becomes a worktree before removal is kept, even at the scanned identity.
  const late = join(base, 'tmp/late');
  mkdirSync(late);
  writeFileSync(join(late, 'work.txt'), 'scratch');
  const listed = (await scan()).items.find(({ path }) => path === 'tmp/late')!;
  const { mtime, atime } = lstatSync(late);
  git(repo, 'worktree', 'add', '-q', '-b', 'late', join(base, 'tmp/late-wt'));
  writeFileSync(join(late, '.git'), readFileSync(join(base, 'tmp/late-wt/.git'), 'utf8'));
  utimesSync(late, atime, mtime);
  assert.deepEqual(await resources.clean(topic.id, [{ resource: listed.resource, version: listed.version }]), []);
  assert.ok(existsSync(join(late, 'work.txt')));
  for (const dir of [top, nested]) git(repo, 'worktree', 'unlock', dir);
  await t.close();
});

test('a topic folder that is itself a Git checkout offers nothing to clean', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Repository topic' });
  const base = realpathSync(topic.dir);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: base });
  writeFileSync(join(base, 'tmp/tracked.txt'), 'tracked');
  writeFileSync(join(base, 'stray.log'), 'stray');
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'], { cwd: base });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'all'], { cwd: base });
  const row = (await inventory(t.host.url)).topics.find(({ id }) => id === topic.id)!;
  assert.deepEqual(row.items, []);
  const resources = t.host.runtime.get('storage.topicResources');
  const stat = lstatSync(join(base, 'stray.log'));
  const version = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
  assert.deepEqual(await resources.clean(topic.id, [{ resource: topicPathResource(topic.id, 'stray.log'), version }]), []);
  assert.ok(existsSync(join(base, 'stray.log')) && existsSync(join(base, 'tmp/tracked.txt')));
  assert.equal((await resources.protection(topic.id, topicPathResource(topic.id, 'tmp/tracked.txt')))?.gitSelf, true);
  await t.close();
});

test('the real MCP probe cache survives restart, expires when idle and stays held during refresh', async (testing) => {
  let calls = 0;
  let pause: Promise<void> | undefined;
  let resume: (() => void) | undefined;
  const remote = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { method, id } = JSON.parse(Buffer.concat(chunks).toString());
    if (method === 'tools/list') {
      calls += 1;
      await pause;
    }
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'tools/list' ? { tools: [{ name: 'document', description: 'Fixture' }] } : {} }));
  }).listen(0, '127.0.0.1');
  testing.after(() => {
    resume?.();
    remote.closeAllConnections();
    remote.close();
  });
  await once(remote, 'listening');
  const addr = remote.address() as { port: number };
  let t = await testHost();
  const read = async () => (await (await fetch(`${t.host.url}/api/mcp`)).json() as { external: { tools?: unknown[] }[] }).external[0]?.tools;
  const probe = () => fetch(`${t.host.url}/api/mcp/fixture/probe`, { method: 'POST' });
  assert.equal((await fetch(`${t.host.url}/api/mcp`, json('POST', { name: 'fixture', target: `http://127.0.0.1:${addr.port}`, env: 'x-fixture=private' }))).status, 200);
  assert.equal((await probe()).status, 200);
  const dir = t.host.home.storage.paths.cache;
  const [name] = readdirSync(dir);
  assert.ok(name);
  const file = join(dir, name);
  const tools = [{ name: 'document', description: 'Fixture' }];
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), tools);
  await t.close(true);
  t = await testHost(t.home);
  assert.deepEqual(await read(), tools);
  assert.equal(calls, 1);

  const keep = (days: number) => t.config.set('settings', 'storage.cacheIdleDays', days);
  pause = new Promise((resolve) => { resume = resolve; });
  const inFlight = probe();
  await until(() => calls === 2, 'MCP refresh to start');
  ago(file, 8 * DAY);
  keep(7);
  assert.ok(existsSync(file));
  assert.equal(await read(), undefined, 'an expired entry is no longer shown while it is held for refresh');
  resume!();
  assert.equal((await inFlight).status, 200);
  assert.deepEqual(await read(), tools);

  ago(file, 8 * DAY);
  keep(0);
  assert.deepEqual(await read(), tools);
  ago(file, 8 * DAY);
  keep(7);
  assert.ok(!existsSync(file));
  assert.equal(await read(), undefined);
  assert.equal((await probe()).status, 200);
  assert.deepEqual(await read(), tools);
  await t.close();
});

test('cacheFile.read refreshes idle mtime on the opened handle and refuses symlinks', async () => {
  const home = openHome(['--home', testDirectory('hostlet-cache-read-')]);
  home.storage.configure(() => ({ cacheIdleDays: 7, logKeepDays: 30 }));
  const cache = home.storage.cacheFile<{ ok: boolean }>('probe', { target: 'fixture' });
  await cache.refresh(async () => ({ ok: true }));
  const [name] = readdirSync(home.storage.paths.cache);
  assert.ok(name);
  const file = join(home.storage.paths.cache, name);

  ago(file, 5 * DAY);
  const agedMtime = lstatSync(file).mtimeMs;
  const beforeRead = Date.now();
  assert.deepEqual(cache.read(), { ok: true });
  assert.ok(lstatSync(file).mtimeMs >= beforeRead - 1000 && lstatSync(file).mtimeMs > agedMtime, 'reading refreshes mtime');

  // A symlink in the cache directory is neither read nor touched.
  const outside = join(testDirectory('hostlet-cache-target-'), 'secret.json');
  writeFileSync(outside, JSON.stringify({ ok: false }));
  ago(outside, 3 * DAY);
  const targetMtime = lstatSync(outside).mtimeMs;
  rmSync(file);
  symlinkSync(outside, file);
  assert.equal(cache.read(), undefined);
  assert.equal(lstatSync(outside).mtimeMs, targetMtime, 'symlink target mtime stays untouched');
});

test('discarding a cache while refresh is committing leaves no stale value', async () => {
  const home = openHome(['--home', testDirectory('hostlet-cache-discard-')]);
  const cache = home.storage.cacheFile<{ ok: boolean }>('probe', 'discard');
  const first = cache.refresh(async () => ({ ok: true }));
  await Promise.resolve();
  cache.discard();
  await first;
  assert.equal(cache.read(), undefined);
});

test('backup snapshots are listed whole, deleted only at the confirmed version and links are never followed', async () => {
  const t = await testHost();
  const backups = join(t.home, 'backups');
  const outside = testDirectory('hostlet-backup-outside-');
  writeFileSync(join(outside, 'precious'), 'outside data');
  const snapshot = join(backups, 'artifacts-migration-20261202T104201');
  mkdirSync(join(snapshot, 'nested'), { recursive: true });
  writeFileSync(join(snapshot, 'hostlet.db'), 'database copy');
  writeFileSync(join(snapshot, 'nested', 'note.md'), 'note');
  symlinkSync(outside, join(snapshot, 'linked'), 'dir');
  writeFileSync(join(backups, 'k-20261127-104639.tar'), 'archive');
  symlinkSync(outside, join(backups, 'linked-snapshot'), 'dir');
  ago(join(backups, 'k-20261127-104639.tar'), DAY);

  let report = await inventory(t.host.url);
  const items = report.categories.backups.items;
  assert.deepEqual(items.map((item) => [item.name, item.isDir, item.files, item.bytes]), [
    ['artifacts-migration-20261202T104201', true, 2, 17],
    ['k-20261127-104639.tar', false, 1, 7],
  ], 'newest first; a linked snapshot is neither listed nor measured');
  assert.equal(report.categories.backups.bytes, 24);
  const clean = (body: unknown) => runClean(t.host.url, body);
  const [dir, file] = items;

  writeFileSync(join(snapshot, 'nested', 'late'), 'x');
  assert.equal((await clean({ backups: [{ name: dir!.name, version: dir!.version }] })).status, 409, 'a snapshot that changed is not deleted');
  assert.ok(existsSync(snapshot));
  assert.equal((await clean({ backups: [{ name: 'linked-snapshot', version: dir!.version }] })).status, 409);
  assert.equal((await clean({ backups: [{ name: '../secrets', version: dir!.version }] })).status, 409);
  assert.equal((await clean({ backups: [] })).status, 400);

  report = await inventory(t.host.url);
  const fresh = report.categories.backups.items.find((item) => item.name === dir!.name)!;
  const res = await clean({ backups: [{ name: fresh.name, version: fresh.version }] });
  assert.equal(res.status, 200);
  assert.deepEqual(res.job?.done, { units: 1, files: 3, bytes: 18 });
  assert.equal(res.job?.failed, 0);
  assert.ok(!existsSync(snapshot));
  assert.equal(readFileSync(join(outside, 'precious'), 'utf8'), 'outside data', 'a link inside a snapshot goes, its target stays');
  assert.ok(existsSync(join(backups, file!.name)) && lstatSync(join(backups, 'linked-snapshot')).isSymbolicLink(), 'unselected snapshots stay');
  await t.close();
});

test('account directories offer cache, logs and sessions their client declares, skip busy and adopted accounts and keep credentials', async () => {
  const { echoAdapter } = await import('./fixtures/echo-adapter.ts');
  const { protocols: _none, ...echo } = echoAdapter;
  const adapter = {
    ...echo, title: 'Stored', sessions: async () => [],
    account: {
      env: () => ({}),
      storage: () => [
        { path: 'client/log', kind: 'log' as const },
        { path: 'client/sessions', kind: 'sessions' as const },
        { path: 'client/history.db', kind: 'sessions' as const },
        { path: 'auth', kind: 'cache' as const },
        { path: '../escape', kind: 'log' as const },
        { path: 'linked', kind: 'cache' as const },
      ],
      methods: [{ id: 'login', name: 'Login', credentialFile: (dir: string) => join(dir, 'auth', 'token'), login: ['true'] as [string] }],
    },
  };
  const t = await testHost(undefined, [{
    name: 'adapter-stored',
    start(ctx) { ctx.implement('adapter', { name: 'stored', adapter: adapter }); },
  }]);
  const entry = t.host.runtime.get('entry');
  const outside = testDirectory('hostlet-account-outside-');
  writeFileSync(join(outside, 'kept'), 'outside');
  const seed = async (name: string) => {
    const account = await entry.invoke('keys.account_add', { adapter: 'stored', name }) as { id: string; dir: string };
    const put = (path: string, body: string) => {
      mkdirSync(join(account.dir, path, '..'), { recursive: true });
      writeFileSync(join(account.dir, path), body);
    };
    put('auth/token', 'secret');
    put('Library/Caches/app/blob', 'cached!');
    put('Library/Application Support/app/state', 'state');
    put('client/log/run.log', 'log');
    put('client/sessions/s1.jsonl', 'session one');
    put('client/history.db', 'db');
    put('client/config.toml', 'config');
    symlinkSync(outside, join(account.dir, 'linked'), 'dir');
    const member = t.members.save({ name: `${name} member`, adapter: 'stored', key: account.id });
    return { ...account, member };
  };
  const free = await seed('Free');
  const adopted = await seed('Adopted');
  const topic = t.topics.create({ title: 'Account storage' });
  await t.instances.adopt(topic.id, adopted.member.id, 'outside-session');

  type Accounts = { accountId: string; busy: boolean; sessionsKept: boolean; files: number; bytes: number; items: { path: string; kind: string; version: string; bytes: number }[] }[];
  const accounts = async () => {
    const report = await inventory(t.host.url) as unknown as { accounts: Accounts; categories: { accounts: { bytes: number; reclaimable: { bytes: number } } } };
    return { report, find: (id: string) => report.accounts.find((one) => one.accountId === id)! };
  };
  let { report, find } = await accounts();
  const kinds = (id: string) => find(id).items.map((item) => `${item.kind}:${item.path}`).sort();
  assert.deepEqual(kinds(free.id), ['cache:Library/Caches', 'log:client/log', 'sessions:client/history.db', 'sessions:client/sessions'],
    'credentials, paths outside the directory and links are never offered');
  assert.equal(find(free.id).bytes, 6 + 7 + 5 + 3 + 11 + 2 + 6);
  assert.equal(find(adopted.id).busy, true, 'a member running on it keeps the account out');
  assert.deepEqual(find(adopted.id).items, []);
  assert.equal(report.categories.accounts.bytes, find(free.id).bytes + find(adopted.id).bytes);
  assert.equal(report.categories.accounts.reclaimable.bytes, 7 + 3 + 11 + 2);
  const clean = (accountId: string, items: { path: string; version: string }[]) =>
    runClean(t.host.url, { accounts: [{ accountId, items }] });
  const pick = (id: string, ...paths: string[]) => find(id).items.filter((item) => paths.includes(item.path)).map(({ path, version }) => ({ path, version }));
  assert.equal((await clean(adopted.id, [{ path: 'Library/Caches', version: 'any' }])).status, 409);

  await t.instances.stop({ memberId: adopted.member.id }, { force: true });
  ({ find } = await accounts());
  assert.equal(find(adopted.id).busy, false);
  assert.equal(find(adopted.id).sessionsKept, true);
  assert.deepEqual(kinds(adopted.id), ['cache:Library/Caches', 'log:client/log'], 'an adopted session keeps the session history');
  assert.equal((await clean(adopted.id, [{ path: 'client/sessions', version: 'any' }])).status, 409);

  const wanted = pick(free.id, 'Library/Caches', 'client/log', 'client/sessions', 'client/history.db');
  writeFileSync(join(free.dir, 'client', 'log', 'late.log'), 'later');
  assert.equal((await clean(free.id, wanted)).status, 409, 'a changed item fails the whole set');
  assert.ok(existsSync(join(free.dir, 'Library', 'Caches', 'app', 'blob')));
  ({ find } = await accounts());
  const res = await runClean(t.host.url, {
    accounts: [
      { accountId: free.id, items: pick(free.id, 'Library/Caches', 'client/log', 'client/sessions', 'client/history.db') },
      { accountId: adopted.id, items: pick(adopted.id, 'Library/Caches', 'client/log') },
    ],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.job?.done, { units: 6, files: 7, bytes: 7 + 3 + 5 + 11 + 2 + 7 + 3 });
  assert.equal(res.job?.failed, 0);
  for (const gone of ['Library/Caches', 'client/log', 'client/sessions', 'client/history.db']) assert.ok(!existsSync(join(free.dir, gone)), gone);
  assert.equal(readFileSync(join(free.dir, 'auth', 'token'), 'utf8'), 'secret');
  assert.ok(existsSync(join(free.dir, 'Library', 'Application Support', 'app', 'state')) && existsSync(join(free.dir, 'client', 'config.toml')));
  assert.equal(readFileSync(join(outside, 'kept'), 'utf8'), 'outside');
  assert.ok(existsSync(join(adopted.dir, 'client', 'sessions', 's1.jsonl')) && !existsSync(join(adopted.dir, 'client', 'log')));
  await t.close();
});

test('host.storage logs phase timings, emits spans, times out a stuck single-flight scan with abort, and recovers on retry', async () => {
  const home = openHome(['--home', testDirectory('hostlet-scan-timeout-')]);
  const stopLogging = setLogWriter(home.storage.writeLog);
  const runtime = new Runtime();
  const spans: string[] = [];
  let hangCandidates = true;
  let abortedCount = 0;
  let candidateCalls = 0;
  let releaseHung: (() => void) | undefined;

  const core = [
    storePlugin(home), pushPlugin, entryPlugin(home), configPlugin(home), i18nPlugin, noticesPlugin(home),
    membersPlugin(home), topicsPlugin(home), messagesPlugin, instancesPlugin(home),
    homePlugin(home),
  ];
  for (const plugin of core) await runtime.load(plugin);
  await runtime.load(storagePlugin(home, storageTestExt(runtime), { scanTimeoutMs: 80 }));
  await runtime.load({
    name: 'storage-scan-fixture',
    start(ctx) {
      ctx.provide('spans', (name, _attrs, run) => {
        spans.push(name);
        return run();
      });
      ctx.provide('storage.topicResources', {
        async candidates() { return []; },
        async scan(_topicIds, options) {
          const signal = options?.signal;
          candidateCalls += 1;
          if (!hangCandidates) return [];
          return await new Promise((resolve, reject) => {
            const onAbort = () => {
              abortedCount += 1;
              reject(signal?.reason ?? new Error('aborted'));
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            releaseHung = () => {
              signal?.removeEventListener('abort', onAbort);
              resolve([]);
            };
          });
        },
        async systemRecords() { return []; },
        async clean() { return []; },
        async protection() { return undefined; },
        marks() { return undefined; },
      });
      ctx.provide('storage.accounts', {
        async inventory() { return []; },
        async clean() { return undefined; },
      });
    },
  });
  await runtime.finishStart();
  try {
    const url = runtime.get('entry').url;
    // Two concurrent requests join the same single-flight scan; when it times out, both get 504 and the scan is aborted & released.
    const [first, second] = await Promise.all([
      fetch(`${url}/api/host/storage`),
      fetch(`${url}/api/host/storage`),
    ]);
    assert.equal(first.status, 504);
    assert.equal(second.status, 504);
    assert.equal(candidateCalls, 1, 'concurrent callers shared one single-flight scan');
    assert.equal(abortedCount, 1, 'timed-out scan aborted its AbortSignal');
    const body = await first.json() as { error?: string };
    assert.match(body.error ?? '', /topics/);

    const logAfterTimeout = readFileSync(home.storage.paths.hostLog, 'utf8');
    assert.match(logAfterTimeout, /存储盘点超时.*卡在阶段：.*topics/);

    // Next request must start a fresh scan and succeed, logging all phase timings and emitting spans.
    hangCandidates = false;
    spans.length = 0;
    const report = await inventory(url);
    assert.equal(candidateCalls, 2, 'single-flight slot was released after timeout');
    assert.ok(report.checkedAt > 0);
    for (const expected of ['storage.inventory', 'storage.topics', 'storage.accounts', 'storage.globalAreas', 'storage.disks']) {
      assert.ok(spans.includes(expected), `missing span ${expected}`);
    }
    const logAfterOk = readFileSync(home.storage.paths.hostLog, 'utf8');
    assert.match(logAfterOk, /存储盘点完成（.*topics=\d+ms.*accounts=\d+ms.*globalAreas=\d+ms.*disks=\d+ms.*inventory=\d+ms/);
  } finally {
    releaseHung?.();
    await runtime.shutdown(true);
    stopLogging();
  }
});

test('multi-level nested Git checkouts split cleanly without losing sibling units, and globalAreas reuses account totals plus stray files', async () => {
  const t = await testHost(testDirectory('hostlet-nested-git-'));
  const topic = t.topics.create({ title: 'Nested git split' });
  const put = (rel: string, body: string) => {
    const file = join(topic.dir, rel);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, body);
  };
  put('tmp/outer/mid/repo/.git/HEAD', 'ref: refs/heads/main\n');
  put('tmp/outer/mid/repo/src/app.ts', 'tracked code');
  put('tmp/outer/top-sibling.txt', 'hello');
  put('tmp/outer/mid/mid-sibling/note.txt', 'world!');

  const accountsRoot = t.host.home.path('secrets', 'accounts');
  mkdirSync(accountsRoot, { recursive: true });
  writeFileSync(join(accountsRoot, 'stray.txt'), 'stray123');

  const report = await inventory(t.host.url);
  const row = report.topics.find((item) => item.id === topic.id)!;
  const paths = row.items.map((item) => [item.path, item.isDir, item.bytes]);
  assert.deepEqual(paths, [
    ['tmp/outer/mid/mid-sibling', true, 6],
    ['tmp/outer/top-sibling.txt', false, 5],
  ]);
  assert.equal(report.categories.accounts.bytes, 8, 'stray files under secrets/accounts are still counted');
  await t.close();
});

test('background storage cleanup streams progress via SSE, rejects concurrent jobs, and stops cleanly on cancel', async () => {
  let gateRelease: (() => void) | undefined;
  let gateHit = false;
  const t = await testHost();
  const topicA = t.topics.create({ title: 'Batch A' });
  const topicB = t.topics.create({ title: 'Batch B' });
  mkdirSync(join(topicA.dir, 'attachments'), { recursive: true });
  mkdirSync(join(topicB.dir, 'attachments'), { recursive: true });
  const fileA1 = join(topicA.dir, 'attachments', 'a1.png');
  const fileA2 = join(topicA.dir, 'attachments', 'a2.png');
  const fileB1 = join(topicB.dir, 'attachments', 'b1.png');
  writeFileSync(fileA1, 'aaaaaaaaaa');
  writeFileSync(fileA2, 'bbbbbbbbbb');
  writeFileSync(fileB1, 'cccccccccc');

  const report = await inventory(t.host.url);
  const revA = report.topics.find((row) => row.id === topicA.id)!.categories.image.revision!;
  const revB = report.topics.find((row) => row.id === topicB.id)!.categories.image.revision!;

  // Pause after the first unit is removed so we can assert single-flight 409, live progress and cancellation.
  const resources = t.host.runtime.get('storage.topicResources');
  const originalClean = resources.clean.bind(resources);
  let firstRemoved: string | undefined;
  resources.clean = async (topicId, entries, options) => {
    const out = [];
    for (const entry of entries) {
      if (options?.signal?.aborted) break;
      const done = await originalClean(topicId, [entry], { signal: options?.signal, onProgress: options?.onProgress });
      out.push(...done);
      if (!gateHit) {
        firstRemoved = done[0]?.resource;
        gateHit = true;
        await new Promise<void>((resolve) => { gateRelease = resolve; });
      }
    }
    return out;
  };

  const events: StorageCleanJob[] = [];
  const off = t.watchPush('storage.clean', (payload) => {
    const job = (payload as { items?: StorageCleanJob[] }).items?.[0];
    if (job) events.push(job);
  });
  try {
    const started = await fetch(`${t.host.url}/api/host/storage/clean`, json('POST', {
      topics: [
        { topicId: topicA.id, category: 'image', revision: revA },
        { topicId: topicB.id, category: 'image', revision: revB },
      ],
    }));
    assert.equal(started.status, 200);
    const initial = await started.json() as StorageCleanJob;
    assert.equal(initial.status, 'running');
    assert.deepEqual(initial.total, { units: 3, files: 3, bytes: 30 });
    assert.deepEqual(initial.remaining, { units: 3, files: 3, bytes: 30 });

    await until(() => gateHit, 'first unit to be deleted and pause');

    // A freshly connected SSE client receives the in-progress cleanup snapshot immediately.
    const sseController = new AbortController();
    const sseRes = await fetch(`${t.host.url}/api/events`, { signal: AbortSignal.any([sseController.signal, AbortSignal.timeout(5_000)]) });
    const reader = sseRes.body!.getReader();
    let sseBuf = '';
    while (!sseBuf.includes('event: storage.clean\n')) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += Buffer.from(value).toString('utf8');
    }
    sseController.abort();
    const pushed = JSON.parse(/event: storage\.clean\ndata: (.+)\n/.exec(sseBuf)![1]!) as { op: string; items: StorageCleanJob[] };
    assert.deepEqual([pushed.op, pushed.items.map((job) => job.status)], ['replace', ['running']], 'the job, as a one-row collection');

    // Second concurrent cleanup request is rejected with 409.
    const second = await fetch(`${t.host.url}/api/host/storage/clean`, json('POST', {
      topics: [{ topicId: topicB.id, category: 'image', revision: revB }],
    }));
    assert.equal(second.status, 409);

    // Mid-flight status reports exact cleaned and remaining counts.
    const mid = await readCleanJob(t.host.url);
    assert.equal(mid?.id, initial.id);
    assert.equal(mid?.status, 'running');
    assert.deepEqual(mid?.done, { units: 1, files: 1, bytes: 10 });
    assert.deepEqual(mid?.remaining, { units: 2, files: 2, bytes: 20 });

    // Cancel while in progress: transitions to cancelling, finishes current unit, leaves remaining files untouched.
    const cancelRes = await fetch(`${t.host.url}/api/host/storage/clean/cancel`, { method: 'POST' });
    assert.equal(cancelRes.status, 200);
    const cancelling = ((await cancelRes.json()) as { job: StorageCleanJob }).job;
    assert.equal(cancelling.status, 'cancelling');
    gateRelease?.();

    const finalJob = await waitClean(t.host.url, initial.id);
    assert.equal(finalJob.status, 'cancelled');
    assert.deepEqual(finalJob.done, { units: 1, files: 1, bytes: 10 });
    assert.deepEqual(finalJob.remaining, { units: 2, files: 2, bytes: 20 });
    // Candidate enumeration order within a topic is unspecified (readdir + concurrent lstat); assert whichever unit
    // of topicA finished first is gone while its sibling in topicA and topicB's file remain untouched.
    const topicAFiles = new Map<string, string>([
      [topicPathResource(topicA.id, 'attachments/a1.png'), fileA1],
      [topicPathResource(topicA.id, 'attachments/a2.png'), fileA2],
    ]);
    assert.ok(firstRemoved && topicAFiles.has(firstRemoved), 'first completed unit belongs to topic A');
    const removedFile = topicAFiles.get(firstRemoved)!;
    const untouchedInA = removedFile === fileA1 ? fileA2 : fileA1;
    assert.equal(existsSync(removedFile), false, 'completed unit was removed');
    assert.equal(existsSync(untouchedInA), true, 'remaining unit in same topic stays untouched after cancel');
    assert.equal(existsSync(fileB1), true, 'later topic stays untouched after cancel');
    assert.ok(events.some((e) => e.status === 'running') && events.some((e) => e.status === 'cancelling') && events.at(-1)?.status === 'cancelled');

    const notice = t.host.runtime.get('notices').list().find((n) => n.key === 'storage:clean');
    assert.ok(notice && /已中止存储清理/.test(notice.text) && /1 个文件/.test(notice.text) && /2 个文件/.test(notice.text));
  } finally {
    off();
  }
  await t.close();
});

test('global topic-root whitelist protects exact names and simple * globs, rejects invalid entries, and is served live by its own route', async () => {
  const t = await testHost();
  const url = t.host.url;
  const one = t.topics.create({ title: 'One' });
  const two = t.topics.create({ title: 'Two' });
  mkdirSync(join(one.dir, '.venv-a'), { recursive: true });
  writeFileSync(join(one.dir, '.venv-a', 'pyvenv.cfg'), 'home = x\n');
  writeFileSync(join(one.dir, 'keep.local'), 'keep');
  writeFileSync(join(one.dir, 'foo..bar'), 'keep');
  writeFileSync(join(one.dir, 'drop.log'), 'drop');
  writeFileSync(join(two.dir, '.venv-b'), 'file named venv');
  writeFileSync(join(two.dir, 'other.txt'), 'drop');
  const getWhitelist = async () => await (await fetch(`${url}/api/host/storage/whitelist`)).json() as {
    system: { name: string; owner: string; ownerTitle?: string; about?: string }[];
    entries: string[];
  };
  const put = (entries: unknown) => fetch(`${url}/api/host/storage/whitelist`, json('PUT', { entries }));
  const scan = async () => await inventory(url);
  const row = (report: Awaited<ReturnType<typeof scan>>, id: string) => report.topics.find((entry) => entry.id === id)!;
  // Whitelist route works immediately without running a full storage inventory scan.
  const initialWl = await getWhitelist();
  const byName = new Map(initialWl.system.map((item) => [item.name, item]));
  for (const name of ['topic.json', 'channel.jsonl', 'summary.md', '.git', '.attachment-refs', 'traces']) {
    const item = byName.get(name);
    assert.ok(item, `whitelist.system should include ${name}`);
    assert.equal(item.owner, 'core', `${name} should be owned by core`);
    assert.equal(item.ownerTitle, undefined, `core record ${name} should omit ownerTitle`);
    assert.ok(item.about && item.about.length > 0, `${name} should carry a description`);
  }
  for (const name of ['works.json', 'plans.json', 'mcp.json', 'notes.jsonl', 'skills', 'view.json']) {
    const item = byName.get(name);
    assert.ok(item, `whitelist.system should include ${name}`);
    assert.notEqual(item.owner, 'core', `${name} should be owned by its plugin`);
    assert.ok(item.ownerTitle && item.ownerTitle.length > 0, `${name} should carry plugin ownerTitle`);
    assert.ok(item.about && item.about.length > 0, `${name} should carry a description`);
  }
  assert.equal(byName.size, initialWl.system.length);
  assert.deepEqual(initialWl.entries, []);
  let report = await scan();
  assert.equal('systemRecords' in report, false, 'GET /api/host/storage no longer duplicates systemRecords');
  assert.deepEqual(row(report, one.id).items.map((item) => item.path).sort(), ['.venv-a', 'drop.log', 'foo..bar', 'keep.local']);
  assert.equal(isRecordName('.venv-a', ['.venv-*']), true);
  assert.equal(isRecordName('keep.local', ['*.local']), true);
  assert.equal(isRecordName('foo..bar', ['foo..bar']), true);
  assert.equal(isRecordName('anything', ['*']), false, 'empty literal * must never match');
  assert.equal(isRecordName('anything', ['**']), false, 'empty literal ** must never match');
  assert.equal(isRecordName('a*b', ['a*b']), false);
  const savedRes = await put(['.venv-*', '*.local', 'foo..bar']);
  assert.equal(savedRes.status, 200);
  const saved = await savedRes.json() as {
    system: { name: string; owner: string; ownerTitle?: string; about?: string }[];
    entries: string[];
  };
  assert.deepEqual(saved.entries, ['.venv-*', '*.local', 'foo..bar']);
  assert.deepEqual(saved.system, initialWl.system);
  assert.deepEqual((await getWhitelist()).entries, ['.venv-*', '*.local', 'foo..bar']);
  const pluginSettings = () => JSON.parse(readFileSync(join(t.home, 'data', 'storage', 'settings.json'), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(pluginSettings().topicWhitelist, ['.venv-*', '*.local', 'foo..bar']);
  // Adding a system record name to custom whitelist does not drop or hijack its system attribution.
  const overlapRes = await put(['.venv-*', '*.local', 'foo..bar', 'plans.json']);
  assert.equal(overlapRes.status, 200);
  const overlap = await overlapRes.json() as {
    system: { name: string; owner: string; ownerTitle?: string; about?: string }[];
    entries: string[];
  };
  assert.equal(overlap.system.find((item) => item.name === 'plans.json')?.owner, 'plans');
  assert.equal(overlap.system.some((item) => item.owner === 'storage'), false);
  assert.equal((await put(['.venv-*', '*.local', 'foo..bar'])).status, 200);
  report = await scan();
  assert.deepEqual(row(report, one.id).items.map((item) => item.path), ['drop.log']);
  assert.deepEqual(row(report, two.id).items.map((item) => item.path), ['other.txt']);
  for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'a*b', '*', '**']) {
    assert.equal((await put([bad])).status, 400, `invalid whitelist entry should be rejected: ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(pluginSettings().topicWhitelist, ['.venv-*', '*.local', 'foo..bar'], 'invalid saves leave the stored list unchanged');
  // Direct removal (the cleanup recheck path) also keeps a whitelisted file at its scanned version.
  const resources = t.host.runtime.get('storage.topicResources');
  const stat = lstatSync(join(one.dir, 'keep.local'));
  const version = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
  assert.deepEqual(await resources.clean(one.id, [{ resource: topicPathResource(one.id, 'keep.local'), version }]), []);
  assert.ok(existsSync(join(one.dir, 'keep.local')));
  const cleaned = await runClean(url, { topics: [{ topicId: one.id, category: 'file', revision: row(report, one.id).categories.file.revision }] });
  assert.equal(cleaned.status, 200);
  assert.equal(existsSync(join(one.dir, 'drop.log')), false);
  assert.equal(existsSync(join(one.dir, 'keep.local')), true);
  assert.equal(existsSync(join(one.dir, 'foo..bar')), true);
  assert.equal(existsSync(join(one.dir, '.venv-a', 'pyvenv.cfg')), true);
  // Removing a pattern makes the matching entries cleanable again in every topic.
  assert.equal((await put(['*.local'])).status, 200);
  report = await scan();
  assert.ok(row(report, one.id).items.some((item) => item.path === '.venv-a'));
  assert.ok(row(report, one.id).items.some((item) => item.path === 'foo..bar'));
  assert.ok(row(report, two.id).items.some((item) => item.path === '.venv-b'));
  // The hidden setting is readable for the storage dialog but not writable through the generic config route.
  const config = await (await fetch(`${url}/api/config?scope=plugin:storage&key=topicWhitelist`)).json() as {
    groups: { fields: { hidden?: boolean; value: unknown }[] }[];
  };
  const field = config.groups[0]!.fields[0]!;
  assert.equal(field.hidden, true);
  assert.deepEqual(field.value, ['*.local']);
  assert.equal((await fetch(`${url}/api/config`, json('PUT', { scope: 'plugin:storage', updates: { topicWhitelist: [] } }))).status, 403);
  await t.close();
});

test('builtin plugins write topic-root records that are all declared in systemRecords and never offered as other', async () => {
  const t = await testHost();
  const url = t.host.url;
  const topic = t.topics.create({ title: 'Record audit' });
  assert.equal((await fetch(`${url}/api/topics/${topic.id}/works`, json('POST', { title: 'ref', url: 'https://example.test' }))).status, 200);
  assert.equal((await fetch(`${url}/api/notes`, json('POST', { topicId: topic.id, text: 'note' }))).status, 200);
  assert.equal((await fetch(`${url}/api/topics/${topic.id}/plans`, json('POST', { title: 'plan', doc: { resource: `res:topic/${topic.id}/summary.md` } }))).status, 200);
  assert.equal((await fetch(`${url}/api/mcp`, json('POST', { name: 'audit', target: 'https://upstream.example.test/mcp' }))).status, 200);
  assert.equal((await fetch(`${url}/api/topics/${topic.id}/mcp`, json('POST', { name: 'local-audit', target: 'https://local.example.test/mcp' }))).status, 200);
  // Keys only writes under the home directory; driving it still leaves the topic root free of undeclared entries.
  assert.equal((await fetch(`${url}/api/keys`, json('POST', { name: 'Audit key', protocol: 'openai', apiKey: 'fixture-key' }))).status, 200);
  assert.equal((await fetch(`${url}/api/keys`)).status, 200);
  const wl = await (await fetch(`${url}/api/host/storage/whitelist`)).json() as {
    system: { name: string; owner: string; ownerTitle?: string; about?: string }[];
    entries: string[];
  };
  const report = await inventory(url);
  const system = new Map(wl.system.map((item) => [item.name, item]));
  for (const expected of [
    'topic.json', 'channel.jsonl', 'summary.md', '.git', '.attachment-refs', 'traces',
    'background.jsonl', 'plans.json', 'handoff', 'signals.json', 'signals',
    'mcp.json', 'mcp-sources.json', '.mcp.json', 'annotations.json', 'notes.jsonl',
    'works.json', 'works.jsonl', 'skills', 'skill-sources.json', 'data', 'view.json', '.view-history.jsonl',
  ]) {
    const item = system.get(expected);
    assert.ok(item, `whitelist.system is missing the declaration for ${expected}`);
    assert.ok(item.about && item.about.length > 0, `whitelist.system entry ${expected} should have a description`);
  }
  const root = readdirSync(topic.dir);
  assert.ok(['works.json', 'plans.json', 'notes.jsonl', 'mcp.json'].every((name) => root.includes(name)));
  assert.deepEqual(root.filter((name) => !['artifacts', 'attachments', 'tmp'].includes(name) && !system.has(name)), [],
    'every topic-root entry written by a builtin plugin is declared');
  assert.deepEqual(report.topics.find((entry) => entry.id === topic.id)!.items, []);
  await t.close();
});

test('topic.records accepts both plain string shorthands and structured declarations with descriptions', async () => {
  const t = await testHost();
  await t.host.runtime.load({
    name: 'plain-record-plugin',
    title: '示例插件',
    start(ctx) {
      ctx.when('works', (works) => works.registerTopicRecords(['plain-keep.dat', { name: 'explained-keep.dat', about: '插件自定义说明' }]));
    },
  });
  const wl = await (await fetch(`${t.host.url}/api/host/storage/whitelist`)).json() as {
    system: { name: string; owner: string; ownerTitle?: string; about?: string }[];
    entries: string[];
  };
  const plain = wl.system.find((item) => item.name === 'plain-keep.dat');
  const explained = wl.system.find((item) => item.name === 'explained-keep.dat');
  assert.deepEqual(plain, { name: 'plain-keep.dat', owner: 'plain-record-plugin', ownerTitle: '示例插件' });
  assert.deepEqual(explained, { name: 'explained-keep.dat', owner: 'plain-record-plugin', ownerTitle: '示例插件', about: '插件自定义说明' });
  await t.close();
});

test('single-pass topicResources.scan and accounts.inventory report per-item callbacks and match full usage', async () => {
  const t = await testHost();
  const active = t.topics.create({ title: 'Active scan' });
  const archived = t.topics.create({ title: 'Archived scan' });
  writeFileSync(join(active.dir, 'artifacts', 'doc.md'), 'artifact-123');
  mkdirSync(join(active.dir, 'attachments'), { recursive: true });
  writeFileSync(join(active.dir, 'attachments', 'pic.png'), 'img1234');
  mkdirSync(join(active.dir, 'tmp', 'scratch'), { recursive: true });
  writeFileSync(join(active.dir, 'tmp', 'scratch', 'a.bin'), 'scratch');
  writeFileSync(join(active.dir, 'extra.tmp'), 'extra');
  writeFileSync(join(archived.dir, 'tmp', 'old.bin'), 'archived-bytes');
  t.topics.archive(archived.id);

  const resources = t.host.runtime.get('storage.topicResources');
  const seenTopics: string[] = [];
  const scanned = await resources.scan([active.id, archived.id], {
    onTopic: (result) => seenTopics.push(result.topicId),
  });
  assert.deepEqual(seenTopics.sort(), [active.id, archived.id].sort());

  const activeScan = scanned.find((entry) => entry.topicId === active.id)!;
  const archivedScan = scanned.find((entry) => entry.topicId === archived.id)!;
  const report = await inventory(t.host.url);
  assert.deepEqual(activeScan.usage, report.topics.find((row) => row.id === active.id)!.usage);
  assert.deepEqual(archivedScan.usage, report.topics.find((row) => row.id === archived.id)!.usage);
  assert.deepEqual(activeScan.candidates.map((c) => c.path).sort(), ['attachments/pic.png', 'extra.tmp', 'tmp/scratch']);
  assert.deepEqual(archivedScan.candidates, []);
  assert.ok(archivedScan.usage.bytes >= Buffer.byteLength('archived-bytes'));

  // Custom whitelist entry matching `tmp*` must only apply to `other`, never hide `tmp/` itself.
  const putRes = await fetch(`${t.host.url}/api/host/storage/whitelist`, json('PUT', { entries: ['tmp*'] }));
  assert.equal(putRes.status, 200);
  writeFileSync(join(active.dir, 'tmp-keep.txt'), 'kept');
  const afterWl = await resources.scan([active.id]);
  const pathsAfterWl = afterWl[0]!.candidates.map((c) => c.path).sort();
  assert.ok(pathsAfterWl.includes('tmp/scratch'), 'tmp/ must remain cleanable even when tmp* is whitelisted');
  assert.ok(!pathsAfterWl.includes('tmp-keep.txt'), 'other entry matching tmp* is protected');

  // storage.accounts.inventory invokes onAccount as each account completes.
  const { echoAdapter } = await import('./fixtures/echo-adapter.ts');
  const { protocols: _none, ...echo } = echoAdapter;
  await t.host.runtime.load({
    name: 'scan-cb-adapter',
    start(ctx) {
      ctx.implement('adapter', {
        name: 'scan-cb-cli',
        adapter: {
          ...echo, title: 'ScanCb', sessions: async () => [],
          account: {
            methods: [{ id: 'login', name: 'Login', credentialFile: (dir: string) => join(dir, 'auth', 'token'), login: ['true'] as [string] }],
            env: (dir: string) => ({ HOME: dir }),
            storage: () => [{ path: 'client/cache', kind: 'cache' as const }],
          },
        },
      });
    },
  });
  const acc = await t.host.runtime.get('entry').invoke('keys.account_add', { adapter: 'scan-cb-cli', name: 'Acc One' }) as { id: string; dir: string };
  mkdirSync(join(acc.dir, 'client', 'cache'), { recursive: true });
  writeFileSync(join(acc.dir, 'client', 'cache', 'x.bin'), '12345');
  const seenAccounts: string[] = [];
  const listedAccounts = await t.host.runtime.get('storage.accounts').inventory(undefined, (entry) => seenAccounts.push(entry.accountId));
  assert.deepEqual(seenAccounts, [acc.id]);
  assert.equal(listedAccounts.length, 1);
  assert.equal(listedAccounts[0]!.items[0]!.path, 'client/cache');
  await t.close();
});

test('unreadable directories do not break scans, are excluded from cleanup units, and block verified removal', async (tc) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) {
    tc.skip('POSIX chmod 000 permission test requires non-root POSIX');
    return;
  }
  const { echoAdapter } = await import('./fixtures/echo-adapter.ts');
  const { protocols: _none, ...echo } = echoAdapter;
  const t = await testHost(undefined, [{
    name: 'perm-adapter',
    start(ctx) {
      ctx.implement('adapter', {
        name: 'perm-cli',
        adapter: {
          ...echo, title: 'PermCli', sessions: async () => [],
          account: {
            methods: [{ id: 'login', name: 'Login', credentialFile: (dir: string) => join(dir, 'auth', 'token'), login: ['true'] as [string] }],
            env: (dir: string) => ({ HOME: dir }),
            storage: () => [{ path: 'client/log', kind: 'log' as const }],
          },
        },
      });
    },
  }]);
  const lockedPaths: string[] = [];
  const lock = (dir: string) => {
    chmodSync(dir, 0o000);
    lockedPaths.push(dir);
  };
  try {
    const topic = t.topics.create({ title: 'Perm topic' });
    // 1. Topic tmp/ folder with a readable sibling and an unreadable child directory.
    const parent = join(topic.dir, 'tmp', 'mixed');
    const lockedChild = join(parent, 'locked');
    mkdirSync(lockedChild, { recursive: true });
    writeFileSync(join(lockedChild, 'hidden.txt'), 'secret-inside');
    writeFileSync(join(parent, 'readable.txt'), 'readable-12');
    // Also a cleanable dir that will become unreadable right before verified removal.
    const lateDir = join(topic.dir, 'tmp', 'late-lock');
    const lateInner = join(lateDir, 'inner');
    mkdirSync(lateInner, { recursive: true });
    writeFileSync(join(lateInner, 'data.txt'), 'late');
    // 2. Backup snapshot with readable file + unreadable child directory, plus a clean snapshot that turns unreadable later.
    const backupsRoot = t.host.home.path('backups');
    const lockedBackup = join(backupsRoot, 'snap-locked');
    const lockedBackupSub = join(lockedBackup, 'secret');
    mkdirSync(lockedBackupSub, { recursive: true });
    writeFileSync(join(lockedBackup, 'ok.txt'), 'backup-ok');
    writeFileSync(join(lockedBackupSub, 'no.txt'), 'backup-secret');
    const lateBackup = join(backupsRoot, 'snap-late');
    const lateBackupSub = join(lateBackup, 'sub');
    mkdirSync(lateBackupSub, { recursive: true });
    writeFileSync(join(lateBackupSub, 'ok.txt'), 'late-bk');
    // 3. Client account directory whose cache holds an unreadable child directory alongside a readable file.
    const acc = await t.host.runtime.get('entry').invoke('keys.account_add', { adapter: 'perm-cli', name: 'Perm Acc' }) as { id: string; dir: string };
    const accLog = join(acc.dir, 'client', 'log');
    const accLogLocked = join(accLog, 'blocked');
    mkdirSync(accLogLocked, { recursive: true });
    writeFileSync(join(accLog, 'ok.log'), 'log-ok');
    writeFileSync(join(accLogLocked, 'hidden.log'), 'blocked');

    lock(lockedChild);
    lock(lockedBackupSub);
    lock(accLogLocked);

    const report = await inventory(t.host.url);
    const row = report.topics.find((item) => item.id === topic.id)!;
    const unitPaths = row.items.map((item) => item.path).sort();
    assert.deepEqual(unitPaths, ['tmp/late-lock', 'tmp/mixed/readable.txt'],
      'unreadable child forces split so only readable sibling and fully readable dirs are offered');

    // Backups: snap-locked is excluded from cleanable items, while its readable bytes stay counted in total backup usage.
    assert.deepEqual(report.categories.backups.items.map((item) => item.name), ['snap-late']);
    assert.equal(
      report.categories.backups.bytes,
      Buffer.byteLength('backup-ok') + Buffer.byteLength('late-bk'),
      'readable bytes inside unreadable backup snapshot still count in total backup usage',
    );

    // Account: client/log has an unreadable child, so it is not offered for cleanup, yet ok.log still counts in account bytes.
    const accRow = report.accounts.find((entry) => entry.accountId === acc.id)!;
    assert.deepEqual(accRow.items, []);
    assert.ok(accRow.bytes >= Buffer.byteLength('log-ok'));

    // Verified removal refuses both a topic dir and a backup snapshot that gain an unreadable child before deletion.
    const lateTopicUnit = row.items.find((item) => item.path === 'tmp/late-lock')!;
    const lateBackupUnit = report.categories.backups.items.find((item) => item.name === 'snap-late')!;
    lock(lateInner);
    lock(lateBackupSub);

    const removedTopic = await t.host.runtime.get('storage.topicResources').clean(topic.id, [
      { resource: lateTopicUnit.resource, version: lateTopicUnit.version },
    ]);
    assert.deepEqual(removedTopic, [], 'topic verified removal must refuse directory with unreadable child');
    assert.ok(existsSync(lateDir));

    const removedBackup = await cleanBackups(t.host.home, [{ name: lateBackupUnit.name, version: lateBackupUnit.version }]);
    assert.equal(removedBackup, undefined, 'backup verified removal must refuse snapshot with unreadable child');
    assert.ok(existsSync(lateBackup));
  } finally {
    for (const dir of lockedPaths) {
      try { chmodSync(dir, 0o755); } catch { /* ignore cleanup errors */ }
    }
    await t.close();
  }
});

test('measureTree aborts promptly in the worker pool when AbortSignal triggers', async () => {
  const root = testDirectory('hostlet-worker-abort-');
  for (let i = 0; i < 40; i += 1) {
    const dir = join(root, `d${i}`);
    mkdirSync(dir, { recursive: true });
    for (let j = 0; j < 25; j += 1) writeFileSync(join(dir, `f${j}.txt`), 'x');
  }
  const stat = lstatSync(root);
  const controller = new AbortController();
  controller.abort(new Error('already aborted'));
  await assert.rejects(
    () => measureTree(root, stat.mtimeMs, undefined, undefined, { signal: controller.signal }),
    /already aborted/,
  );

  // Also test cancelling a queued/in-flight batch via SharedArrayBuffer cancel flag.
  const batchController = new AbortController();
  const tasks = Array.from({ length: 16 }, () =>
    measureTree(root, stat.mtimeMs, undefined, undefined, { signal: batchController.signal }),
  );
  batchController.abort(new Error('batch cancelled'));
  const settled = await Promise.allSettled(tasks);
  assert.ok(settled.some((res) => res.status === 'rejected' && /batch cancelled/.test(String(res.reason))));
});

test('progressive storage.scan streams only to subscribed clients, allows mid-scan cleanup, caches within TTL, invalidates on mutations, and cancels cleanly', async () => {
  const realNow = Date.now;
  let clockSkewMs = 0;
  const scanStaleMs = 10 * 60_000;
  const home = openHome(['--home', testDirectory('hostlet-progressive-scan-')]);
  const runtime = new Runtime();
  const core = [
    storePlugin(home), pushPlugin, entryPlugin(home), configPlugin(home), i18nPlugin, noticesPlugin(home),
    membersPlugin(home), topicsPlugin(home), messagesPlugin, instancesPlugin(home), a2aPlugin,
    homePlugin(home),
  ];
  for (const plugin of core) await runtime.load(plugin);
  await runtime.load(storagePlugin(home, storageTestExt(runtime), { scanStaleMs, scanThrottleMs: 10 }));
  const { default: worksPlugin } = await import('../src/plugins/works/index.ts');
  await runtime.load(worksPlugin(home));
  await runtime.finishStart();

  const topics = runtime.get('topics');
  const topicA = topics.create({ title: 'Progressive A' });
  const topicB = topics.create({ title: 'Progressive B' });
  const fileA = join(topicA.dir, 'tmp', 'alpha.bin');
  const fileB = join(topicB.dir, 'tmp', 'beta.bin');
  writeFileSync(fileA, 'aaaaaaaaaa');
  writeFileSync(fileB, 'bbbbbbbbbbbbbbbbbbbb');

  // Wrap storage.topicResources.scan so we can pause between Topic A and Topic B and observe real progressive delivery.
  const resources = runtime.get('storage.topicResources');
  const realScan = resources.scan.bind(resources);
  let gateRelease: (() => void) | undefined;
  let holdSecond = true;
  let scanCalls = 0;
  let abortedOnCancel = false;
  resources.scan = async (ids, options) => {
    scanCalls += 1;
    const first = await realScan([topicA.id], options);
    if (holdSecond) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          abortedOnCancel = true;
          reject(options?.signal?.reason ?? new Error('aborted'));
        };
        if (options?.signal?.aborted) return onAbort();
        options?.signal?.addEventListener('abort', onAbort, { once: true });
        gateRelease = () => {
          options?.signal?.removeEventListener('abort', onAbort);
          resolve();
        };
      });
    }
    const rest = await realScan(ids.filter((id) => id !== topicA.id), options);
    return [...first, ...rest];
  };

  type SseFrame = { event: string; data: unknown };
  const connectSse = async (url: string) => {
    const ac = new AbortController();
    const res = await fetch(`${url}/api/events`, { signal: AbortSignal.any([ac.signal, AbortSignal.timeout(10_000)]) });
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    const frames: SseFrame[] = [];
    let buf = '';
    const pump = (async () => {
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) return;
          buf += next.value;
          let end;
          while ((end = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, end);
            buf = buf.slice(end + 2);
            const event = /^event: (.*)$/m.exec(block)?.[1];
            const data = /^data: (.*)$/m.exec(block)?.[1];
            if (event) frames.push({ event, data: data === undefined ? undefined : JSON.parse(data) });
          }
        }
      } catch { /* closed */ }
    })();
    await until(() => frames.some((f) => f.event === 'push.connected'), 'sse connected');
    const id = (frames.find((f) => f.event === 'push.connected')!.data as { id: string }).id;
    return {
      id,
      frames,
      named: (name: string) => frames.filter((f) => f.event === name).map((f) => f.data),
      close: async () => { ac.abort(); await pump; },
    };
  };

  const url = runtime.get('entry').url;
  const watched = await connectSse(url);
  const unwatched = await connectSse(url);
  Date.now = () => realNow() + clockSkewMs;
  try {
    await fetch(`${url}/api/events/subscription`, json('PUT', { client: watched.id, topics: [], events: ['storage.scan'] }));
    await fetch(`${url}/api/events/subscription`, json('PUT', { client: unwatched.id, topics: [], events: [] }));

    // Initially no snapshot exists.
    assert.deepEqual(await (await fetch(`${url}/api/host/storage/scan`)).json(), []);

    // Start progressive scan: returns immediately while Topic B is still gated.
    const startRes = await fetch(`${url}/api/host/storage/scan`, json('POST', {}));
    assert.equal(startRes.status, 200);
    const initialItems = await startRes.json() as StorageScanItem[];
    const initialSummary = initialItems.find((item) => item.kind === 'summary');
    assert.equal(initialSummary?.kind, 'summary');
    assert.equal(initialSummary.scan.status, 'scanning');

    // Watched client receives areasDone + Topic A progressively while Topic B is still blocked; unwatched gets 0 frames.
    await until(() => {
      const items = (watched.named('storage.scan') as { op: string; items?: StorageScanItem[] }[])
        .flatMap((change) => change.items ?? []);
      return items.some((item) => item.kind === 'topic' && item.topic.id === topicA.id)
        && items.some((item) => item.kind === 'summary' && item.scan.areasDone);
    }, 'areasDone and Topic A pushed mid-scan');
    assert.equal(unwatched.named('storage.scan').length, 0, 'unsubscribed client receives zero storage.scan pushes');

    const midItems = await (await fetch(`${url}/api/host/storage/scan`)).json() as StorageScanItem[];
    const midSummary = midItems.find((item) => item.kind === 'summary')!;
    const midTopicA = midItems.find((item) => item.kind === 'topic' && item.topic.id === topicA.id);
    assert.equal(midSummary.kind, 'summary');
    assert.equal(midSummary.scan.status, 'scanning');
    assert.equal(midSummary.scan.areasDone, true);
    assert.equal(midSummary.scan.topicsDone, 1);
    assert.equal(midSummary.scan.topicsTotal, 2);
    assert.ok(midTopicA && midTopicA.kind === 'topic');
    assert.equal(midItems.some((item) => item.kind === 'topic' && item.topic.id === topicB.id), false);

    // Mid-scan cleanup of an already-discovered topic succeeds using its incrementally remembered preview + live verification.
    const unitA = midTopicA.topic.items.find((item) => item.path === 'tmp/alpha.bin')!;
    const cleanRes = await runClean(url, { topicId: topicA.id, items: [{ resource: unitA.resource, version: unitA.version }] });
    assert.equal(cleanRes.status, 200);
    assert.equal(cleanRes.job?.status, 'done');
    assert.equal(existsSync(fileA), false, 'mid-scan cleanup deleted Topic A file');

    const waitScan = async (check: (items: StorageScanItem[]) => boolean, label: string) => {
      const deadline = realNow() + 10_000;
      while (realNow() < deadline) {
        const items = await (await fetch(`${url}/api/host/storage/scan`)).json() as StorageScanItem[];
        if (check(items)) return items;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error(`Timed out waiting for ${label}`);
    };

    // Release Topic B: scan finishes, marked stale because cleanup landed during the scan.
    gateRelease?.();
    const afterFirst = await waitScan((items) => {
      const s = items.find((item) => item.kind === 'summary');
      return s?.kind === 'summary' && s.scan.status === 'done';
    }, 'first progressive scan finishes');
    const firstDone = afterFirst.find((item) => item.kind === 'summary')!;
    assert.equal(firstDone.kind, 'summary');
    assert.equal(firstDone.scan.stale, true, 'cleanup during scan marks completed snapshot stale');

    // Next POST /api/host/storage/scan (without refresh) automatically rescans because snapshot is stale.
    holdSecond = false;
    await fetch(`${url}/api/host/storage/scan`, json('POST', {}));
    await waitScan((items) => {
      const s = items.find((item) => item.kind === 'summary');
      return s?.kind === 'summary' && s.scan.status === 'done' && !s.scan.stale;
    }, 'fresh scan completes after stale snapshot');
    assert.equal(scanCalls, 2);

    // Calling POST /api/host/storage/scan again within scanStaleMs reuses cached snapshot without rescanning.
    clockSkewMs += 60_000;
    const cachedRes = await fetch(`${url}/api/host/storage/scan`, json('POST', {}));
    assert.equal(cachedRes.status, 200);
    const cachedItems = await cachedRes.json() as StorageScanItem[];
    assert.equal(cachedItems.find((item) => item.kind === 'summary')?.scan.status, 'done');
    assert.equal(scanCalls, 2, 'fresh in-memory snapshot reused with zero rescan');

    // Explicit refresh: true forces a fresh scan even within TTL.
    await fetch(`${url}/api/host/storage/scan`, json('POST', { refresh: true }));
    await until(() => scanCalls === 3, 'explicit refresh triggered rescan');
    await waitScan((items) => items.find((item) => item.kind === 'summary')?.scan.status === 'done', 'refresh scan completes');

    // Advancing past scanStaleMs triggers automatic background rescan on next open without wall-clock sleeps.
    clockSkewMs += scanStaleMs + 1_000;
    const expiredRes = await fetch(`${url}/api/host/storage/scan`, json('POST', {}));
    assert.equal(expiredRes.status, 200);
    const expiredItems = await expiredRes.json() as StorageScanItem[];
    assert.equal(expiredItems.find((item) => item.kind === 'summary')?.scan.status, 'scanning');
    await until(() => scanCalls === 4, 'stale snapshot (>TTL) triggered automatic rescan');
    await waitScan((items) => items.find((item) => item.kind === 'summary')?.scan.status === 'done', 'auto-rescan completes');

    // Whitelist update invalidates the in-memory snapshot.
    const wlRes = await fetch(`${url}/api/host/storage/whitelist`, json('PUT', { entries: ['*.keep'] }));
    assert.equal(wlRes.status, 200);
    assert.deepEqual(await (await fetch(`${url}/api/host/storage/scan`)).json(), []);

    // Cancel mid-scan aborts workers and keeps already-scanned partial results.
    holdSecond = true;
    await fetch(`${url}/api/host/storage/scan`, json('POST', {}));
    await waitScan((items) => {
      const s = items.find((item) => item.kind === 'summary');
      return s?.kind === 'summary' && s.scan.topicsDone === 1;
    }, 'Topic A scanned before cancel');
    const cancelRes = await fetch(`${url}/api/host/storage/scan/cancel`, { method: 'POST' });
    assert.equal(cancelRes.status, 200);
    const cancelledItems = await cancelRes.json() as StorageScanItem[];
    assert.equal(cancelledItems.find((item) => item.kind === 'summary')?.scan.status, 'cancelled');
    assert.ok(cancelledItems.some((item) => item.kind === 'topic' && item.topic.id === topicA.id), 'cancelled snapshot preserves already-scanned topics');
    await until(() => abortedOnCancel, 'cancel aborted scan AbortSignal');

    // Blocking GET /api/host/storage still returns the complete legacy report shape cleanly.
    holdSecond = false;
    const full = await inventory(url);
    assert.equal(full.topics.length, 2);
    assert.ok(full.topics.some((row) => row.id === topicB.id && row.items.some((i) => i.path === 'tmp/beta.bin')));
    assert.equal(unwatched.named('storage.scan').length, 0, 'unsubscribed client still received zero storage.scan pushes');
  } finally {
    Date.now = realNow;
    gateRelease?.();
    await watched.close();
    await unwatched.close();
    await runtime.shutdown(true);
  }
});

test('storage runs as a foundation built-in plugin that hot-reloads and supports replace override/restore without losing whitelist', async () => {
  const t = await testHost();
  const url = t.host.url;
  const detail = async () => await (await fetch(`${url}/api/plugins/storage`)).json() as {
    name: string; core: boolean; foundation?: true; state: string; overrides?: string;
  };
  try {
    const initial = await detail();
    assert.equal(initial.name, 'storage');
    assert.equal(initial.core, false);
    assert.equal(initial.foundation, true);
    assert.equal(initial.state, 'started');
    assert.equal(initial.overrides, undefined);

    // Save custom whitelist, hot-reload the built-in plugin, and confirm routes + whitelist survive.
    assert.equal((await fetch(`${url}/api/host/storage/whitelist`, json('PUT', { entries: ['*.keep'] }))).status, 200);
    const reloadRes = await fetch(`${url}/api/plugins/storage/reload`, { method: 'POST' });
    assert.equal(reloadRes.status, 200);
    assert.equal((await detail()).state, 'started');
    const afterReload = await (await fetch(`${url}/api/host/storage/whitelist`)).json() as { entries: string[] };
    assert.deepEqual(afterReload.entries, ['*.keep']);
    assert.equal((await inventory(url)).checkedAt > 0, true);

    // Override with a local directory package (`replace: true`), verify override marker + behavior, then restore builtin.
    const overrideDir = testDirectory('storage-override-');
    writeFileSync(join(overrideDir, 'plugin.yaml'), [
      'pluginId: storage',
      'foundation: true',
      'name: 存储空间（覆盖测试）',
      'configuration:',
      '  - key: topicWhitelist',
      '    kind: list',
      '    default: []',
      '    hidden: true',
    ].join('\n'));
    writeFileSync(join(overrideDir, 'index.ts'), [
      "import type { ExternalPluginContext, Home, Plugin } from 'hostlet/sdk';",
      'export default function (_home: Home, ext: ExternalPluginContext): Plugin {',
      '  return {',
      '    name: ext.id,',
      '    start(ctx) {',
      "      ctx.effect(ctx.get('entry').op({",
      "        name: 'host.storage_whitelist', about: 'override fixture', http: ['GET', '/api/host/storage/whitelist'],",
      "        run: () => ({ system: [], entries: ext.config.get('topicWhitelist') ?? [], overridden: true }),",
      '      }));',
      '    },',
      '  };',
      '}',
    ].join('\n'));
    const installRes = await fetch(`${url}/api/plugins/install`, json('POST', {
      source: { kind: 'local-directory', path: overrideDir },
      replace: true,
    }));
    assert.equal(installRes.status, 200);
    const overridden = await detail();
    assert.equal(overridden.overrides, 'builtin');
    assert.equal(overridden.foundation, true);
    assert.equal(overridden.state, 'started');
    const overrideWl = await (await fetch(`${url}/api/host/storage/whitelist`)).json() as { entries: string[]; overridden?: boolean };
    assert.equal(overrideWl.overridden, true);
    assert.deepEqual(overrideWl.entries, ['*.keep']);

    const restoreRes = await fetch(`${url}/api/plugins/storage`, { method: 'DELETE' });
    assert.equal(restoreRes.status, 200);
    const restored = await detail();
    assert.equal(restored.overrides, undefined);
    assert.equal(restored.foundation, true);
    assert.equal(restored.state, 'started');
    const restoredWl = await (await fetch(`${url}/api/host/storage/whitelist`)).json() as {
      system: { name: string }[]; entries: string[]; overridden?: boolean;
    };
    assert.equal(restoredWl.overridden, undefined);
    assert.deepEqual(restoredWl.entries, ['*.keep']);
    assert.ok(restoredWl.system.some((item) => item.name === 'topic.json'));
    assert.equal((await inventory(url)).checkedAt > 0, true);
  } finally {
    await t.close();
  }
});
