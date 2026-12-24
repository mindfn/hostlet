import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve, win32 } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { openHome, prepareHome, readEnv, updateEnvFile, validateMigrationTarget } from '../src/core/home.ts';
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
    await t1.host.runtime.get('entry').invoke('notes.add', { topicId, text: 'Note survives migration' }, {});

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

    await assert.rejects(startHost(['--home', homeDir, '--check']), /already running/);
    assert.ok(existsSync(join(homeDir, 'pending-migration.json')));
  } finally {
    await t1.host.stop();
  }

  // An offline check takes the same lock but must NOT execute the pending migration.
  const checked = await prepareHome(['--home', homeDir, '--check']);
  try {
    assert.equal(checked.home.topicsDir, resolve(homeDir, 'topics'));
    assert.ok(existsSync(join(homeDir, 'pending-migration.json')));
  } finally {
    checked.release();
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

test('cross-device copy path succeeds and timeout aborts cleanly without blocking startup', async () => {
  // 1) Cross-device copy path succeeds cleanly.
  const okHome = testDirectory('hostlet-copy-ok-home-');
  const okDst = testDirectory('hostlet-copy-ok-dst-');
  const initialOk = openHome(['--home', okHome]);
  mkdirSync(join(initialOk.topicsDir, 'top_demo', 'artifacts'), { recursive: true });
  writeFileSync(join(initialOk.topicsDir, 'top_demo', 'artifacts', 'doc.md'), 'hello copy', 'utf8');
  initialOk.setLocation('topics', okDst);

  const migrated = await prepareHome(['--home', okHome], { forceCopy: true, timeoutMs: 10_000 });
  try {
    assert.equal(migrated.home.topicsDir, resolve(okDst));
    assert.equal(readFileSync(join(okDst, 'top_demo', 'artifacts', 'doc.md'), 'utf8'), 'hello copy');
    assert.equal(migrated.home.migrations[0]?.ok, true);
  } finally {
    migrated.release();
  }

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

test('non-empty migrations move hostlet entries, preserve foreign entries, and relocate nested topics', async () => {
  if (process.platform === 'darwin' || process.platform === 'win32') {
    const caseSource = testDirectory('hostlet-case-src-');
    const caseTarget = testDirectory('hostlet-case-dst-');
    openHome(['--home', caseSource]);
    writeFileSync(join(caseSource, 'settings.json'), '{}', 'utf8');
    writeFileSync(join(caseTarget, 'Settings.json'), 'user file', 'utf8');
    const caseCheck = validateMigrationTarget(caseSource, caseTarget, 'home');
    assert.deepEqual(caseCheck, { ok: false, code: 'pathConflict', conflicts: ['Settings.json'] });
  }
  const envConflictSource = testDirectory('hostlet-env-conflict-src-');
  const envConflictTarget = testDirectory('hostlet-env-conflict-dst-');
  openHome(['--home', envConflictSource]);
  writeFileSync(join(envConflictTarget, '.env'), 'USER_SECRET=keep\n', 'utf8');
  assert.deepEqual(validateMigrationTarget(envConflictSource, envConflictTarget, 'home'), {
    ok: false, code: 'pathConflict', conflicts: ['.env'],
  });
  const reservedFilesSource = testDirectory('hostlet-reserved-files-src-');
  const reservedFilesTarget = testDirectory('hostlet-reserved-files-dst-');
  openHome(['--home', reservedFilesSource]);
  writeFileSync(join(reservedFilesTarget, 'settings.json'), '{}', 'utf8');
  mkdirSync(join(reservedFilesTarget, 'prompts'), { recursive: true });
  const reservedFilesCheck = validateMigrationTarget(reservedFilesSource, reservedFilesTarget, 'home');
  assert.deepEqual(reservedFilesCheck, {
    ok: false, code: 'pathConflict', conflicts: ['settings.json', 'prompts'],
  });
  const blockedSource = testDirectory('hostlet-blocked-src-');
  const blockedTopics = testDirectory('hostlet-blocked-topics-');
  const blockedHome = testDirectory('hostlet-blocked-home-');
  const blocked = openHome(['--home', blockedSource]);
  writeFileSync(blocked.topicsPath('same-topic'), 'source', 'utf8');
  blocked.setLocation('topics', blockedTopics);
  writeFileSync(join(blockedTopics, 'same-topic'), 'destination', 'utf8');
  blocked.setLocation('home', blockedHome);
  const blockedBoot = await prepareHome(['--home', blockedSource]);
  try {
    assert.equal(blockedBoot.home.root, resolve(blockedHome));
    assert.equal(blockedBoot.home.migrations[0]?.error, 'pathConflict');
    assert.equal(blockedBoot.home.migrations[1]?.ok, true);
    assert.equal(readFileSync(join(blockedHome, 'topics', 'same-topic'), 'utf8'), 'source');
    assert.equal(readFileSync(join(blockedTopics, 'same-topic'), 'utf8'), 'destination');
  } finally {
    blockedBoot.release();
  }
  const source = testDirectory('hostlet-nonempty-home-src-');
  const target = testDirectory('hostlet-nonempty-home-dst-');
  writeFileSync(join(target, '.DS_Store'), 'keep', 'utf8');
  writeFileSync(join(target, 'thumbs.db'), 'keep thumbnail index', 'utf8');
  writeFileSync(join(target, 'desktop.ini'), 'keep desktop metadata', 'utf8');
  writeFileSync(join(target, 'foreign.txt'), 'leave here', 'utf8');
  const home = openHome(['--home', source]);
  writeFileSync(home.path('.DS_Store'), 'source system file', 'utf8');
  writeFileSync(home.path('Thumbs.db'), 'source thumbnail index', 'utf8');
  writeFileSync(home.path('Desktop.ini'), 'source desktop metadata', 'utf8');
  writeFileSync(home.path('owned.txt'), 'hostlet', 'utf8');
  writeFileSync(home.path('.hostlet-migration.json'), '{"version":1,"foreign":[]}\n', 'utf8');
  home.setLocation('home', target);
  const moved = await prepareHome(['--home', source]);
  try {
    assert.equal(moved.home.root, resolve(target));
    assert.equal(readFileSync(join(target, '.DS_Store'), 'utf8'), 'keep');
    assert.equal(readFileSync(join(target, 'thumbs.db'), 'utf8'), 'keep thumbnail index');
    assert.equal(readFileSync(join(target, 'desktop.ini'), 'utf8'), 'keep desktop metadata');
    assert.equal(readFileSync(join(target, 'foreign.txt'), 'utf8'), 'leave here');
    assert.equal(readFileSync(join(source, '.DS_Store'), 'utf8'), 'source system file');
    assert.equal(readFileSync(join(source, 'Thumbs.db'), 'utf8'), 'source thumbnail index');
    assert.equal(readFileSync(join(source, 'Desktop.ini'), 'utf8'), 'source desktop metadata');
    assert.ok(!existsSync(join(source, '.hostlet-migration.json')));
    assert.equal(readFileSync(join(target, 'owned.txt'), 'utf8'), 'hostlet');
    assert.match(readFileSync(join(target, '.hostlet-migration.json'), 'utf8'), /foreign\.txt/);
    assert.doesNotMatch(readFileSync(join(target, '.hostlet-migration.json'), 'utf8'), /"owned"/);
  } finally {
    moved.release();
  }

  // The foreign snapshot is carried forward. New Hostlet data remains movable.
  const second = testDirectory('hostlet-nonempty-home-next-');
  const current = openHome(['--home', target]);
  mkdirSync(join(target, 'topics', 'new-topic'), { recursive: true });
  writeFileSync(join(target, 'topics', 'new-topic', 'topic.json'), '{}', 'utf8');
  writeFileSync(join(target, 'hostlet.db-wal'), 'recent write', 'utf8');
  writeFileSync(join(target, 'user-added.txt'), 'keep external', 'utf8');
  current.setLocation('home', second);
  const movedAgain = await prepareHome(['--home', target], { forceCopy: true });
  try {
    assert.equal(readFileSync(join(second, 'owned.txt'), 'utf8'), 'hostlet');
    assert.equal(readFileSync(join(second, 'topics', 'new-topic', 'topic.json'), 'utf8'), '{}');
    assert.equal(readFileSync(join(second, 'hostlet.db-wal'), 'utf8'), 'recent write');
    assert.equal(readFileSync(join(second, 'user-added.txt'), 'utf8'), 'keep external');
    assert.ok(!existsSync(join(second, 'foreign.txt')));
    assert.ok(!existsSync(join(second, '.DS_Store')));
  } finally {
    movedAgain.release();
  }

  const reservedSource = testDirectory('hostlet-reserved-src-');
  const reservedTarget = testDirectory('hostlet-reserved-dst-');
  openHome(['--home', reservedSource]);
  writeFileSync(join(reservedTarget, 'Data'), 'external data directory marker', 'utf8');
  writeFileSync(join(reservedTarget, 'cards'), 'external cards marker', 'utf8');
  // Where names fold, `Data` is the host's `data`; on Linux it is another entry and only the exact name conflicts.
  assert.deepEqual(validateMigrationTarget(reservedSource, reservedTarget, 'home'), {
    ok: false, code: 'pathConflict', conflicts: process.platform === 'linux' ? ['cards'] : ['Data', 'cards'],
  });

  // Moving topics first and then the home keeps the external topics path.
  const splitSource = testDirectory('hostlet-split-src-');
  const splitTopics = testDirectory('hostlet-split-topics-');
  const splitHome = testDirectory('hostlet-split-home-');
  const split = openHome(['--home', splitSource]);
  writeFileSync(split.topicsPath('marker'), 'split', 'utf8');
  split.setLocation('topics', splitTopics);
  const topicsMoved = await prepareHome(['--home', splitSource]);
  topicsMoved.release();
  const splitAfterTopics = openHome(['--home', splitSource]);
  splitAfterTopics.setLocation('home', splitHome);
  const splitMoved = await prepareHome(['--home', splitSource]);
  try {
    assert.equal(splitMoved.home.topicsDir, resolve(splitTopics));
    assert.equal(readFileSync(join(splitTopics, 'marker'), 'utf8'), 'split');
  } finally {
    splitMoved.release();
  }

  // First move topics into the future home, then move the home itself. The topic root stays attached to the host.
  const nestedSource = testDirectory('hostlet-nested-seq-src-');
  const nestedHome = testDirectory('hostlet-nested-seq-home-');
  const nested = openHome(['--home', nestedSource]);
  writeFileSync(nested.topicsPath('marker'), 'nested', 'utf8');
  nested.setLocation('topics', join(nestedHome, 'topics'));
  const nestedTopics = await prepareHome(['--home', nestedSource]);
  nestedTopics.release();
  const nestedAfterTopics = openHome(['--home', nestedSource]);
  nestedAfterTopics.setLocation('home', nestedHome);
  const nestedMoved = await prepareHome(['--home', nestedSource]);
  try {
    assert.equal(nestedMoved.home.topicsDir, resolve(nestedHome, 'topics'));
    assert.equal(readFileSync(join(nestedHome, 'topics', 'marker'), 'utf8'), 'nested');
  } finally {
    nestedMoved.release();
  }
  const nestedNext = testDirectory('hostlet-nested-seq-next-');
  const nestedCurrent = openHome(['--home', nestedHome]);
  nestedCurrent.setLocation('home', nestedNext);
  const nestedMovedAgain = await prepareHome(['--home', nestedHome]);
  try {
    assert.equal(nestedMovedAgain.home.topicsDir, resolve(nestedNext, 'topics'));
    assert.equal(readFileSync(join(nestedNext, 'topics', 'marker'), 'utf8'), 'nested');
  } finally {
    nestedMovedAgain.release();
  }

  // An old absolute HOSTLET_TOPICS_DIR under the home is rewritten to the new home.
  const envSource = testDirectory('hostlet-env-home-src-');
  const envTarget = testDirectory('hostlet-env-home-dst-');
  const envHome = openHome(['--home', envSource]);
  writeFileSync(envHome.topicsPath('marker'), 'env', 'utf8');
  updateEnvFile(join(envSource, '.env'), 'HOSTLET_TOPICS_DIR', envHome.topicsDir);
  envHome.setLocation('home', envTarget);
  const envMoved = await prepareHome(['--home', envSource], { forceCopy: true });
  try {
    assert.equal(envMoved.home.topicsDir, resolve(envTarget, 'topics'));
    assert.equal(readFileSync(join(envTarget, 'topics', 'marker'), 'utf8'), 'env');
  } finally {
    envMoved.release();
  }

  // Timeout rolls back only newly copied content and leaves a preexisting target file.
  const rollbackSource = testDirectory('hostlet-rollback-src-');
  const rollbackTarget = testDirectory('hostlet-rollback-dst-');
  writeFileSync(join(rollbackTarget, 'keep.txt'), 'keep', 'utf8');
  const rollbackHome = openHome(['--home', rollbackSource]);
  writeFileSync(rollbackHome.path('rollback-a'), 'a', 'utf8');
  writeFileSync(rollbackHome.path('rollback-b'), 'b', 'utf8');
  rollbackHome.setLocation('home', rollbackTarget);
  const stayed = await prepareHome(['--home', rollbackSource], { forceCopy: true, copyDelayMs: 50, timeoutMs: 1 });
  try {
    assert.equal(stayed.home.root, resolve(rollbackSource));
    assert.equal(readFileSync(join(rollbackTarget, 'keep.txt'), 'utf8'), 'keep');
    assert.ok(!existsSync(join(rollbackTarget, 'rollback-a')));
    assert.equal(readFileSync(join(rollbackSource, 'rollback-a'), 'utf8'), 'a');
  } finally {
    stayed.release();
  }
});

test('home migration recognizes legacy nested topic roots by the active path', async () => {
  for (const name of ['topics', 'my-topics']) {
    const source = testDirectory(`hostlet-legacy-${name}-src-`);
    const target = testDirectory(`hostlet-legacy-${name}-dst-`);
    const next = testDirectory(`hostlet-legacy-${name}-next-`);
    openHome(['--home', source]);
    updateEnvFile(join(source, '.env'), 'HOSTLET_TOPICS_DIR', join(target, name));
    const current = openHome(['--home', source]);
    mkdirSync(join(target, name, 'legacy-topic'), { recursive: true });
    writeFileSync(join(target, name, 'legacy-topic', 'topic.json'), 'legacy', 'utf8');
    // Simulate a pre-manifest version that already moved topics out of the source.
    const oldTopics = join(source, 'topics');
    if (existsSync(oldTopics)) rmdirSync(oldTopics);
    current.setLocation('home', target);
    const moved = await prepareHome(['--home', source]);
    moved.release();
    const again = openHome(['--home', target]);
    again.setLocation('home', next);
    const movedAgain = await prepareHome(['--home', target]);
    try {
      assert.equal(movedAgain.home.topicsDir, resolve(next, name));
      assert.equal(readFileSync(join(next, name, 'legacy-topic', 'topic.json'), 'utf8'), 'legacy');
    } finally {
      movedAgain.release();
    }
  }
});

/** One start of a home: pending moves run, then its lock is given back. */
async function movedHome(root: string, options?: Parameters<typeof prepareHome>[1]) {
  const { home, release } = await prepareHome(['--home', root], options);
  release();
  return home;
}
const topicFile = (home: ReturnType<typeof openHome>, id: string) => home.topicsPath(id, 'topic.json');
function seedTopic(home: ReturnType<typeof openHome>, id: string) {
  mkdirSync(home.topicsPath(id), { recursive: true });
  writeFileSync(topicFile(home, id), id, 'utf8');
}
/** Replace one `node:fs` function, for its importers too, while `run` is on its way. */
async function withFs<K extends 'renameSync' | 'unlinkSync' | 'writeFileSync', T>(name: K, wrap: (real: (typeof fs)[K]) => (typeof fs)[K], run: () => Promise<T>): Promise<T> {
  const real = fs[name];
  fs[name] = wrap(real);
  syncBuiltinESMExports();
  try { return await run(); }
  finally { fs[name] = real; syncBuiltinESMExports(); }
}

test('home and topics scheduled together arrive together, and topics stay with the home on the next move', async () => {
  for (const [name, outside] of [['topics', true], ['my-topics', false]] as const) {
    const source = testDirectory('hostlet-both-src-'), target = testDirectory('hostlet-both-dst-'), next = testDirectory('hostlet-both-next-');
    let home = openHome(['--home', source]);
    seedTopic(home, 'top_a');
    if (outside) {
      home.setLocation('topics', testDirectory('hostlet-both-outside-'));
      home = await movedHome(source);
    }
    home.setLocation('topics', join(target, name));
    home.setLocation('home', target);
    home = await movedHome(source);
    assert.deepEqual(home.migrations.map((one) => [one.target, one.ok]), [['topics', true], ['home', true]]);
    assert.equal(home.topicsDir, resolve(target, name));
    home.setLocation('home', next);
    home = await movedHome(source);
    assert.equal(home.topicsDir, resolve(next, name));
    assert.equal(readFileSync(topicFile(home, 'top_a'), 'utf8'), 'top_a');
  }
});

test('a folder the home left is taken over afresh: what the user put there meanwhile stays', async () => {
  const first = testDirectory('hostlet-return-a-'), second = testDirectory('hostlet-return-b-'), third = testDirectory('hostlet-return-c-');
  let home = openHome(['--home', first]);
  seedTopic(home, 'top_a');
  writeFileSync(join(second, 'before.txt'), 'user', 'utf8');
  for (const to of [second, first]) {
    home.setLocation('home', to);
    home = await movedHome(first);
    assert.equal(home.root, resolve(to));
  }
  writeFileSync(join(second, 'meanwhile.txt'), 'user', 'utf8');
  for (const to of [second, third]) {
    home.setLocation('home', to);
    home = await movedHome(first);
    assert.equal(home.root, resolve(to));
  }
  assert.ok(existsSync(topicFile(home, 'top_a')));
  for (const name of ['before.txt', 'meanwhile.txt']) {
    assert.equal(readFileSync(join(second, name), 'utf8'), 'user');
    assert.ok(!existsSync(join(third, name)));
  }
});

test('a copied home is kept when tidying up the old one fails', async () => {
  const first = testDirectory('hostlet-tidy-a-'), second = testDirectory('hostlet-tidy-b-'), third = testDirectory('hostlet-tidy-c-');
  let home = openHome(['--home', first]);
  seedTopic(home, 'top_a');
  writeFileSync(join(second, 'user.txt'), 'user', 'utf8');   // the old home keeps a record of the user's files to tidy up
  home.setLocation('home', second);
  home = await movedHome(first);
  home.setLocation('home', third);
  const record = join(second, '.hostlet-migration.json');
  const busy = (path: unknown) => { if (String(path) === record) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
  home = await withFs('unlinkSync', (real) => (path) => { busy(path); real(path); }, () =>
    withFs('writeFileSync', (real) => (path, data, options) => { busy(path); real(path, data, options); }, () =>
      movedHome(first, { forceCopy: true })));
  assert.equal(home.root, resolve(third));
  assert.equal(readFileSync(topicFile(home, 'top_a'), 'utf8'), 'top_a');
});

test('topics are never deleted when a move stops halfway and cannot be undone', async () => {
  const source = testDirectory('hostlet-stuck-src-'), target = join(testDirectory('hostlet-stuck-dst-'), 'topics');
  const home = openHome(['--home', source]);
  const ids = Array.from({ length: 6 }, (_, i) => `top_${i}`);
  for (const id of ids) seedTopic(home, id);
  home.setLocation('topics', target);
  let calls = 0;
  const stayed = await withFs('renameSync', (real) => (from, to) => {
    if (++calls > 3) throw Object.assign(new Error('refused'), { code: 'EIO' });
    real(from, to);
  }, () => movedHome(source));
  assert.equal(stayed.migrations[0]?.error, 'rollbackIncomplete');
  for (const id of ids) {
    assert.ok([home.topicsDir, target].some((dir) => existsSync(join(dir, id, 'topic.json'))), `${id} is still in one of the two folders`);
  }
});

test('host.paths_set passes the active topics path when moving home into it', async () => {
  const source = testDirectory('hostlet-http-nested-source-');
  const target = testDirectory('hostlet-http-nested-target-');
  const third = testDirectory('hostlet-http-nested-third-');
  writeFileSync(join(target, 'user.txt'), 'keep', 'utf8');
  const first = await testHost(source);
  const origin = first.host.url;
  try {
    first.topics.create({ title: 'HTTP nested topic' });
    const put = (body: unknown) => plainFetch(origin + '/api/host/paths', {
      method: 'PUT', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal((await put({ target: 'topics', path: join(target, 'topics') })).status, 200);
  } finally {
    await first.host.stop();
  }

  const second = await startHost(['--home', source]);
  try {
    assert.equal(second.home.topicsDir, resolve(target, 'topics'));
    const origin2 = second.url;
    const put = (body: unknown) => plainFetch(origin2 + '/api/host/paths', {
      method: 'PUT', headers: { origin: origin2, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal((await put({ target: 'home', path: target })).status, 200);
  } finally {
    await second.stop();
  }

  const thirdHost = await startHost(['--home', source]);
  try {
    assert.equal(thirdHost.home.root, resolve(target));
    assert.equal((await plainFetch(thirdHost.url + '/api/host/paths', {
      method: 'PUT', headers: { origin: thirdHost.url, 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'home', path: third }),
    })).status, 200);
  } finally {
    await thirdHost.stop();
  }

  const final = await startHost(['--home', source]);
  try {
    assert.equal(final.home.root, resolve(third));
    const topic = final.runtime.get('topics').all().find((one) => one.title === 'HTTP nested topic');
    assert.ok(topic && existsSync(join(topic.dir, 'topic.json')), 'the topic is listed and its folder came along');
    assert.equal(readFileSync(join(target, 'user.txt'), 'utf8'), 'keep');
  } finally {
    await final.stop();
  }
});

test('host.paths_set validates conflicts, supports non-empty targets, cancel, and boot merge', async () => {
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

    // A non-empty directory is allowed when no source entry has the same name.
    const occupied = testDirectory('hostlet-occupied-');
    writeFileSync(join(occupied, 'existing.txt'), 'occupied', 'utf8');
    assert.equal((await put({ target: 'topics', path: occupied })).status, 200);

    // A same-name source entry is rejected and names the conflicting item.
    const conflictTarget = testDirectory('hostlet-conflict-');
    writeFileSync(join(t.host.home.topicsDir, 'same.txt'), 'source', 'utf8');
    writeFileSync(join(conflictTarget, 'same.txt'), 'destination', 'utf8');
    const conflict = await put({ target: 'topics', path: conflictTarget });
    assert.equal(conflict.status, 400);
    assert.match(await conflict.text(), /same\.txt/);

    // Schedule valid empty target, then cancel by passing active path.
    assert.equal((await put({ target: 'topics', path: nextTopics })).status, 200);
    const paths1 = await (await fetch(origin + '/api/host/paths')).json() as { configured: { topics: string } };
    assert.equal(paths1.configured.topics, resolve(nextTopics));

    const cancelRes = await put({ target: 'topics', path: t.host.home.topicsDir });
    assert.equal(cancelRes.status, 200);
    const cancelBody = await cancelRes.json() as { restartRequired: boolean; configured: { topics: string } };
    assert.equal(cancelBody.restartRequired, false);
    assert.equal(cancelBody.configured.topics, t.host.home.topicsDir);

    // Re-schedule, then pollute target before restart -> startup merges without clobbering.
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
    assert.equal(booted.home.topicsDir, resolve(nextTopics));
    assert.equal(readFileSync(join(nextTopics, 'surprise.txt'), 'utf8'), 'do not clobber');
    const notice = booted.runtime.get('notices').list().find((n) => n.key === 'storage:migration:topics');
    assert.ok(notice);
    assert.match(notice.text, /迁移到/);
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

test('readEnv and updateEnvFile round-trip quoted, escaped, and Windows paths symmetrically', () => {
  const dir = testDirectory('hostlet-env-roundtrip-');
  const envFile = join(dir, '.env');
  const cases: readonly [string, string][] = [
    ['PLAIN', '/tmp/simple'],
    ['WITH_SPACE', '/tmp/with spaces'],
    ['WITH_QUOTE', '/tmp/with"quote'],
    ['WITH_BACKSLASH', '/tmp/with\\backslash'],
    ['WITH_DOUBLE_BACKSLASH', '/tmp/with\\\\two'],
    ['WITH_SINGLE', "/tmp/with'single"],
    ['WITH_HASH', '/tmp/with#hash'],
    ['WIN_SIMPLE', 'C:\\HlDataTest\\B'],
    ['WIN_SPACE', 'C:\\Program Files\\Hostlet Data'],
    ['WIN_ESCAPELIKE', 'C:\\temp\\notes'],
    ['WIN_UNICODE_ESCAPE', 'C:\\u1234'],
    ['WIN_ROOT', 'C:\\'],
    ['WIN_UNC_SIMPLE', '\\\\server\\share\\Hostlet'],
    ['WIN_UNC_ESCAPELIKE', '\\\\server\\share\\temp\\notes'],
    ['WIN_UNC_NAS_TEAM', '\\\\nas\\team'],
    ['WIN_UNC_UNICODE_ESCAPE', '\\\\server\\u1234'],
    ['WIN_EXTENDED', '\\\\?\\C:\\temp\\notes'],
    ['WRAPPED_QUOTE', '"already-quoted"'],
    ['EMPTY', ''],
  ];
  for (const [key, value] of cases) updateEnvFile(envFile, key, value);
  const raw = readFileSync(envFile, 'utf8');
  assert.ok(raw.includes('WIN_SIMPLE="C:\\\\HlDataTest\\\\B"'), 'Windows drive path write format stays JSON-escaped for NSIS compatibility');
  assert.ok(raw.includes('WIN_UNC_ESCAPELIKE="\\\\\\\\server\\\\share\\\\temp\\\\notes"'), 'Windows UNC path write format stays JSON-escaped');
  const parsed = readEnv(envFile);
  for (const [key, value] of cases) {
    assert.equal(parsed[key], value, `round-trip mismatch for ${key}`);
  }

  // Hand-written .env variants (unquoted, single-quoted, unescaped double-quoted Windows drive & UNC paths, CRLF + BOM).
  const manualFile = join(dir, 'manual.env');
  writeFileSync(manualFile, [
    '\uFEFF# hand-written .env',
    'UNQUOTED_WIN=C:\\HlDataTest\\B',
    "SINGLE_WIN='C:\\Program Files\\Hostlet Data'",
    'DOUBLE_WIN="C:\\Users\\Alice\\Hostlet Data"',
    'DOUBLE_WIN_SHORT="C:\\HlDataTest\\B"',
    'DOUBLE_WIN_ESCAPELIKE="C:\\temp\\notes"',
    'DOUBLE_WIN_UNICODE="C:\\u1234"',
    'DOUBLE_WIN_BF="C:\\backup\\files"',
    'DOUBLE_WIN_ROOT="C:\\"',
    'DOUBLE_UNC_PLAIN="\\\\server\\share\\Hostlet"',
    'DOUBLE_UNC_ESCAPELIKE="\\\\server\\share\\temp\\notes"',
    'DOUBLE_UNC_NAS_TEAM="\\\\nas\\team"',
    'DOUBLE_UNC_SHARE_T="\\\\server\\temp"',
    'DOUBLE_UNC_UNICODE="\\\\server\\u1234"',
    'DOUBLE_EXTENDED="\\\\?\\C:\\temp\\notes"',
    'RAW_TAB="a\tb"',
    'EMPTY_DOUBLE=""',
    'EMPTY_SINGLE=\'\'',
  ].join('\r\n') + '\r\n', 'utf8');
  const manual = readEnv(manualFile);
  assert.deepEqual(manual, {
    UNQUOTED_WIN: 'C:\\HlDataTest\\B',
    SINGLE_WIN: 'C:\\Program Files\\Hostlet Data',
    DOUBLE_WIN: 'C:\\Users\\Alice\\Hostlet Data',
    DOUBLE_WIN_SHORT: 'C:\\HlDataTest\\B',
    DOUBLE_WIN_ESCAPELIKE: 'C:\\temp\\notes',
    DOUBLE_WIN_UNICODE: 'C:\\u1234',
    DOUBLE_WIN_BF: 'C:\\backup\\files',
    DOUBLE_WIN_ROOT: 'C:\\',
    DOUBLE_UNC_PLAIN: '\\\\server\\share\\Hostlet',
    DOUBLE_UNC_ESCAPELIKE: '\\\\server\\share\\temp\\notes',
    DOUBLE_UNC_NAS_TEAM: '\\\\nas\\team',
    DOUBLE_UNC_SHARE_T: '\\\\server\\temp',
    DOUBLE_UNC_UNICODE: '\\\\server\\u1234',
    DOUBLE_EXTENDED: '\\\\?\\C:\\temp\\notes',
    RAW_TAB: 'a\tb',
    EMPTY_DOUBLE: '',
    EMPTY_SINGLE: '',
  });
  for (const key of [
    'DOUBLE_WIN_ESCAPELIKE', 'DOUBLE_WIN_UNICODE', 'DOUBLE_WIN_BF', 'DOUBLE_WIN_ROOT',
    'DOUBLE_UNC_PLAIN', 'DOUBLE_UNC_ESCAPELIKE', 'DOUBLE_UNC_NAS_TEAM', 'DOUBLE_UNC_SHARE_T', 'DOUBLE_UNC_UNICODE', 'DOUBLE_EXTENDED',
  ] as const) {
    assert.equal(win32.isAbsolute(manual[key]!), true, `${key} should stay an absolute win32 path`);
  }
  assert.equal(manual.DOUBLE_WIN_ESCAPELIKE, parsed.WIN_ESCAPELIKE, 'hand-written and machine-written C:\\temp\\notes resolve identically');
  assert.equal(manual.DOUBLE_WIN_UNICODE, parsed.WIN_UNICODE_ESCAPE, 'hand-written and machine-written C:\\u1234 resolve identically');
  assert.equal(manual.DOUBLE_UNC_ESCAPELIKE, parsed.WIN_UNC_ESCAPELIKE, 'hand-written and machine-written UNC paths resolve identically');
  assert.equal(manual.DOUBLE_UNC_NAS_TEAM, parsed.WIN_UNC_NAS_TEAM, 'hand-written and machine-written \\\\nas\\team resolve identically');
  assert.equal(manual.DOUBLE_UNC_UNICODE, parsed.WIN_UNC_UNICODE_ESCAPE, 'hand-written and machine-written UNC \\u1234 paths resolve identically');

  // Direct comparison for HOSTLET_HOME and HOSTLET_TOPICS_DIR: hand-written vs updateEnvFile
  // across drive, UNC, extended-length, and mixed-separator Windows paths, verifying both raw text and win32.resolve.
  const winPaths = [
    'C:\\temp\\notes',
    'C:\\u1234',
    '\\\\nas\\team',
    '\\\\?\\C:\\temp\\notes',
    'C:/Data\\temp\\notes',
    'C:/Data\\u1234',
    '\\\\nas/team',
    '//nas\\team',
  ] as const;
  for (const [index, target] of winPaths.entries()) {
    const manualDirEnv = join(dir, `manual-win-${index}.env`);
    const writtenDirEnv = join(dir, `written-win-${index}.env`);
    writeFileSync(manualDirEnv, `\uFEFFHOSTLET_HOME="${target}"\r\nHOSTLET_TOPICS_DIR="${target}"\r\n`, 'utf8');
    updateEnvFile(writtenDirEnv, 'HOSTLET_HOME', target);
    updateEnvFile(writtenDirEnv, 'HOSTLET_TOPICS_DIR', target);
    const manualParsed = readEnv(manualDirEnv);
    const writtenParsed = readEnv(writtenDirEnv);
    const expectedResolved = win32.resolve('C:\\Hostlet', target);
    for (const key of ['HOSTLET_HOME', 'HOSTLET_TOPICS_DIR'] as const) {
      assert.equal(manualParsed[key], target, `hand-written ${key} raw mismatch for ${target}`);
      assert.equal(writtenParsed[key], target, `machine-written ${key} raw mismatch for ${target}`);
      assert.equal(win32.resolve('C:\\Hostlet', manualParsed[key]!), expectedResolved, `hand-written ${key} resolve mismatch for ${target}`);
      assert.equal(win32.resolve('C:\\Hostlet', writtenParsed[key]!), expectedResolved, `machine-written ${key} resolve mismatch for ${target}`);
    }
  }
});

test('prepareHome migrates home and topics across paths with spaces, quotes, and backslashes and survives repeated restarts', async () => {
  const prevHome = process.env.HOSTLET_HOME;
  const prevTopics = process.env.HOSTLET_TOPICS_DIR;
  delete process.env.HOSTLET_HOME;
  delete process.env.HOSTLET_TOPICS_DIR;
  try {
    const names = process.platform === 'win32'
      ? ['with spaces', "with'single", 'with#hash']
      : ['with spaces', 'with"quote', 'with\\backslash', 'with\\tb', 'with\tb', 'with\nb', 'with"\tb', 'with\u2028ls', 'with\u2029ps', "with'single", 'with#hash'];

    for (const [index, name] of names.entries()) {
      const base = testDirectory(`hostlet-env-mig-${index}-`);
      const srcHome = join(base, 'src-home');
      const dstHome = join(base, 'home-' + name);
      const dstTopics = join(base, 'topics-' + name);
      const args = ['--home', srcHome];

      // For real-tab targets, pre-create a decoy sibling using literal `\t` so decoding mistakes open the wrong directory.
      if (name === 'with\tb') {
        const decoyHome = join(base, 'home-with\\tb');
        const decoyTopics = join(base, 'topics-with\\tb');
        mkdirSync(decoyHome, { recursive: true });
        mkdirSync(join(decoyTopics, 'top_probe'), { recursive: true });
        writeFileSync(join(decoyHome, 'probe.txt'), 'decoy-home', 'utf8');
        writeFileSync(join(decoyTopics, 'top_probe', 'topic.txt'), 'decoy-topics', 'utf8');
      }

      // Start 1: create probes in both home and topics, schedule both migrations.
      const first = await prepareHome(args);
      try {
        writeFileSync(join(first.home.root, 'probe.txt'), `home:${name}`, 'utf8');
        mkdirSync(join(first.home.topicsDir, 'top_probe'), { recursive: true });
        writeFileSync(join(first.home.topicsDir, 'top_probe', 'topic.txt'), `topics:${name}`, 'utf8');
        first.home.setLocation('topics', dstTopics);
        first.home.setLocation('home', dstHome);
      } finally {
        first.release();
      }

      // Start 2 (executes both migrations) and Start 3 (cold restart following .env redirect without double-escaping).
      for (const boot of [2, 3]) {
        const reopened = await prepareHome(args);
        try {
          assert.equal(reopened.home.root, resolve(dstHome), `boot ${boot} home root mismatch for ${JSON.stringify(name)}`);
          assert.equal(reopened.home.topicsDir, resolve(dstTopics), `boot ${boot} topicsDir mismatch for ${JSON.stringify(name)}`);
          assert.equal(readFileSync(join(reopened.home.root, 'probe.txt'), 'utf8'), `home:${name}`);
          assert.equal(readFileSync(join(reopened.home.topicsDir, 'top_probe', 'topic.txt'), 'utf8'), `topics:${name}`);
          if (boot === 2) {
            assert.ok(reopened.home.migrations.every((m) => m.ok), `boot 2 migrations failed for ${JSON.stringify(name)}`);
          }
        } finally {
          reopened.release();
        }
      }

      // Start 4: migrate home once more (B -> C) while carrying over the custom escaped HOSTLET_TOPICS_DIR via copyNonHomeEnvEntries.
      const thirdHome = join(base, 'home2-' + name);
      const beforeSecondMove = await prepareHome(args);
      try {
        beforeSecondMove.home.setLocation('home', thirdHome);
      } finally {
        beforeSecondMove.release();
      }
      const afterSecondMove = await prepareHome(args);
      try {
        assert.equal(afterSecondMove.home.root, resolve(thirdHome), `second home move root mismatch for ${JSON.stringify(name)}`);
        assert.equal(afterSecondMove.home.topicsDir, resolve(dstTopics), `copied HOSTLET_TOPICS_DIR corrupted for ${JSON.stringify(name)}`);
        assert.equal(readFileSync(join(afterSecondMove.home.root, 'probe.txt'), 'utf8'), `home:${name}`);
        assert.equal(readFileSync(join(afterSecondMove.home.topicsDir, 'top_probe', 'topic.txt'), 'utf8'), `topics:${name}`);
      } finally {
        afterSecondMove.release();
      }
    }
  } finally {
    if (prevHome === undefined) delete process.env.HOSTLET_HOME;
    else process.env.HOSTLET_HOME = prevHome;
    if (prevTopics === undefined) delete process.env.HOSTLET_TOPICS_DIR;
    else process.env.HOSTLET_TOPICS_DIR = prevTopics;
  }
});
