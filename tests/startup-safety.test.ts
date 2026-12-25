import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openHome } from '../src/core/home.ts';
import { startHost } from '../src/main.ts';
import { createFtsTreeEngine, type TreeFallback } from '../src/plugins/fts-tree/engine.ts';
import { sampleStore } from '../src/plugins/ops/samples.ts';
import { testDirectory, testHost } from './helpers.ts';

const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const launcher = fileURLToPath(new URL('../bin/hostlet.js', import.meta.url));

function directMain(args: string[], home: string) {
  return spawnSync(process.execPath, ['--conditions=source', main, ...args], {
    encoding: 'utf8',
    timeout: 15_000,
    env: { ...process.env, HOME: home, USERPROFILE: home, HOSTLET_LOG: 'silent' },
  });
}

test('direct host entry and startHost reject unknown or malformed CLI arguments before touching a data directory', async () => {
  const fakeHome = testDirectory('startup-cli-home-');
  const unknownData = testDirectory('startup-cli-data-');

  const unknown = directMain(['--data', unknownData], fakeHome);
  assert.equal(unknown.status, 1, unknown.stderr);
  assert.match(unknown.stderr, /unknown argument: --data/);
  assert.match(unknown.stderr, /Usage: hostlet \[--home <dir>\] \[--check\]/);
  assert.equal(existsSync(join(fakeHome, '.hostlet')), false, 'must not fall back to ~/.hostlet');
  assert.deepEqual(readdirSync(unknownData), [], 'must not open the mistyped directory');

  const missingHome = directMain(['--home'], fakeHome);
  assert.equal(missingHome.status, 1, missingHome.stderr);
  assert.match(missingHome.stderr, /--home requires a directory/);
  assert.equal(existsSync(join(fakeHome, '.hostlet')), false);

  const flaggedHome = directMain(['--home', '--check'], fakeHome);
  assert.equal(flaggedHome.status, 1, flaggedHome.stderr);
  assert.match(flaggedHome.stderr, /--home requires a directory/);

  assert.throws(() => openHome(['--home', '   ']), /--home requires a directory/);
  assert.throws(() => openHome(['--home', 'first', '--home', 'second']), /duplicate argument: --home/);
  assert.throws(() => openHome(['--check', '--check']), /duplicate argument: --check/);
  assert.throws(() => openHome(['positional']), /unknown argument: positional/);

  const envHome = join(testDirectory('startup-cli-env-home-'), 'data');
  const previous = process.env.HOSTLET_HOME;
  process.env.HOSTLET_HOME = envHome;
  try {
    await assert.rejects(startHost(['--data', unknownData]), /unknown argument: --data/);
    assert.equal(existsSync(envHome), false, 'startHost must reject before resolving HOSTLET_HOME');
  } finally {
    if (previous === undefined) delete process.env.HOSTLET_HOME;
    else process.env.HOSTLET_HOME = previous;
  }
});

const lockScript = `
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[1]);
db.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;');
process.stdout.write('locked\\n');
setTimeout(() => { db.exec('COMMIT'); db.close(); }, Number(process.argv[2]));
`;

async function whileLocked<T>(file: string, holdMs: number, run: () => T): Promise<{ value: T; elapsedMs: number }> {
  const child = spawn(process.execPath, ['--input-type=module', '-e', lockScript, file, String(holdMs)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    let stdout = '';
    const timer = setTimeout(() => reject(new Error(`lock helper timed out: ${stderr}`)), 10_000);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      if (!stdout.includes('locked\n')) return;
      clearTimeout(timer);
      child.stdout.removeAllListeners('data');
      resolve();
    });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code) => {
      if (stdout.includes('locked\n')) return;
      clearTimeout(timer);
      reject(new Error(`lock helper exited (${code}): ${stderr}`));
    });
  });
  const start = performance.now();
  try {
    return { value: run(), elapsedMs: performance.now() - start };
  } finally {
    await closed;
  }
}

test('core store waits for a short SQLite write lock instead of failing with SQLITE_BUSY', async () => {
  const h = await testHost();
  try {
    const store = h.host.runtime.get('store');
    const pragma = store.db.prepare('PRAGMA busy_timeout').get() as { timeout: number };
    assert.equal(pragma.timeout, 5000);
    const { elapsedMs } = await whileLocked(h.host.home.path('hostlet.db'), 500, () => {
      store.db.exec('CREATE TABLE busy_timeout_probe (id INTEGER)');
      store.db.exec('INSERT INTO busy_timeout_probe (id) VALUES (1)');
    });
    assert.ok(elapsedMs >= 200, `expected the writer to wait for the lock (${elapsedMs}ms)`);
    const row = store.db.prepare('SELECT count(*) AS n FROM busy_timeout_probe').get() as { n: number };
    assert.equal(row.n, 1);
  } finally {
    await h.close();
  }
});

test('built-in fts-tree index waits for a short SQLite write lock instead of failing with SQLITE_BUSY', async () => {
  const dir = testDirectory('sqlite-fts-lock-');
  const ctx = {
    get: () => ({ isArchived: () => false }),
    runtime: { span: (_name: string, _attrs: unknown, fn: () => void) => fn() },
  } as unknown as Parameters<typeof createFtsTreeEngine>[0];
  const fallback: TreeFallback = {
    direct: () => undefined,
    searchExact: async () => ({ by: 'exact', total: 0, hits: [] }),
  };
  const { engine } = createFtsTreeEngine(ctx, fallback);
  await engine.open({ dir, changed() {} });
  try {
    const doc = {
      origin: { url: '#chat-topic-1', topicId: 'topic-1', messageId: 'msg-1' },
      id: 'message:msg-1', kind: 'message' as const, topicId: 'topic-1', topicPath: ['SQLite lock'],
      tags: [], title: 'Lock wait', who: 'Tester', text: 'Writer should wait for a short busy timeout.',
      state: 'active' as const, fingerprint: 'fp-1', createdAt: Date.now(), updatedAt: Date.now(),
    };
    const { elapsedMs } = await whileLocked(join(dir, 'index.db'), 500, () => {
      void engine.upsert([doc]);
    });
    assert.ok(elapsedMs >= 200, `expected the index writer to wait for the lock (${elapsedMs}ms)`);
    assert.equal((await engine.fingerprints()).get(doc.id), 'fp-1');
  } finally {
    engine.close?.();
  }
});

test('built-in ops observations store waits for a short SQLite write lock instead of failing with SQLITE_BUSY', async () => {
  const dir = testDirectory('sqlite-ops-lock-');
  const store = sampleStore(dir);
  try {
    store.add({ kind: 'http', key: 'GET /busy', workload: 'local', at: Date.now(), ms: 12, status: 200 });
    const { elapsedMs } = await whileLocked(join(dir, 'observations.sqlite'), 500, () => {
      store.flush();
    });
    assert.ok(elapsedMs >= 200, `expected the observations writer to wait for the lock (${elapsedMs}ms)`);
    assert.equal(store.summary('http', '100').count, 1);
  } finally {
    store.close();
  }
});

test('one Ctrl+C lets the host finish stopping however often it is passed on; a later one ends it at once', { skip: process.platform === 'win32' }, async () => {
  const press = async (again: boolean) => {
    const home = testDirectory('startup-ctrl-c-');
    const dir = join(home, 'plugins', 'slow-stop');
    const stopped = join(home, 'stopped');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'plugin.yaml'), 'pluginId: slow-stop\nversion: 1.0.0\nname: Slow stop\ndescription: Takes a while to stop.\n');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'slow-stop', version: '1.0.0', type: 'module', main: 'index.js' }));
    writeFileSync(join(dir, 'index.js'), `import { writeFileSync } from 'node:fs';
      export default { name: 'slow-stop', start(ctx) {
        ctx.effect(() => new Promise((done) => setTimeout(done, 3000)).then(() => writeFileSync(${JSON.stringify(stopped)}, '')));
      } };`);
    writeFileSync(join(home, 'plugins.json'), JSON.stringify({ installed: [
      { id: 'slow-stop', version: '1.0.0', source: { kind: 'local-directory', path: dir }, installedAt: 1, updatedAt: 1 }] }));
    // Its own process group stands for the terminal's foreground: Ctrl+C signals all of it.
    const child = spawn(process.execPath, [launcher, '--home', home], {
      detached: true, stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, HOSTLET_HOST: '127.0.0.1', HOSTLET_PORT: '0', HOSTLET_LISTEN: '', HOSTLET_TOPICS_DIR: '', HOSTLET_LOG: '' },
    });
    const ended = once(child, 'exit');
    try {
      let output = '';
      for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) if (/is running at/.test(output += chunk)) break;
      child.stdout.resume();
      process.kill(-child.pid!, 'SIGINT');
      await sleep(100);
      child.kill('SIGINT'); // npm start and npx pass on the one they got
      if (again) { await sleep(1200); process.kill(-child.pid!, 'SIGINT'); }
      const [code] = await ended;
      return { code, finished: existsSync(stopped) };
    } finally {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch {}
    }
  };
  const [single, twice] = await Promise.all([press(false), press(true)]);
  assert.deepEqual(single, { code: 0, finished: true });
  assert.deepEqual(twice, { code: 1, finished: false });
});
