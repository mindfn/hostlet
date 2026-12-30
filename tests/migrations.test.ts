/* Data of older hosts is converted before anything reads it: all of it or nothing, from wherever a cut-off run stopped,
   and `--check` only says what is waiting. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { before, test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerMessageSearchText } from '../src/core/message-search.ts';
import { allSteps, FileChanges, migrate, pendingMigrations, SCHEMA_VERSION, type DataRoots, type Step } from '../src/core/migrations.ts';
import { steps as v1Steps } from '../src/core/migrations/v1.ts';
import { steps as v2Steps } from '../src/core/migrations/v2.ts';
import { steps as v4Steps } from '../src/core/migrations/v4.ts';
const steps = allSteps;
import { testDirectory, testHost, until } from './helpers.ts';

type Json = Record<string, any>;
const root = fileURLToPath(new URL('../', import.meta.url));
const roots = (home: string): DataRoots => ({ root: home, topicsDir: join(home, 'topics') });
const read = (...path: string[]) => JSON.parse(readFileSync(join(...path), 'utf8'));
const save = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
};
function withDb<T>(home: string, use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(home, 'hostlet.db'));
  try { registerMessageSearchText(db); return use(db); } finally { db.close(); }
}
const versionOf = (home: string) => withDb(home, (db) => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);

/** Every entry below a directory: directories, and files by permissions and content. */
function tree(dir: string, skip: (path: string) => boolean = () => false): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name), rel = relative(dir, path).replaceAll('\\', '/'), info = lstatSync(path);
      if (skip(rel)) continue;
      if (info.isDirectory()) { found[`${rel}/`] = 'directory'; walk(path); }
      else found[rel] = `${(info.mode & 0o777).toString(8)} ${createHash('sha256').update(readFileSync(path)).digest('hex')}`;
    }
  };
  walk(dir);
  return found;
}
const isDatabase = (path: string) => path.startsWith('hostlet.db');
/** What the data says, whatever the database file looks like on disk. */
const contents = (home: string) => ({
  files: tree(home, (path) => isDatabase(path) || path === 'backups'),
  rows: withDb(home, (db) => Object.fromEntries((db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE '%_fts%'").all() as { name: string }[])
    .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all().map((row) => JSON.stringify(row)).sort()]))),
  version: versionOf(home),
});

interface Old { home: string; topic: string; ann: string; bob: string; failed: string; shadow: string; shadowReply: string; seal: string; pending: string; answered: string }
let old: Old;

/** One directory holding everything hosts since 0.1.0-alpha.7 stored in another way. Each test works on a copy. */
before(async () => {
  const t = await testHost(testDirectory('old-data-'));
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' }), bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Old data' });
  for (const content of ['hello', '!fail\nthis one fails']) {
    t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [ann.id], content });
    await until(() => !t.a2a.live(topic.id).length, 'the turn to end');
  }
  const failed = t.a2a.turns(topic.id).find((turn) => turn.status === 'failed')!;
  const from = { kind: 'member', id: ann.id } as const;
  const publish = (input: Json) => t.messages.publish({ topicId: topic.id, from, content: '', ...input } as never).id;
  const card = (title: string, state: string) => ({ to: ['owner', bob.id], parts: [{ type: 'card', kind: 'choice.ask', rev: 0, title, options: [{ label: 'A' }], state, by: ann.id, to: ['owner'] }] });
  const ids = {
    shadow: publish({ to: [bob.id], content: 'SHADOW' }), shadowReply: publish({ from: { kind: 'member', id: bob.id }, to: [], content: 'SHADOW REPLY' }),
    seal: publish({ from: { kind: 'system', id: '会话续接' }, to: [ann.id], content: 'SEAL' }),
    pending: publish(card('PENDING', 'pending')), answered: publish(card('ANSWERED', 'answered')),
  };
  await t.close(true);
  const { home } = t;
  old = { home, topic: topic.id, ann: ann.id, bob: bob.id, failed: failed.replyId, ...ids };

  const channel = join(home, 'topics', topic.id, 'channel.jsonl');
  const strip = (parts: Json[]) => parts.map(({ by: _by, to: _to, ...part }) => part);
  writeFileSync(channel, readFileSync(channel, 'utf8').split('\n').map((line) => {
    if (!line) return line;
    const row = JSON.parse(line) as Json;
    if ([ids.shadow, ids.shadowReply, ids.seal].includes(row.id)) row.visibility = 'shadow';
    if ([ids.pending, ids.answered].includes(row.id)) row.parts = strip(row.parts);
    return JSON.stringify(row);
  }).join('\n'));
  withDb(home, (db) => {
    for (const [id, to] of [[ids.shadow, [bob.id]], [ids.shadowReply, []], [ids.seal, [ann.id]]] as const) {
      db.prepare('UPDATE messages SET to_members = ? WHERE id = ?').run(JSON.stringify({ to, visibility: 'shadow' }), id);
    }
    for (const id of [ids.pending, ids.answered]) {
      const { parts } = db.prepare('SELECT parts FROM messages WHERE id = ?').get(id) as { parts: string };
      db.prepare('UPDATE messages SET parts = ? WHERE id = ?').run(JSON.stringify(strip(JSON.parse(parts))), id);
    }
    assert.equal(db.prepare('UPDATE a2a_addressed SET read_at = NULL WHERE message_id = ?').run(ids.seal).changes, 1);
    db.exec("UPDATE a2a_turns SET trace = json_remove(json_set(trace, '$.read', json(json_extract(trace, '$.delivered')), '$.delivered', json('{\"floor\":\"msg_x\",\"seq\":1}')), '$.deferred'); PRAGMA user_version = 0;");
  });

  // Settings and data beside the code, as they were.
  for (const id of readdirSync(join(home, 'data'))) {
    if (!['adapter-acp', 'fts-tree', 'model-profiles'].includes(id)) { mkdirSync(join(home, 'plugins'), { recursive: true }); renameSync(join(home, 'data', id), join(home, 'plugins', id)); }
  }
  const plugin = (...path: string[]) => join(home, 'plugins', ...path);
  rmSync(plugin('ops'), { recursive: true, force: true });
  rmSync(plugin('recovery', 'failures.json'), { force: true });
  rmSync(join(home, 'data', 'fts-tree'), { recursive: true, force: true });
  rmSync(join(home, 'data', 'model-profiles'), { recursive: true, force: true });
  save(plugin('member-health', 'pending.json'), []);
  save(plugin('recovery', 'pending.json'), { outage: false, lastProbeAt: null, items: [], cooldowns: [{ replyId: 'x' }], retryCounts: {} });
  save(plugin('notices', 'notices.json'), [
    { id: 'ntc_fail', key: `recovery.fail:${failed.replyId}`, from, text: 'failed', at: 1, open: `chat-${topic.id}/${failed.replyId}`,
      actions: [{ label: 'Retry', method: 'POST', path: `/api/topics/${topic.id}/turns/${failed.replyId}/retry`, body: { turnId: failed.id } }] },
    { id: 'ntc_gone', key: 'recovery.fail:msg_gone', from, text: 'nobody can take this over', at: 1, open: `chat-${topic.id}/msg_gone`, actions: [{ label: 'Retry', method: 'POST', path: '/x', body: { turnId: 'turn_gone' } }] },
    { id: 'ntc_group', key: 'client-update:claude', from: { kind: 'system', id: 'x' }, text: 'update', at: 1, group: 'client-update', groupActions: [{ label: 'All', open: 'members' }] },
  ]);
  save(plugin('restart', 'settings.json'), { waitMinutes: 7 });
  save(plugin('schedule', 'tasks.json'), [{ id: 'task_1', op: 'schedule.remind', about: 'REMINDER', enabled: true, by: ann.id, topicId: topic.id, createdAt: 1, next: 4e12,
    when: { kind: 'once', at: 4e12 }, args: { id: topic.id, content: 'x', thread: ids.shadow }, notify: { targets: ['owner'], thread: ids.shadow } }]);
  save(plugin('schedule', 'settings.json'), { runKeepDays: 12 });
  save(plugin('keys', 'keys.json'), [
    { id: 'key_1', name: 'KEY', protocol: 'openai' }, { id: 'acc_login', name: 'LOGIN', adapter: 'claude' },
    { id: 'acc_token', name: 'TOKEN', adapter: 'claude', authMode: 'token' }, { id: 'acc_other', name: 'OTHER', adapter: 'someone-elses' },
  ]);
  save(plugin('plans', 'patrol.json'), { version: 1, entries: {} });
  save(plugin('memory', 'settings.json'), { engine: 'fts-tree' });
  save(plugin('memory', 'notes.jsonl'), '{"id":"note_old","text":"OLD GLOBAL NOTE","who":"x","at":1,"updatedAt":1,"version":1,"state":"active","tags":[],"source":{"topicId":null}}\n');
  save(plugin('memory', 'engines', 'fts-tree', 'index.db'), 'old index');
  save(plugin('memory', 'venv', 'python'), 'left by a retired plugin');
  save(join(home, 'data', 'model-profiles', 'observations.json'), [{ id: 'turn:1', source: 'turn', at: 5, member: ann.id, model: 'm', client: 'echo' }]);
  const profiles = readdirSync(join(home, 'topics')).find((id) => existsSync(join(home, 'topics', id, 'topic.json')) && read(home, 'topics', id, 'topic.json').plugin === 'model-profiles')!;
  save(join(home, 'topics', profiles, 'topic.json'), { ...read(home, 'topics', profiles, 'topic.json'), view: { main: 'topic:local', panel: 'chat' } });
  save(join(home, 'topics', profiles, 'view.json'), { version: 1, data: { profiles: { file: 'data/profiles.json' } }, blocks: [] });
  save(join(home, 'topics', topic.id, 'handoff', 'ann.md'), 'MY OWN\n\n---\n\n[宿主自动结构化交接]\nautomatic\n');
  save(join(home, 'topics', topic.id, 'handoff', 'bob.md'), '[宿主自动结构化交接]\nautomatic only\n');
  // An external plugin has its code there, an override of a bundled one below .override/.
  save(plugin('sample', 'plugin.yaml'), 'pluginId: sample\nname: Sample\n');
  save(plugin('sample', 'index.mjs'), "export default () => ({ name: 'sample', start() {} });\n");
  save(plugin('sample', 'dist', 'state.json'), { code: true });
  save(plugin('sample', 'settings.json'), { greeting: 'SAVED' });
  save(plugin('skills', '.override', 'plugin.yaml'), 'code of an override');
  save(plugin('skills', 'settings.json'), { some: 'setting' });
  const source = { kind: 'local-directory', path: '/nowhere' };
  save(join(home, 'plugins.json'), { installed: [{ id: 'sample', version: null, source, installedAt: 1, updatedAt: 1 }] });
  rmSync(join(home, '.hostlet.lock'), { force: true });
  rmSync(join(home, 'logs'), { recursive: true, force: true });
});

function copyOf(name: string): string {
  const home = testDirectory(`migrate-${name}-`);
  cpSync(old.home, home, { recursive: true });
  return home;
}

test('a directory of an older host is converted once, and the host then finds everything in it', async (t) => {
  const home = copyOf('all');
  // v1 fixture has 15 v1 steps plus v2's memberHealthIntoRecovery (member-relay is tested in dedicated v2 tests).
  assert.equal(pendingMigrations(roots(home)).length, v1Steps.length + 1, 'the sample has every v1 step plus member-health -> recovery');
  migrate(roots(home));

  assert.deepEqual(tree(join(home, 'plugins')), Object.fromEntries(Object.entries(tree(join(old.home, 'plugins')))
    .filter(([path]) => (/^(sample\/|skills\/(\.override|$)|memory\/($|venv))/.test(path) && path !== 'sample/settings.json'))), 'only code stays, and what no installed plugin owns');
  assert.deepEqual(read(home, 'data', 'sample', 'settings.json'), { greeting: 'SAVED' });
  assert.deepEqual(read(home, 'data', 'skills', 'settings.json'), { some: 'setting' });
  assert.deepEqual(read(home, 'data', 'ops', 'settings.json'), { waitMinutes: 7 });
  assert.equal(existsSync(join(home, 'data', 'plans', 'patrol.json')), true, 'the plans plugin clears its own when it starts');
  assert.equal(readFileSync(join(home, 'data', 'fts-tree', 'index', 'index.db'), 'utf8'), 'old index');
  assert.match(readFileSync(join(home, 'notes.jsonl'), 'utf8'), /OLD GLOBAL NOTE/);

  const [task] = read(home, 'data', 'schedule', 'tasks.json');
  assert.deepEqual([task.args.fromThread, 'thread' in task.args, task.notify.fromThread, 'thread' in task.notify], [old.shadow, false, old.shadow, false]);
  const [key, login, token, other] = read(home, 'data', 'keys', 'keys.json');
  assert.deepEqual(key, { id: 'key_1', name: 'KEY', protocol: 'openai' });
  assert.deepEqual([login.method, login.adapterTitle, login.dir], ['login', 'Claude Code', join('secrets', 'accounts', 'acc_login')]);
  assert.deepEqual([token.method, 'authMode' in token], ['token', false]);
  assert.deepEqual([other.adapterTitle, 'method' in other], ['someone-elses', false], 'nothing is guessed about a client nobody knows');

  const notices = read(home, 'data', 'notices', 'notices.json') as Json[];
  assert.deepEqual(notices.map(({ id }) => id), ['ntc_gone', 'ntc_group']);
  assert.deepEqual([notices[1]!.group.key, notices[1]!.group.title, notices[1]!.group.actions.length, 'groupActions' in notices[1]!], ['client-update', '客户端更新', 1, false]);
  assert.deepEqual((read(home, 'data', 'recovery', 'failures.json') as Json[]).map(({ replyId }) => replyId), [old.failed]);
  assert.equal(existsSync(join(home, 'data', 'member-health')), false);
  assert.equal('cooldowns' in read(home, 'data', 'recovery', 'pending.json'), false);

  const handoff = join(home, 'topics', old.topic, 'handoff');
  assert.equal(readFileSync(join(handoff, 'ann.md'), 'utf8'), 'MY OWN\n');
  assert.equal(existsSync(join(handoff, 'bob.md')), false);

  const [backup] = readdirSync(join(home, 'backups'));
  const kept = tree(join(home, 'backups', backup!));
  assert.ok(kept['home/hostlet.db'], 'the database changed, so it was copied first');
  assert.equal(kept[`topics/${old.topic}/channel.jsonl`], tree(join(old.home, 'topics'))[`${old.topic}/channel.jsonl`]);

  const converted = contents(home);
  assert.equal(converted.version, SCHEMA_VERSION);
  assert.deepEqual(pendingMigrations(roots(home)), []);
  migrate(roots(home));
  assert.deepEqual(contents(home), converted, 'a second run finds nothing');

  const host = await testHost(home);
  t.after(() => host.close());
  const { runtime } = host.host;
  assert.deepEqual(host.host.problems, []);
  const message = (id: string) => host.messages.stored(id, { includeDeleted: true })!;
  assert.deepEqual([message(old.shadow).visibility, message(old.shadowReply).visibility], [[old.bob], [old.bob]]);
  assert.equal(message(old.seal).deletedBy, 'handoff');
  for (const id of [old.pending, old.answered]) {
    const [part] = message(id).parts;
    assert.deepEqual(part?.type === 'card' && [part.by, part.to], [old.ann, ['owner']]);
  }
  for (const { trace } of host.a2a.turns(old.topic)) assert.ok(Array.isArray(trace?.delivered) && trace.delivered.length, 'a turn names what it was given');
  assert.deepEqual(runtime.get('notes').list({ topicId: null } as never).map((note: { text: string }) => note.text), ['OLD GLOBAL NOTE']);
  assert.equal(existsSync(join(home, 'data', 'plans', 'patrol.json')), false);
  // Closed before the host removes the directory: Windows does not delete an open file.
  const observations = new DatabaseSync(join(home, 'data', 'model-profiles', 'observations.sqlite'), { readOnly: true });
  try { assert.equal((observations.prepare("SELECT count(*) AS n FROM observations WHERE id = 'turn:1'").get() as { n: number }).n, 1); } finally { observations.close(); }
  assert.ok(host.topics.all().some(({ plugin, view }) => plugin === 'model-profiles' && view?.main === 'model-profiles.board'));
});

test('an error at any step puts the database and every file back', () => {
  const before = contents(old.home);
  const boom = () => { throw new Error('BOOM'); };
  const activeSteps = [...v1Steps, v2Steps[0]!];
  for (let at = 0; at < activeSteps.length; at++) {
    const whole = activeSteps.slice(0, at + 1);
    // Once after the step, and once between its files and its rows.
    for (const failing of [[...whole, () => ({ what: 'boom', files: boom })], [...whole.slice(0, -1), (data) => {
      const work = activeSteps[at]!(data);
      return work && { ...work, files(files) { work.files?.(files); boom(); } };
    }]] as Step[][]) {
      const home = copyOf(`undo-${at}`);
      assert.throws(() => migrate(roots(home), failing), /BOOM.*数据已全部还原/s);
      assert.deepEqual(contents(home), before, `step ${at}`);
      assert.equal(existsSync(join(home, 'backups')), false, 'nothing is left to need a backup for');
      rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    }
  }
});

test('a run cut off anywhere goes on from what it finds, to the same end', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const whole = copyOf('whole');
  migrate(roots(whole));
  const wanted = contents(whole);
  for (let at = 0; at < steps.length; at++) {
    const home = copyOf(`cut-${at}`);
    // The files of the steps so far are written, their rows never committed, and nobody undid anything.
    const files = new FileChanges(roots(home), 'cut-off');
    for (const step of steps.slice(0, at + 1)) withDb(home, (db) => step({ ...roots(home), db })?.files?.(files));
    migrate(roots(home));
    assert.deepEqual(contents(home), wanted, `cut off after step ${at}`);
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('--check names what is waiting and leaves every byte, with a clean and with an unfinished log', () => {
  const run = (home: string) => spawnSync(process.execPath, ['--conditions=source', join(root, 'src/main.ts'), '--home', home, '--check'],
    { encoding: 'utf8', env: { ...process.env, HOSTLET_PORT: '0', HOSTLET_LISTEN: '', HOSTLET_TOPICS_DIR: '' } });
  const clean = copyOf('check');
  // What a host that was killed leaves: the last changes are only in the log.
  const killed = copyOf('check-log');
  const live = new DatabaseSync(join(killed, 'hostlet.db'));
  live.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE only_in_the_log (x);');
  const image = testDirectory('migrate-image-');
  cpSync(killed, image, { recursive: true, filter: (path) => !path.endsWith('-shm') });
  live.close();
  assert.ok(lstatSync(join(image, 'hostlet.db-wal')).size > 0);
  for (const home of [clean, image]) {
    const before = tree(home);
    const { status, stdout } = run(home);
    assert.equal(status, 0, stdout);
    assert.equal(stdout.match(/^- /gm)?.length, v1Steps.length + 1, stdout);
    assert.deepEqual(tree(home), before);
    assert.equal(existsSync(join(home, '.hostlet.lock')), false);
  }
});

test('--check does not claim a directory for this version: an older host may go on using it', () => {
  const home = testDirectory('migrate-empty-');
  const start = (...more: string[]) => spawnSync(process.execPath, ['--conditions=source', '-e',
    `import(${JSON.stringify(pathToFileURL(join(root, 'src/main.ts')).href)}).then(async ({ startHost }) => { const host = await startHost(${JSON.stringify(['--home', home, ...more])}); await host.stop(); process.exit(0); })`],
    { encoding: 'utf8', env: { ...process.env, HOSTLET_PORT: '0', HOSTLET_LISTEN: '', HOSTLET_TOPICS_DIR: '' } });
  assert.equal(start('--check').status, 0);
  assert.equal(versionOf(home), 0);
  assert.equal(start().status, 0);
  assert.equal(versionOf(home), SCHEMA_VERSION);
  assert.equal(existsSync(join(home, 'backups')), false);
});

test('data of a newer host is refused, and so is data an older host still has open', () => {
  const newer = copyOf('newer');
  withDb(newer, (db) => db.exec('PRAGMA user_version = 99'));
  const before = tree(newer, isDatabase);
  assert.throws(() => pendingMigrations(roots(newer)), /version 99.*backups\//s);
  assert.throws(() => migrate(roots(newer)), /version 99.*backups\//s);
  assert.deepEqual(tree(newer, isDatabase), before);

  const busy = copyOf('busy');
  const running = new DatabaseSync(join(busy, 'hostlet.db'));
  try {
    running.exec('PRAGMA journal_mode = WAL');
    running.prepare('SELECT count(*) FROM messages').get();
    assert.throws(() => migrate(roots(busy)), /Stop the old hostlet/);
  } finally { running.close(); }
  assert.deepEqual(contents(busy), contents(old.home));
});

test('what an older host kept beside the code wins over a file of the same name, which goes to the backup', () => {
  const home = copyOf('conflict');
  save(join(home, 'data', 'schedule', 'settings.json'), { runKeepDays: 99 });
  save(join(home, 'data', 'schedule', 'other.json'), { stays: true });
  migrate(roots(home));
  assert.deepEqual(read(home, 'data', 'schedule', 'settings.json'), { runKeepDays: 12 });
  assert.deepEqual(read(home, 'data', 'schedule', 'other.json'), { stays: true });
  const [backup] = readdirSync(join(home, 'backups'));
  assert.deepEqual(read(home, 'backups', backup!, 'home', 'data', 'schedule', 'settings.json'), { runKeepDays: 99 });
});

test('what a newer host has written since is not replaced by what an earlier upgrade left behind', () => {
  const home = copyOf('skipped');
  // This one went through alpha.8 without the scripts of the time: new notes, a rebuilt index, new observations, an engine chosen.
  save(join(home, 'data', 'fts-tree', 'index', 'index.db'), 'current index');
  save(join(home, 'notes.jsonl'), '{"id":"note_new","text":"NEW","version":1}\n{"id":"note_old","text":"EDITED SINCE","version":2}\n');
  save(join(home, 'plugins', 'ops', 'settings.json'), { waitMinutes: 3 });
  save(join(home, 'settings.json'), { 'plugins.disabled': ['fts-tree'] });
  save(join(home, 'plugins.json'), { installed: [...read(home, 'plugins.json').installed, { id: 'memory-atlas', version: null, source: { kind: 'local-directory', path: '/x' }, installedAt: 1, updatedAt: 1 }] });
  const db = new DatabaseSync(join(home, 'data', 'model-profiles', 'observations.sqlite'));
  db.exec("CREATE TABLE observations (id TEXT PRIMARY KEY, source TEXT NOT NULL, at INTEGER NOT NULL, model TEXT, client TEXT, data TEXT NOT NULL); INSERT INTO observations VALUES ('turn:2', 'turn', 9, NULL, NULL, '{}')");
  db.close();
  migrate(roots(home));

  assert.equal(readFileSync(join(home, 'data', 'fts-tree', 'index', 'index.db'), 'utf8'), 'current index');
  assert.equal(readFileSync(join(home, 'plugins', 'memory', 'engines', 'fts-tree', 'index.db'), 'utf8'), 'old index', 'left where it was');
  const texts = readFileSync(join(home, 'notes.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line).text);
  assert.deepEqual(texts, ['OLD GLOBAL NOTE', 'NEW', 'EDITED SINCE'], 'the last line of a note is its current version');
  assert.deepEqual(read(home, 'data', 'ops', 'settings.json'), { waitMinutes: 3 });
  assert.deepEqual(read(home, 'settings.json')['plugins.disabled'], ['fts-tree'], 'the engine chosen since stays');
  const merged = new DatabaseSync(join(home, 'data', 'model-profiles', 'observations.sqlite'), { readOnly: true });
  try { assert.deepEqual(merged.prepare('SELECT id FROM observations ORDER BY id').all().map((row) => row.id), ['turn:1', 'turn:2']); } finally { merged.close(); }
});

test('a database of a plugin that a step replaces is put back with its log, as a killed host left it', () => {
  const home = copyOf('plugin-log');
  const dir = join(home, 'data', 'model-profiles'), target = join(dir, 'observations.sqlite');
  const image = testDirectory('migrate-plugin-log-');
  const live = new DatabaseSync(join(image, 'observations.sqlite'));
  live.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE observations (id TEXT PRIMARY KEY, source TEXT NOT NULL, at INTEGER NOT NULL, model TEXT, client TEXT, data TEXT NOT NULL);
    INSERT INTO observations VALUES ('turn:9', 'turn', 9, NULL, NULL, '{}');`);
  // A connection holds a lock on its -shm that Windows enforces, so only the database and its log are copied while
  // it is open. The shared memory beside them is rebuilt by whoever opens them; any content stands for it here.
  for (const suffix of ['', '-wal']) cpSync(join(image, `observations.sqlite${suffix}`), `${target}${suffix}`);
  live.close();
  writeFileSync(`${target}-shm`, Buffer.alloc(32_768));
  assert.ok(lstatSync(`${target}-wal`).size > 0);
  const before = tree(dir);
  assert.throws(() => migrate(roots(home), [...steps, () => ({ what: 'boom', files() { throw new Error('BOOM'); } })]), /BOOM.*数据已全部还原/s);
  assert.deepEqual(tree(dir), before);
  assert.equal(existsSync(join(home, 'backups')), false);
  migrate(roots(home));
  const merged = new DatabaseSync(target, { readOnly: true });
  try { assert.deepEqual(merged.prepare('SELECT id FROM observations ORDER BY id').all().map((row) => row.id), ['turn:1', 'turn:9']); } finally { merged.close(); }
});

test('the memory engine of old becomes the one plugin that is on, and memory switched off stays off', () => {
  const disabledAfter = (engine: string, disabled: string[], atlas: boolean) => {
    const home = testDirectory('migrate-engine-');
    save(join(home, 'plugins', 'memory', 'settings.json'), { engine });
    save(join(home, 'settings.json'), { 'plugins.disabled': disabled, 'storage.logKeepDays': 41 });
    save(join(home, 'plugins.json'), { installed: atlas ? [{ id: 'memory-atlas' }] : [] });
    migrate(roots(home));
    assert.equal(read(home, 'settings.json')['storage.logKeepDays'], 41);
    return read(home, 'settings.json')['plugins.disabled'];
  };
  assert.deepEqual(disabledAfter('atlas', ['voice'], true), ['voice', 'fts-tree']);
  assert.deepEqual(disabledAfter('fts-tree', [], true), ['memory-atlas']);
  assert.deepEqual(disabledAfter('atlas', [], false), [], 'an engine that is not installed cannot be the one');
  assert.deepEqual(disabledAfter('fts-tree', ['memory'], true).sort(), ['fts-tree', 'memory-atlas']);
});

test('topics kept outside the data directory are converted there, with their originals in a tree of their own', () => {
  const home = copyOf('outside'), topicsDir = join(testDirectory('migrate-topics-'), 'elsewhere');
  renameSync(join(home, 'topics'), topicsDir);
  const before = tree(topicsDir);
  assert.throws(() => migrate({ root: home, topicsDir }, [...steps, () => ({ what: 'boom', files() { throw new Error('BOOM'); } })]), /BOOM/);
  assert.deepEqual(tree(topicsDir), before);
  migrate({ root: home, topicsDir });
  assert.equal(readFileSync(join(topicsDir, old.topic, 'channel.jsonl'), 'utf8').includes('"shadow"'), false);
  const [backup] = readdirSync(join(home, 'backups'));
  assert.equal(tree(join(home, 'backups', backup!, 'topics'))[`${old.topic}/channel.jsonl`], before[`${old.topic}/channel.jsonl`]);
});

test('files move and come back when code and data lie on different disks', (t: TestContext) => {
  const home = testDirectory('migrate-disks-');
  save(join(home, 'plugins', 'keys', 'keys.json'), [{ id: 'key_1', name: 'KEY', protocol: 'openai' }]);
  save(join(home, 'plugins', 'plans', 'backups', 'v2', 'a.json'), { a: 1 });
  const before = tree(home), rename = fs.renameSync;
  const top = (path: fs.PathLike) => relative(home, String(path)).split(/[\\/]/)[0];
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (top(from) !== top(to)) throw Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' });
    rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.throws(() => migrate(roots(home), [...steps, () => ({ what: 'boom', files() { throw new Error('BOOM'); } })]), /BOOM.*数据已全部还原/s);
  assert.deepEqual(tree(home), before);
  migrate(roots(home));
  assert.deepEqual(read(home, 'data', 'plans', 'backups', 'v2', 'a.json'), { a: 1 });
  assert.deepEqual(readdirSync(join(home, 'plugins')), []);
});

test('v2 migration folds member-health and active external member-relay into recovery without touching the database', () => {
  const home = copyOf('v2-active');
  // Bring to v1 first, then simulate a real v1 host with member-health + active external member-relay.
  migrate(roots(home), v1Steps);
  withDb(home, (db) => db.exec('PRAGMA user_version = 1'));
  rmSync(join(home, 'backups'), { recursive: true, force: true });

  save(join(home, 'data', 'member-health', 'pending.json'), [
    { topicId: old.topic, memberId: old.ann, replyId: old.failed, turnId: 'turn_1', dismissed: true },
  ]);
  save(join(home, 'plugin-members.json'), [
    {
      id: 'member-health',
      identity: { name: '成员异常', handle: 'member-health', color: { primary: '#b55a4a' }, icon: 'alert' },
      receives: false,
      override: { name: '告警机器人', handle: 'member-health', color: { primary: '#123456' } },
    },
  ]);
  const liveBundle = {
    bundle: {
      policies: [{ id: 'agy-live', enabled: true, dryRun: false, when: { path: 'issue.quotaFull', equals: true }, actions: [{ kind: 'notify' }], guard: { memberIds: [old.ann], maxAttemptsPerReply: 1, cooldownSeconds: 60 } }],
      grants: [{ memberId: old.ann, keyId: 'acc_1', workload: 'all', providerPermitted: true, isolationVerified: true }],
    },
    approved: { by: 'owner', at: 123, digest: 'abc' },
  };
  save(join(home, 'data', 'member-relay', 'policies.json'), liveBundle);
  save(join(home, 'data', 'member-relay', 'runs.json'), [
    { at: 1000, kind: 'policy_save', memberId: '-', outcome: 'saved' },
    { at: 2000, kind: 'dryrun', memberId: old.ann, outcome: 'preview' },
  ]);
  // Intentionally omit attempts.json and switches.json (optional files, matching 4170 reality).
  save(join(home, 'plugins', 'member-relay', 'plugin.yaml'), 'pluginId: member-relay\n');
  save(join(home, 'plugins', 'member-relay', 'index.ts'), 'export default () => ({});\n');
  save(join(home, 'plugins.json'), {
    installed: [
      { id: 'sample', version: null, source: { kind: 'local-directory', path: '/nowhere' }, installedAt: 1, updatedAt: 1 },
      { id: 'member-relay', version: '0.2.0', source: { kind: 'local-directory', path: '/tmp/member-relay' }, installedAt: 2, updatedAt: 2 },
    ],
  });
  const topicFile = join(home, 'topics', old.topic, 'topic.json');
  save(topicFile, { ...read(topicFile), view: { main: 'chat', panel: 'member-relay.work' }, caps: { 'member-relay': false, plans: true } });

  // pendingMigrations on v1 slices to v2 only (never re-runs v1 steps).
  assert.equal(pendingMigrations(roots(home)).length, v2Steps.length);

  migrate(roots(home));
  assert.equal(versionOf(home), SCHEMA_VERSION);
  assert.deepEqual(pendingMigrations(roots(home)), []);

  // Pure file migration: no VACUUM database backup created!
  const [backup] = readdirSync(join(home, 'backups'));
  assert.equal(existsSync(join(home, 'backups', backup!, 'home', 'hostlet.db')), false, 'v2 does not modify database rows or VACUUM backup');
  assert.equal(existsSync(join(home, 'backups', backup!, 'home', 'plugins', 'member-relay', 'plugin.yaml')), true, 'external code dir moved to backup');

  // member-health -> recovery/failures.json + override copied without colliding handle.
  assert.equal(existsSync(join(home, 'data', 'member-health')), false);
  assert.deepEqual(read(home, 'data', 'recovery', 'failures.json'), [
    { topicId: old.topic, memberId: old.ann, replyId: old.failed, turnId: 'turn_1', dismissed: true },
  ]);
  const pm = read(home, 'plugin-members.json') as Json[];
  assert.equal(pm.some((one) => one.id === 'member-health'), true, 'historical member-health record stays');
  const recPm = pm.find((one) => one.id === 'recovery')!;
  assert.deepEqual(recPm.override, { name: '告警机器人', color: { primary: '#123456' } }, 'colliding handle stripped, name/color copied');

  // Active member-relay preserves approved bundle, backfills unique run ids once, retires install & topic view.
  assert.equal(existsSync(join(home, 'data', 'member-relay')), false);
  assert.equal(existsSync(join(home, 'plugins', 'member-relay')), false);
  assert.deepEqual(read(home, 'data', 'recovery', 'policies.json'), liveBundle, 'active approved bundle stays byte-intact');
  const runs = read(home, 'data', 'recovery', 'runs.json') as Json[];
  assert.equal(runs.length, 2);
  assert.ok(runs.every((r) => typeof r.id === 'string' && r.id.startsWith('run_m2_')));
  assert.notEqual(runs[0]!.id, runs[1]!.id);
  assert.deepEqual((read(home, 'plugins.json').installed as Json[]).map((p) => p.id), ['sample']);
  assert.deepEqual(read(topicFile).view, { main: 'chat' });
  assert.deepEqual(read(topicFile).caps, { plans: true });
});

test('v2 migration strips approved (fail-closed) when member-relay was disabled or uninstalled, and rolls back cleanly on error', () => {
  for (const mode of ['disabled', 'uninstalled'] as const) {
    const home = testDirectory(`migrate-v2-${mode}-`);
    const liveBundle = {
      bundle: { policies: [{ id: 'p1', enabled: true, dryRun: false, when: { path: 'issue.quotaFull', equals: true }, actions: [{ kind: 'notify' }], guard: { adapters: ['agy'], maxAttemptsPerReply: 1, cooldownSeconds: 60 } }], grants: [] },
      approved: { by: 'owner', at: 123, digest: 'abc' },
    };
    save(join(home, 'data', 'member-relay', 'policies.json'), liveBundle);
    if (mode === 'disabled') {
      save(join(home, 'plugins.json'), { installed: [{ id: 'member-relay', version: '0.2.0' }] });
      save(join(home, 'settings.json'), { 'plugins.disabled': ['voice', 'member-relay'] });
    } else {
      save(join(home, 'plugins.json'), { installed: [] });
    }
    const before = tree(home);
    assert.throws(() => migrate(roots(home), [...v2Steps, () => ({ what: 'boom', files() { throw new Error('BOOM'); } })]), /BOOM.*数据已全部还原/s);
    assert.deepEqual(tree(home), before, `${mode}: full rollback on failure`);

    migrate(roots(home), v2Steps);
    const migrated = read(home, 'data', 'recovery', 'policies.json') as Json;
    assert.equal('approved' in migrated, false, `${mode}: approved stripped so disabled/uninstalled policies fail closed`);
    assert.deepEqual(migrated.bundle, liveBundle.bundle, `${mode}: policy definitions preserved for owner review`);
    if (mode === 'disabled') {
      assert.deepEqual(read(home, 'settings.json')['plugins.disabled'], ['voice']);
    }
  }
});

test('v4 migration moves per-member personas into members.json, preserves raw text and rules.md, handles interruptions and conflicts, and rolls back cleanly', () => {
  const home = copyOf('v4-personas');
  // Bring fixture to v3 first to mirror live upgrade from v3 -> v4.
  migrate(roots(home), [...v1Steps, ...v2Steps]);
  withDb(home, (db) => db.exec('PRAGMA user_version = 3'));
  rmSync(join(home, 'backups'), { recursive: true, force: true });

  const rulesText = '# Shared Rules\n\n- Keep rules.md intact.\n';
  const unrelatedText = 'User notes kept untouched.\n';
  const annText = '  Role: Builder\r\nStyle: Direct\r\n';
  const disabledText = 'Disabled member persona stays migrated.\n';
  const unicodeText = 'Unicode handle persona.\n';
  const interruptedSame = 'Already written before crash.\n';
  const conflictConfig = 'Config version wins? No, keep both.\n';
  const conflictFile = 'Different file copy kept.\n';

  save(join(home, 'members.json'), [
    { id: 'mem_ann', kind: 'agent', name: 'Ann', handle: 'ann', adapter: 'echo', options: {}, enabled: true },
    { id: 'mem_off', kind: 'agent', name: 'Off', handle: 'off', adapter: 'echo', options: {}, enabled: false },
    { id: 'mem_empty', kind: 'agent', name: 'Empty', handle: 'empty', adapter: 'echo', options: {}, enabled: true },
    { id: 'mem_uni', kind: 'agent', name: '小墨', handle: '小墨', adapter: 'echo', options: {}, enabled: true },
    { id: 'mem_same', kind: 'agent', name: 'Same', handle: 'same', adapter: 'echo', options: {}, enabled: true, prompt: interruptedSame },
    { id: 'mem_conflict', kind: 'agent', name: 'Conflict', handle: 'conflict', adapter: 'echo', options: {}, enabled: true, prompt: conflictConfig },
    { id: 'mem_rules', kind: 'agent', name: 'Rules', handle: 'Rules', adapter: 'echo', options: {}, enabled: true },
    { id: 'mem_escape', kind: 'agent', name: 'Escape', handle: '../rules', adapter: 'echo', options: {}, enabled: true },
  ]);
  save(join(home, 'prompts', 'rules.md'), rulesText);
  save(join(home, 'prompts', 'unrelated.md'), unrelatedText);
  save(join(home, 'prompts', 'ann.md'), annText);
  save(join(home, 'prompts', 'off.md'), disabledText);
  save(join(home, 'prompts', 'empty.md'), '  \r\n\t ');
  save(join(home, 'prompts', '小墨.md'), unicodeText);
  save(join(home, 'prompts', 'same.md'), interruptedSame);
  save(join(home, 'prompts', 'conflict.md'), conflictFile);

  // pendingMigrations on v3 slices to v4 only and leaves files untouched.
  const before = tree(home);
  assert.equal(pendingMigrations(roots(home)).length, v4Steps.length);
  assert.deepEqual(tree(home), before);

  // Failure mid-migration restores members.json and every removed prompt file atomically.
  assert.throws(
    () => migrate(roots(home), [...v4Steps, () => ({ what: 'boom', files() { throw new Error('BOOM'); } })]),
    /BOOM.*数据已全部还原/s,
  );
  assert.deepEqual(tree(home), before);
  assert.equal(versionOf(home), 3);

  // Full upgrade v3 -> v4 (pure file step: no VACUUM database backup).
  migrate(roots(home));
  assert.equal(versionOf(home), SCHEMA_VERSION);
  assert.deepEqual(pendingMigrations(roots(home)), []);

  const [backup] = readdirSync(join(home, 'backups'));
  assert.equal(existsSync(join(home, 'backups', backup!, 'home', 'hostlet.db')), false, 'v4 does not copy hostlet.db');
  assert.equal(readFileSync(join(home, 'backups', backup!, 'home', 'prompts', 'ann.md'), 'utf8'), annText);
  assert.equal(readFileSync(join(home, 'backups', backup!, 'home', 'prompts', 'same.md'), 'utf8'), interruptedSame);

  const migrated = read(home, 'members.json') as Json[];
  const byId = new Map(migrated.map((m) => [m.id, m]));
  assert.equal(byId.get('mem_ann')!.prompt, annText, 'raw CRLF and spacing preserved byte-for-byte');
  assert.equal(byId.get('mem_off')!.prompt, disabledText, 'disabled agent persona migrated');
  assert.equal('prompt' in byId.get('mem_empty')!, false, 'whitespace-only persona file omitted from config');
  assert.equal(byId.get('mem_uni')!.prompt, unicodeText, 'Unicode handle persona migrated');
  assert.equal(byId.get('mem_same')!.prompt, interruptedSame, 'interrupted identical persona kept');
  assert.equal(byId.get('mem_conflict')!.prompt, conflictConfig, 'conflicting config prompt preserved');
  assert.equal('prompt' in byId.get('mem_rules')!, false, 'case-folded rules handle never reads rules.md');
  assert.equal('prompt' in byId.get('mem_escape')!, false, 'path traversal handle rejected');

  // Migrated, empty, and interrupted-identical files are retired; rules.md, unrelated.md, and conflict.md stay intact.
  assert.equal(existsSync(join(home, 'prompts', 'ann.md')), false);
  assert.equal(existsSync(join(home, 'prompts', 'off.md')), false);
  assert.equal(existsSync(join(home, 'prompts', 'empty.md')), false);
  assert.equal(existsSync(join(home, 'prompts', '小墨.md')), false);
  assert.equal(existsSync(join(home, 'prompts', 'same.md')), false, 'interrupted identical file retired');
  assert.equal(readFileSync(join(home, 'prompts', 'rules.md'), 'utf8'), rulesText);
  assert.equal(readFileSync(join(home, 'prompts', 'unrelated.md'), 'utf8'), unrelatedText);
  assert.equal(readFileSync(join(home, 'prompts', 'conflict.md'), 'utf8'), conflictFile, 'conflicting file preserved');

  // Re-running v4 step explicitly is a clean no-op (only conflict.md remains and stays untouched).
  assert.deepEqual(pendingMigrations(roots(home), v4Steps), []);
});

test('v4 migration resolves filesystem-equivalent filenames (case-folded and NFD Unicode) with actual spelling backup/retirement and skips symlinks', () => {
  const home = copyOf('v4-fs-equiv');
  migrate(roots(home), [...v1Steps, ...v2Steps]);
  withDb(home, (db) => db.exec('PRAGMA user_version = 3'));
  rmSync(join(home, 'backups'), { recursive: true, force: true });

  const annMixedText = 'Mixed-case Ann persona\n';
  const cafeNfdText = 'Decomposed NFD cafe persona\n';
  const rulesText = '# Shared Rules\n';
  const nfcHandle = 'caf\u00e9';
  const nfdFilename = 'cafe\u0301.md';
  const outsideFile = join(home, 'outside-secret.md');
  save(outsideFile, 'do not follow symlink\n');

  save(join(home, 'members.json'), [
    { id: 'mem_ann', kind: 'agent', name: 'Ann', handle: 'ann', adapter: 'echo', options: {}, enabled: true },
    { id: 'mem_cafe', kind: 'agent', name: 'Cafe', handle: nfcHandle, adapter: 'echo', options: {}, enabled: true },
    { id: 'mem_link', kind: 'agent', name: 'Link', handle: 'linked', adapter: 'echo', options: {}, enabled: true },
  ]);
  save(join(home, 'prompts', 'rules.md'), rulesText);
  save(join(home, 'prompts', 'Ann.MD'), annMixedText);
  save(join(home, 'prompts', nfdFilename), cafeNfdText);
  fs.symlinkSync(outsideFile, join(home, 'prompts', 'linked.md'));

  // Determine which filenames this host OS filesystem actually resolves via the legacy lookup path.
  const resolvesMixed = existsSync(join(home, 'prompts', 'ann.md'));
  const resolvesNfd = existsSync(join(home, 'prompts', `${nfcHandle}.md`));
  const before = tree(home);

  if (resolvesMixed || resolvesNfd) {
    assert.throws(
      () => migrate(roots(home), [...v4Steps, () => ({ what: 'boom', files() { throw new Error('BOOM'); } })]),
      /BOOM.*数据已全部还原/s,
    );
    assert.deepEqual(tree(home), before, 'rollback restores actual on-disk filenames');
  }

  migrate(roots(home));
  assert.equal(versionOf(home), SCHEMA_VERSION);
  assert.deepEqual(pendingMigrations(roots(home)), []);

  const migrated = read(home, 'members.json') as Json[];
  const byId = new Map(migrated.map((m) => [m.id, m]));
  const remaining = readdirSync(join(home, 'prompts'));

  // Symlink is never migrated or removed, and rules.md stays intact.
  assert.equal('prompt' in byId.get('mem_link')!, false);
  assert.equal(lstatSync(join(home, 'prompts', 'linked.md')).isSymbolicLink(), true);
  assert.equal(readFileSync(join(home, 'prompts', 'rules.md'), 'utf8'), rulesText);

  if (resolvesMixed) {
    assert.equal(byId.get('mem_ann')!.prompt, annMixedText);
    assert.equal(remaining.some((name) => name.toLowerCase() === 'ann.md'), false);
    const [backup] = readdirSync(join(home, 'backups'));
    const backupNames = readdirSync(join(home, 'backups', backup!, 'home', 'prompts'));
    assert.ok(backupNames.includes('Ann.MD'), `backup should keep exact on-disk name Ann.MD, got: ${backupNames.join(', ')}`);
  }
  if (resolvesNfd) {
    assert.equal(byId.get('mem_cafe')!.prompt, cafeNfdText);
    assert.equal(remaining.some((name) => name.normalize('NFC') === `${nfcHandle}.md`), false);
    const [backup] = readdirSync(join(home, 'backups'));
    const backupNames = readdirSync(join(home, 'backups', backup!, 'home', 'prompts'));
    assert.ok(backupNames.includes(nfdFilename), `backup should keep exact on-disk NFD name, got: ${backupNames.join(', ')}`);
  }
});

test('v6 migration backfills exact known built-in notice groups from v5, keeps migrated personas and private topic options untouched, preserves multi-receipts/existing/unknown items, and leaves DB untouched', () => {
  const home = copyOf('v6-from-v5');
  migrate(roots(home), [...v1Steps, ...v2Steps]);
  withDb(home, (db) => db.exec('PRAGMA user_version = 5'));
  rmSync(join(home, 'backups'), { recursive: true, force: true });

  // Simulate an already-v5 directory with migrated v4 member personas and private v5 topic options.
  const rulesText = '# Shared Rules\nKeep intact during v6.\n';
  const migratedPersona = 'Role: Reviewer\nStay untouched during v6.\n';
  save(join(home, 'prompts', 'rules.md'), rulesText);
  const membersBefore = [
    { id: old.ann, kind: 'agent', name: 'Ann', handle: 'ann', adapter: 'echo', options: {}, enabled: true, prompt: migratedPersona },
    { id: old.bob, kind: 'agent', name: 'Bob', handle: 'bob', adapter: 'echo', options: {}, enabled: true },
  ];
  save(join(home, 'members.json'), membersBefore);

  const topicFile = join(home, 'topics', old.topic, 'topic.json');
  const topicBefore = {
    ...read(topicFile),
    options: { sample: { mode: 'strict', retries: 2 } },
    optionVersions: { sample: 3 },
  };
  save(topicFile, topicBefore);

  const existingGroup = { key: 'client-update', title: '客户端更新', titleI18n: { key: 'host.notice.groups.clientUpdate' } };
  save(join(home, 'data', 'notices', 'notices.json'), [
    { id: 'n_wait', key: 'restart.waiting', from: { kind: 'member', id: 'ops' }, text: 'waiting', at: 1 },
    { id: 'n_done_1', from: { kind: 'member', id: 'ops' }, text: '宿主重启好了 1', i18n: { join: [{ key: 'host.notice.restart.doneTook', args: { wait: '0s', restart: '5s' } }, 'ok'], sep: '\n' }, at: 2 },
    { id: 'n_done_2', from: { kind: 'member', id: 'ops' }, text: '宿主重启好了 2', i18n: { join: [{ key: 'host.notice.restart.doneTook', args: { wait: '0s', restart: '6s' } }], sep: '\n' }, at: 3 },
    { id: 'n_cancel', from: { kind: 'member', id: 'ops' }, text: '重启被取消了', i18n: { key: 'host.notice.restart.canceled' }, at: 4 },
    { id: 'n_relay_bound', key: 'recovery-relay-bound:msg_1', from: { kind: 'system', id: 'recovery' }, text: 'bound', at: 5 },
    { id: 'n_relay_limit', key: 'recovery-relay-limit:msg_2', from: { kind: 'system', id: 'recovery' }, text: 'limit', at: 6 },
    { id: 'n_relay', key: 'recovery-relay:msg_3', from: { kind: 'system', id: 'recovery' }, text: 'notify', at: 7 },
    { id: 'n_outage', key: 'recovery.outage', from: { kind: 'system', id: 'recovery' }, text: 'outage', at: 8 },
    { id: 'n_sig', key: 'signals:top_1', from: { kind: 'member', id: 'signals' }, text: 'sig', at: 9 },
    { id: 'n_sched', key: 'schedule:task_1', from: { kind: 'member', id: 'schedule' }, text: 'sched', at: 10 },
    { id: 'n_tree', key: 'tree:top_1', from: { kind: 'member', id: old.ann }, text: 'tree', at: 11 },
    { id: 'n_rules', key: 'host-api.rules', from: { kind: 'member', id: 'approval' }, text: 'rules', at: 12 },
    { id: 'n_blocked', key: 'host-api:blocked:msg_4', from: { kind: 'member', id: 'approval' }, text: 'blocked', at: 13 },
    { id: 'n_consent', key: 'approval.consent:msg_5', from: { kind: 'member', id: 'approval' }, text: 'consent', at: 14 },
    { id: 'n_storage', key: 'storage:migration:home', from: { kind: 'system', id: 'storage' }, text: 'storage', at: 15 },
    { id: 'n_a2a', key: 'a2a:default-member', from: { kind: 'system', id: 'a2a' }, text: 'a2a', at: 16 },
    { id: 'n_existing', key: 'client-update:kimi', group: existingGroup, from: { kind: 'system', id: 'adapter-kimi' }, text: 'kimi', at: 17 },
    // Unknown/external notices must stay ungrouped even if sender id matches a known or installed plugin name.
    { id: 'n_ext_by_sender', key: 'github:pr:1', from: { kind: 'system', id: 'sample' }, text: 'ext', at: 18 },
    { id: 'n_unknown_ops', from: { kind: 'member', id: 'ops' }, text: 'custom ops note without restart i18n', at: 19 },
  ]);

  const before = tree(home);
  const pending = pendingMigrations(roots(home));
  assert.equal(pending.length, 1);
  assert.match(pending[0]!, /16 条已有通知/);
  assert.deepEqual(tree(home), before, 'pendingMigrations leaves disk untouched');

  migrate(roots(home));
  assert.equal(versionOf(home), SCHEMA_VERSION);
  assert.deepEqual(pendingMigrations(roots(home)), [], 'v6 is idempotent');
  assert.deepEqual(read(home, 'members.json'), membersBefore, 'already-migrated member personas remain untouched');
  assert.equal(readFileSync(join(home, 'prompts', 'rules.md'), 'utf8'), rulesText, 'shared rules.md stays untouched');
  assert.deepEqual(read(topicFile), topicBefore, 'private v5 topic options and optionVersions remain untouched');

  const [backup] = readdirSync(join(home, 'backups'));
  assert.equal(existsSync(join(home, 'backups', backup!, 'home', 'hostlet.db')), false, 'v6 pure file step does not VACUUM DB');

  const after = new Map((read(home, 'data', 'notices', 'notices.json') as Json[]).map((n) => [n.id, n]));
  assert.equal(after.size, 19, 'all receipts including multiple unkeyed restart receipts are preserved');
  for (const id of ['n_wait', 'n_done_1', 'n_done_2', 'n_cancel']) {
    assert.deepEqual(after.get(id)!.group, { key: 'host-restart', title: '宿主重启', titleI18n: { key: 'host.notice.groups.hostRestart' } });
  }
  for (const id of ['n_relay_bound', 'n_relay_limit', 'n_relay', 'n_outage']) {
    assert.deepEqual(after.get(id)!.group, { key: 'source:recovery', title: '异常恢复', titleI18n: { key: 'host.notice.sources.recovery' } });
  }
  assert.deepEqual(after.get('n_sig')!.group, { key: 'source:signals', title: '信号', titleI18n: { key: 'host.notice.sources.signals' } });
  assert.deepEqual(after.get('n_sched')!.group, { key: 'source:schedule', title: '定时任务', titleI18n: { key: 'host.notice.sources.schedule' } });
  assert.deepEqual(after.get('n_tree')!.group, { key: 'tree', title: '主题树整理', titleI18n: { key: 'host.notice.groups.tree' } });
  for (const id of ['n_rules', 'n_blocked', 'n_consent']) {
    assert.deepEqual(after.get(id)!.group, { key: 'approval', title: '审批', titleI18n: { key: 'host.notice.groups.approval' } });
  }
  assert.deepEqual(after.get('n_storage')!.group, { key: 'source:storage', title: '存储空间', titleI18n: { key: 'host.notice.sources.storage' } });
  assert.deepEqual(after.get('n_a2a')!.group, { key: 'source:a2a', title: '对话投递', titleI18n: { key: 'host.notice.sources.a2a' } });
  assert.deepEqual(after.get('n_existing')!.group, existingGroup, 'existing group stays untouched');
  assert.equal(after.get('n_ext_by_sender')!.group, undefined, 'external/unknown key is never guessed from sender or installed plugin');
  assert.equal(after.get('n_unknown_ops')!.group, undefined, 'unkeyed notice without exact restart i18n template stays untouched');
});

test('v0 legacy layout upgrades straight through v1..v5 to v6, normalizing string groups and backfilling ungrouped built-in notices', () => {
  const home = copyOf('v0-to-v6');
  const legacyFile = join(home, 'plugins', 'notices', 'notices.json');
  const existing = read(legacyFile) as Json[];
  save(legacyFile, [
    ...existing,
    { id: 'n_v0_relay', key: 'recovery-relay-bound:msg_legacy', from: { kind: 'system', id: 'recovery' }, text: 'legacy bound', at: 10 },
    { id: 'n_v0_done', from: { kind: 'member', id: 'ops' }, text: '宿主重启好了', i18n: { join: [{ key: 'host.notice.restart.doneTook', args: { wait: '1s', restart: '2s' } }], sep: '\n' }, at: 11 },
    { id: 'n_v0_unknown', key: 'custom:1', from: { kind: 'system', id: 'unknown' }, text: 'leave flat', at: 12 },
  ]);

  const pending = pendingMigrations(roots(home));
  assert.ok(pending.some((step) => /更新 1 条通知的分组格式/.test(step)), 'dry-run includes v1 group normalization');
  assert.ok(pending.some((step) => /为 2 条已有通知补齐默认分组/.test(step)), 'dry-run previews v6 backfill on legacy layout');

  migrate(roots(home));
  assert.equal(versionOf(home), SCHEMA_VERSION);
  assert.equal(existsSync(legacyFile), false, 'v1 moved notices.json to data/notices/');
  const migrated = new Map((read(home, 'data', 'notices', 'notices.json') as Json[]).map((n) => [n.id, n]));
  assert.deepEqual(migrated.get('ntc_group')!.group, {
    key: 'client-update', title: '客户端更新', titleI18n: { key: 'host.notice.groups.clientUpdate' },
    actions: [{ label: 'All', open: 'members' }],
  });
  assert.deepEqual(migrated.get('n_v0_relay')!.group, { key: 'source:recovery', title: '异常恢复', titleI18n: { key: 'host.notice.sources.recovery' } });
  assert.deepEqual(migrated.get('n_v0_done')!.group, { key: 'host-restart', title: '宿主重启', titleI18n: { key: 'host.notice.groups.hostRestart' } });
  assert.equal(migrated.get('n_v0_unknown')!.group, undefined);
  assert.deepEqual(pendingMigrations(roots(home)), []);
});

test('v8 strips legacy topic pinned from topic.json and tree-log.jsonl while keeping mixed log fields and summary logs', async () => {
  const t = await testHost();
  const a = t.topics.create({ title: 'Alpha' });
  const b = t.topics.create({ title: 'Beta' });
  await t.close(true);
  const home = t.home;
  // Downgrade DB version to 7 and seed legacy pinned fields in topic.json and tree-log.jsonl.
  const db = new DatabaseSync(join(home, 'hostlet.db'));
  db.exec('PRAGMA user_version = 7');
  db.close();
  const fileA = join(home, 'topics', a.id, 'topic.json');
  const fileB = join(home, 'topics', b.id, 'topic.json');
  save(fileA, { ...(read(fileA) as Json), pinned: true });
  save(fileB, { ...(read(fileB) as Json), pinned: false });
  const logFile = join(home, 'topics', 'tree-log.jsonl');
  const existingLog = readFileSync(logFile, 'utf8');
  const pinOnly = JSON.stringify({ id: 'chg_pinonly', at: 100, by: 'owner', topicId: a.id, before: { pinned: false }, after: { pinned: true } });
  const mixed = JSON.stringify({ id: 'chg_mixed', at: 101, by: 'owner', topicId: a.id, before: { title: 'OldAlpha', pinned: false }, after: { title: 'Alpha', pinned: true } });
  const summaryEdit = JSON.stringify({ id: 'chg_summary', at: 102, by: 'owner', topicId: a.id, before: {}, after: {} });
  writeFileSync(logFile, `${existingLog}${pinOnly}\n${mixed}\n${summaryEdit}\n`);

  const pending = pendingMigrations(roots(home));
  assert.equal(pending.length, 1);
  assert.match(pending[0]!, /移除 2 个主题的旧 pinned 字段/);
  assert.match(pending[0]!, /保留混合 1 条、丢弃纯置顶 1 条/);

  migrate(roots(home));
  assert.equal(versionOf(home), SCHEMA_VERSION);
  assert.equal(Object.hasOwn(read(fileA) as Json, 'pinned'), false);
  assert.equal(Object.hasOwn(read(fileB) as Json, 'pinned'), false);
  assert.equal(Object.hasOwn(read(fileA) as Json, 'order'), false, 'legacy pinned is discarded without creating order');
  const logLines = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Json);
  assert.equal(logLines.some((l) => l.id === 'chg_pinonly'), false, 'pure pin-only log entry is dropped');
  assert.equal(logLines.some((l) => l.id === 'chg_summary'), true, 'empty summary log entry is preserved');
  const cleanedMixed = logLines.find((l) => l.id === 'chg_mixed')!;
  assert.deepEqual(cleanedMixed.before, { title: 'OldAlpha' });
  assert.deepEqual(cleanedMixed.after, { title: 'Alpha' });
  assert.deepEqual(pendingMigrations(roots(home)), []);

  // Reopen host and undo the cleaned mixed entry: restores title without writing pinned back!
  const reopened = await testHost(home);
  try {
    reopened.topics.undo('chg_mixed');
    assert.equal(reopened.topics.get(a.id)!.title, 'OldAlpha');
    assert.equal(Object.hasOwn(read(fileA) as Json, 'pinned'), false);
  } finally {
    await reopened.close();
  }
});

test('v9 drops legacy unpositioned processing drafts on non-local topics while keeping local open replies', async () => {
  const t = await testHost();
  const local = t.topics.create({ title: 'Local' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const home = t.home;
  const db = t.host.runtime.get('store').db;
  const now = Date.now();
  db.prepare(`INSERT INTO messages (id, topic_id, from_kind, from_id, to_members, reply_to, root, content, status, turn_id, read_ids, created_at)
    VALUES ('msg_remote_draft', 'far:0123456789abcdef/topic/top_far0000001', 'member', ?, '[]', NULL, 'msg_remote_draft', '', 'processing', 'turn_r', '[]', ?)`).run(ann.id, now);
  db.prepare(`INSERT INTO messages (id, topic_id, from_kind, from_id, to_members, reply_to, root, content, status, turn_id, read_ids, created_at)
    VALUES ('msg_local_draft', ?, 'member', ?, '[]', NULL, 'msg_local_draft', '', 'processing', 'turn_l', '[]', ?)`).run(local.id, ann.id, now);
  db.exec('PRAGMA user_version = 8');
  await t.close(true);

  const pending = pendingMigrations(roots(home));
  assert.equal(pending.length, 1);
  assert.match(pending[0]!, /清理 1 条旧版外置主题未落位回复草稿/);

  migrate(roots(home));
  assert.equal(versionOf(home), SCHEMA_VERSION);
  assert.deepEqual(pendingMigrations(roots(home)), []);
  const remaining = withDb(home, (checkDb) => (checkDb.prepare("SELECT id FROM messages WHERE status = 'processing' ORDER BY id").all() as { id: string }[]).map((r) => r.id));
  assert.deepEqual(remaining, ['msg_local_draft']);
});
