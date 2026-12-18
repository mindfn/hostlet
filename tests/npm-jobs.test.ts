import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HttpError } from '../src/core/entry.ts';
import { pluginJobs, type PluginJob } from '../src/core/plugins/npm-jobs.ts';

test('npm jobs keep the last 20 ended by when they ended, running ones besides', async () => {
  const jobs = pluginJobs(() => {});
  const slow = Promise.withResolvers<{ name: string }>();
  const first = jobs.start({ package: 'slow', replace: false }, () => slow.promise);
  for (let i = 0; i < 21; i++) {
    const job = jobs.start({ package: `fast-${i}`, replace: false }, async () => ({ name: `fast-${i}` }));
    await jobs.wait(job.id);
  }
  assert.equal(jobs.list().filter((job) => job.status === 'done').length, 20);
  assert.ok(jobs.list().some((job) => job.id === first.id), 'a running job is kept however many ended');
  slow.resolve({ name: 'slow' });
  await jobs.wait(first.id);
  const tail = jobs.start({ package: 'tail', replace: false }, async () => ({ name: 'tail' }));
  await jobs.wait(tail.id);
  assert.equal(jobs.list().length, 20);
  assert.ok(jobs.list().some((job) => job.id === first.id), 'the job that ended last but one is kept though it started first');

  const together = Promise.withResolvers<{ name: string }>();
  const all = Array.from({ length: 22 }, (_, i) => jobs.start({ package: `batch-${i}`, replace: false }, () => together.promise));
  together.resolve({ name: 'batch' });
  await Promise.all(all.map((job) => jobs.wait(job.id)));
  assert.equal(jobs.list().length, 20);
});

test('a second job for a package that is running is refused as busy, and steps after the end are dropped', async () => {
  const heard: PluginJob[] = [];
  const jobs = pluginJobs((job) => heard.push(job));
  const gate = Promise.withResolvers<{ name: string }>();
  let step: ((change: { phase: 'download' }) => void) | undefined;
  const job = jobs.start({ package: 'a', replace: false }, (progress) => { step = progress; return gate.promise; });
  assert.throws(() => jobs.start({ package: 'a', replace: true }, async () => ({ name: 'a' })),
    (error: unknown) => error instanceof HttpError && error.status === 409 && error.data?.running === job.id);
  gate.resolve({ name: 'a' });
  await jobs.wait(job.id);
  step!({ phase: 'download' });
  assert.deepEqual(heard.map((one) => `${one.status}:${one.phase}`), ['running:resolve', 'done:resolve']);
});

test('a local-directory update queued behind an uninstall does not bring the plugin back', async (t) => {
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { testDirectory, testHost } = await import('./helpers.ts');
  const id = 'local-change-queue';
  const pause = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const hold = globalThis as { localQueuePause?: typeof pause; localQueueRelease?: typeof release };
  hold.localQueuePause = pause;
  hold.localQueueRelease = release;
  const lab = await testHost();
  t.after(async () => { release.resolve(); await lab.close(); delete hold.localQueuePause; delete hold.localQueueRelease; });
  const local = testDirectory('plugin-local-queue-');
  writeFileSync(join(local, 'plugin.yaml'), `pluginId: ${id}\nversion: 1.2.3\n`);
  writeFileSync(join(local, 'index.mjs'), `export default () => ({ name: '${id}', start() {},
    async stop() { globalThis.localQueuePause.resolve(); await globalThis.localQueueRelease.promise; } });`);
  const api = (path: string, init?: RequestInit) => fetch(lab.host.url + '/api/plugins' + path, init);
  const post = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await api('/install', post({ source: { kind: 'local-directory', path: local } }))).status, 200);
  const removing = api('/' + id, { method: 'DELETE' });
  await pause.promise;
  const refreshing = api('/' + id + '/update', post({}));
  await new Promise((resolve) => setTimeout(resolve, 150));
  release.resolve();
  assert.equal((await removing).status, 200);
  assert.equal((await refreshing).ok, false);
  assert.equal((await api('/' + id)).status, 404);
});
