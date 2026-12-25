import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { migrateRestartToOps } from '../scripts/migrate-restart-to-ops.ts';
import { Runtime, type Events } from '../src/runtime/runtime.ts';
import { testDirectory, testHost } from './helpers.ts';

declare module '../src/runtime/runtime.ts' {
  interface Services { probeValue: number }
  interface Events { probeEvent: number }
}

test('start and ready are independent, time out individually, and settle once through plugin management', async (t) => {
  const home = testDirectory('independent-start-');
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ 'plugins.startTimeoutMs': 500 }));
  const stopped: string[] = [], starts: string[] = [], hooks: string[] = [];
  const snapshots: Events['plugins.settled'][] = [];
  const hung = () => new Promise<void>(() => {});
  const h = await testHost(home, [
    { name: 'stalled', start(ctx) {
      starts.push('stalled');
      ctx.provide('probeValue', 1);
      ctx.effect(() => { stopped.push('start'); });
      return hung();
    } },
    { name: 'bad-ready', start(ctx) {
      ctx.onReady(() => {
        hooks.push('stalled');
        ctx.effect(() => { stopped.push('ready'); });
        return hung();
      });
    } },
    { name: 'bad-start', start(ctx) {
      ctx.on('probeEvent', () => stopped.push('leak'));
      throw new Error('broken fixture');
    } },
    { name: 'healthy', start(ctx) {
      starts.push(ctx.runtime.list().find((p) => p.name === 'stalled')!.state);
      ctx.when('probeValue', () => { stopped.push('partial'); });
      ctx.on('plugins.settled', (snapshot) => snapshots.push(snapshot));
      ctx.onReady(() => { hooks.push(stopped.join(',')); });
    } },
  ]);
  t.after(() => h.close());
  const { runtime } = h.host;
  assert.deepEqual(starts, ['stalled', 'starting']);
  assert.deepEqual(hooks, ['stalled', 'start']);
  runtime.emit('probeEvent', 3);
  assert.deepEqual(stopped, ['start', 'ready']);
  assert.equal(runtime.has('probeValue'), false);
  assert.equal(runtime.list().find((p) => p.name === 'healthy')?.state, 'started');
  assert.equal(runtime.list().find((p) => p.name === 'ops')?.title, '运维');
  assert.equal(runtime.list().some((p) => p.name === 'restart'), false);
  await runtime.finishStart();
  assert.deepEqual(snapshots, [{ failed: [
    { name: 'stalled', error: 'start timed out after 500 ms' },
    { name: 'bad-ready', error: 'host.ready timed out after 500 ms' },
    { name: 'bad-start', error: 'broken fixture' },
  ] }]);
  const notices = runtime.get('notices').list().filter((n) => n.key?.startsWith('plugin.failed:'));
  assert.equal(notices.length, 3);
  for (const { name, error } of snapshots[0]!.failed) {
    const notice = notices.find((n) => n.key === 'plugin.failed:' + name)!;
    assert.equal(notice.from.id, 'ops');
    assert.equal(notice.open, 'plugins/' + name);
    assert.deepEqual(notice.group, {
      key: 'plugin.failed',
      title: '插件启动失败',
      titleI18n: { key: 'host.notice.groups.pluginFailed' },
    });
    assert.deepEqual(notice.i18n, { key: 'host.notice.plugins.startFailed', args: { name, error } });
    assert.ok(notice.text.includes(error));
  }
});

test('an expired start cannot revive registrations or overwrite a new activation', async () => {
  const runtime = new Runtime();
  runtime.startTimeoutMs = 30;
  runtime.onError = () => {};
  const late = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  let generation = 0, leaked = false, disposed = false;
  await runtime.load({ name: 'delayed', async start(ctx) {
    if (++generation === 2) { ctx.provide('probeValue', 2); return; }
    await late.promise;
    ctx.effect(() => { disposed = true; });
    ctx.on('probeEvent', () => { leaked = true; });
    assert.throws(() => ctx.provide('probeValue', 1), /no longer active/);
    assert.throws(() => ctx.implement('model-family', () => []), /no longer active/);
    finished.resolve();
  } });
  assert.equal(runtime.list()[0]?.state, 'failed');
  await runtime.enable('delayed');
  late.resolve();
  await finished.promise;
  runtime.emit('probeEvent', 3);
  assert.equal(disposed, true);
  assert.equal(leaked, false);
  assert.equal(runtime.get('probeValue'), 2);
  await runtime.shutdown();
});

test('when follows disable, enable, reload and consumer removal without restarting the consumer', async () => {
  const runtime = new Runtime();
  let starts = 0, provides = 0;
  const seen: number[] = [];
  await runtime.load({ name: 'supplier', start(ctx) { ctx.provide('probeValue', ++provides); } });
  await runtime.load({ name: 'consumer', start(ctx) {
    starts++;
    assert.throws(() => ctx.get('probeValue'), /ctx.when/);
    ctx.when('probeValue', (value) => {
      ctx.on('probeEvent', (n) => seen.push(value * n));
      return () => { seen.push(-value); };
    });
  } });
  runtime.emit('probeEvent', 10);
  await runtime.disable('supplier');
  assert.equal(runtime.list().find((p) => p.name === 'consumer')!.state, 'started');
  runtime.emit('probeEvent', 10);
  await runtime.enable('supplier');
  runtime.emit('probeEvent', 10);
  await runtime.reload('supplier');
  runtime.emit('probeEvent', 10);
  await runtime.unload('consumer');
  await runtime.reload('supplier');
  runtime.emit('probeEvent', 10);
  assert.equal(starts, 1);
  assert.deepEqual(seen, [10, -1, 20, -2, 30, -3]);
  await runtime.shutdown();
});

test('an asynchronous service binding cannot leak into a replacement provider', async () => {
  const runtime = new Runtime();
  const resume = Promise.withResolvers<void>();
  const completed = Promise.withResolvers<void>();
  const seen: number[] = [];
  let version = 0;
  await runtime.load({ name: 'user', start(ctx) {
    ctx.when('probeValue', async (value) => {
      if (value === 1) await resume.promise;
      ctx.on('probeEvent', () => seen.push(value));
      if (value === 1) completed.resolve();
      return () => { seen.push(-value); };
    });
  } });
  await runtime.load({ name: 'source', start(ctx) { ctx.provide('probeValue', ++version); } });
  await runtime.reload('source');
  resume.resolve();
  await completed.promise;
  await Promise.resolve();
  runtime.emit('probeEvent', 0);
  await runtime.shutdown();
  assert.deepEqual(seen, [-1, 2, -2]);
});

test('falling back to a working implementation preserves the failed boot record and its notice', async (t) => {
  const home = testDirectory('boot-fallback-');
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ 'plugins.disabled': ['fts-tree'] }));
  const path = join(home, 'plugins', 'test-a');
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'plugin.yaml'), 'pluginId: test-a\nimplements: [memory]\n');
  writeFileSync(join(path, 'index.mjs'), 'export default {name: "test-a", start() {throw new Error("primary failed")}};');
  writeFileSync(join(home, 'plugins.json'), JSON.stringify({
    installed: [{ id: 'test-a', version: null, source: { kind: 'local-directory', path }, installedAt: 0, updatedAt: 0 }],
  }));
  const h = await testHost(home);
  t.after(() => h.close());
  const { runtime } = h.host;
  assert.equal(runtime.implementation('memory')?.plugin, 'fts-tree');
  assert.equal(runtime.list().find((p) => p.name === 'test-a')?.state, 'failed');
  const notices = runtime.get('notices').list().filter((n) => n.key === 'plugin.failed:test-a');
  assert.equal(notices.length, 1);
  assert.match(notices[0]!.text, /primary failed/);
});

test('ready failure promotes an actual standby before settling, without retrying failed providers', async (t) => {
  const home = testDirectory('ready-fallback-');
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ 'plugins.startTimeoutMs': 500 }));
  const noopFts = join(home, 'plugins', 'fts-tree');
  mkdirSync(noopFts, { recursive: true });
  writeFileSync(join(noopFts, 'plugin.yaml'), 'pluginId: fts-tree\n');
  writeFileSync(join(noopFts, 'index.mjs'), "export default { name: 'fts-tree', start() {} };");
  const steps = {
    'test-a': "throw new Error('ready failed')",
    'test-b': 'return new Promise(() => {})',
    'test-c': "ctx.provide('probeValue', 3)",
  };
  const installed = [
    { id: 'fts-tree', version: null, source: { kind: 'local-directory', path: noopFts }, installedAt: 0, updatedAt: 0 },
    ...Object.entries(steps).map(([id, ready]) => {
      const path = join(home, 'plugins', id);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, 'plugin.yaml'), 'pluginId: ' + id + '\nimplements: [memory]\n');
      writeFileSync(join(path, 'index.mjs'), `export default { name: '${id}', start(ctx) {
        ctx.implement('memory', {});
        ctx.onReady(() => { ${ready}; });
      }};`);
      return { id, version: null, source: { kind: 'local-directory', path }, installedAt: 0, updatedAt: 0 };
    }),
  ];
  writeFileSync(join(home, 'plugins.json'), JSON.stringify({ installed }));
  const settled: string[][] = [];
  let readyCount = 0;
  const h = await testHost(home, [{ name: 'observer', start(ctx) {
    ctx.onReady(() => { readyCount++; });
    ctx.on('plugins.settled', ({ failed }) => {
      settled.push([ctx.when('probeValue')?.toString() ?? 'absent', ...failed.map((p) => p.name)]);
    });
  } }]);
  t.after(() => h.close());
  const { runtime } = h.host;
  assert.equal(runtime.implementation('memory')?.plugin, 'test-c');
  assert.deepEqual(settled, [['3', 'test-a', 'test-b']]);
  assert.equal(readyCount, 1);
  assert.equal(runtime.list().find((p) => p.name === 'test-a')?.error, 'ready failed');
  assert.equal(runtime.list().find((p) => p.name === 'test-b')?.error, 'host.ready timed out after 500 ms');
  assert.deepEqual(h.config.get<string[]>('settings', 'plugins.disabled').toSorted(), ['test-a', 'test-b']);
  assert.equal(runtime.get('notices').list().filter((n) => n.key?.startsWith('plugin.failed:test-')).length, 2);
});

test('ready failure of a dual provider restores both groups before settling in either install order', async (t) => {
  for (const ids of [['test-a', 'test-b'], ['test-b', 'test-a']]) {
    const home = testDirectory('dual-ready-');
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ 'plugins.disabled': ['cards', 'fts-tree'] }));
    const installed = ids.map((id) => {
      const path = join(home, 'plugins', id);
      mkdirSync(path, { recursive: true });
      const dual = id === 'test-a';
      const groups = dual ? 'memory, permission-prompt' : 'memory';
      writeFileSync(join(path, 'plugin.yaml'), `pluginId: ${id}\nimplements: [${groups}]\n`);
      const prompt = dual ? `
        ctx.implement('permission-prompt', () => true);
        ctx.onReady(() => { throw new Error('ready of A'); });` : '';
      writeFileSync(join(path, 'index.mjs'), `export default { name: '${id}', start(ctx) {
        ctx.implement('memory', {});
        ${prompt}
      }};`);
      return { id, version: null, source: { kind: 'local-directory', path }, installedAt: 0, updatedAt: 0 };
    });
    writeFileSync(join(home, 'plugins.json'), JSON.stringify({ installed }));
    const snapshots: (Events['plugins.settled'] & { memory?: string; prompt?: string })[] = [];
    const h = await testHost(home, [{ name: 'observer', start(ctx) {
      ctx.on('plugins.settled', ({ failed }) => snapshots.push({
        memory: ctx.runtime.implementation('memory')?.plugin,
        prompt: ctx.runtime.implementation('permission-prompt')?.plugin,
        failed,
      }));
    } }]);
    t.after(() => h.close());
    assert.deepEqual(snapshots, [{
      memory: 'fts-tree', prompt: 'cards', failed: [{ name: 'test-a', error: 'ready of A' }],
    }]);
    assert.deepEqual(h.config.get<string[]>('settings', 'plugins.disabled').toSorted(), ['test-a', 'test-b']);
    const notices = h.host.runtime.get('notices').list().filter((n) => n.key?.startsWith('plugin.failed:'));
    assert.deepEqual(notices.map((n) => n.key), ['plugin.failed:test-a']);
  }
});

test('restart migration preflights all files, preserves ops settings and consumes each source once', () => {
  const home = testDirectory('ops-migration-');
  const from = join(home, 'plugins', 'restart'), to = join(home, 'plugins', 'ops');
  for (const path of [from, to]) mkdirSync(path, { recursive: true });
  const receipt = JSON.stringify({ stoppedAt: 1, askers: [{ note: 'resume' }], stopped: [] });
  writeFileSync(join(from, 'pending.json'), receipt);
  writeFileSync(join(from, 'settings.json'), '{"waitMinutes":4,"autoRestartMinutes":0}');
  writeFileSync(join(to, 'settings.json'), '{"metrics":true,"trace":false}');
  assert.deepEqual(migrateRestartToOps(home).files, ['settings.json', 'pending.json']);
  assert.equal(existsSync(join(to, 'pending.json')), false);
  writeFileSync(join(to, 'pending.json'), '{}');
  assert.throws(() => migrateRestartToOps(home, true), /Conflicting pending/);
  assert.equal(readFileSync(join(to, 'settings.json'), 'utf8'), '{"metrics":true,"trace":false}');
  assert.equal(readFileSync(join(from, 'pending.json'), 'utf8'), receipt);
  rmSync(join(to, 'pending.json'));
  const { backup } = migrateRestartToOps(home, true);
  assert.equal(readFileSync(join(backup!, 'restart-pending.json'), 'utf8'), receipt);
  assert.equal(readFileSync(join(backup!, 'ops-settings.json'), 'utf8'), '{"metrics":true,"trace":false}');
  assert.equal(readFileSync(join(to, 'pending.json'), 'utf8'), receipt);
  assert.deepEqual(JSON.parse(readFileSync(join(to, 'settings.json'), 'utf8')), {
    metrics: true, trace: false, waitMinutes: 4, autoRestartMinutes: 0,
  });
  assert.deepEqual(migrateRestartToOps(home, true), { files: [] });
});
