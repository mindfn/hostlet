import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { migrateArtifacts, rewriteJson, rewriteText } from '../scripts/migrate-artifacts.ts';
import { testDirectory } from './helpers.ts';

test('rewrites addresses, links and topic-relative paths that name the old folder, and nothing else', () => {
  assert.equal(rewriteText('[RFC](res:topic/top_a1/files/rfc.md) [x](files/rfc.md) /Users/me/.hostlet/topics/top_a1/files/a.png'),
    '[RFC](res:topic/top_a1/artifacts/rfc.md) [x](artifacts/rfc.md) /Users/me/.hostlet/topics/top_a1/artifacts/a.png');
  assert.equal(rewriteText('{"resource":\\"res:topic/top_a1/files\\"}'), '{"resource":\\"res:topic/top_a1/artifacts\\"}');
  // API routes, operation names and placeholders are not addresses.
  for (const kept of ['/api/topics/top_a1/files/edit', 'files.retain', 'res:topic/<id>/files/x', '`files/`']) assert.equal(rewriteText(kept), kept);
  assert.equal(rewriteJson('{"files":["files/a.png"],"dir":"0:files","src":"files/view.html"}'),
    '{"files":["artifacts/a.png"],"dir":"0:artifacts","src":"artifacts/view.html"}');
});

test('the offline script previews, then moves every topic to artifacts/ once with a backup', () => {
  const root = testDirectory('artifacts-migration-');
  const topics = join(root, 'topics');
  const one = join(topics, 'top_one1'), two = join(topics, 'top_two2');
  for (const dir of [join(one, 'files', 'docs'), join(two, 'files'), join(two, 'tmp')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(one, 'files', 'docs', 'rfc.md'), 'see [two](res:topic/top_two2/files/plan.md)');
  writeFileSync(join(one, 'files', 'chart.png'), 'files/binary stays');
  writeFileSync(join(one, 'summary.md'), '[RFC](files/docs/rfc.md)');
  writeFileSync(join(one, 'works.json'), '{"pinned":["res:topic/top_one1/files/chart.png"],"files":[]}');
  writeFileSync(join(two, 'view.json'), '{"main":"files","args":{"dir":"0:files"}}');
  writeFileSync(join(two, 'tmp', 'notes.md'), 'res:topic/top_two2/files/plan.md stays in scratch');
  const db = new DatabaseSync(join(root, 'hostlet.db'));
  db.exec('CREATE TABLE messages (id TEXT PRIMARY KEY, content TEXT, parts TEXT)');
  db.prepare('INSERT INTO messages VALUES (?, ?, ?)').run('m1', 'open res:topic/top_one1/files/chart.png', '[{"type":"image","path":"files/chart.png"}]');
  db.prepare('INSERT INTO messages VALUES (?, ?, ?)').run('m2', 'nothing to do', '[]');
  db.close();

  writeFileSync(join(one, 'handoff.md'), '');
  mkdirSync(join(one, 'handoff'));
  writeFileSync(join(one, 'handoff', 'ann.md'), 'continue in [rfc](res:topic/top_one1/files/docs/rfc.md)');
  // A preview changes nothing.
  assert.deepEqual(migrateArtifacts(root), { topics: 2, files: 5, rows: 1 });
  assert.ok(existsSync(join(one, 'files')) && !existsSync(join(root, 'backups')));
  const { backup: kept, ...counts } = migrateArtifacts(root, undefined, { apply: true })!;
  assert.deepEqual(counts, { topics: 2, files: 5, rows: 1 });
  assert.ok(kept?.startsWith(join(root, 'backups')));
  assert.equal(readFileSync(join(one, 'handoff', 'ann.md'), 'utf8'), 'continue in [rfc](res:topic/top_one1/artifacts/docs/rfc.md)');
  assert.ok(!existsSync(join(one, 'files')) && existsSync(join(one, 'artifacts', 'docs', 'rfc.md')) && existsSync(join(two, 'artifacts')));
  assert.equal(readFileSync(join(one, 'artifacts', 'docs', 'rfc.md'), 'utf8'), 'see [two](res:topic/top_two2/artifacts/plan.md)');
  assert.equal(readFileSync(join(one, 'artifacts', 'chart.png'), 'utf8'), 'files/binary stays');
  assert.equal(readFileSync(join(one, 'summary.md'), 'utf8'), '[RFC](artifacts/docs/rfc.md)');
  assert.equal(readFileSync(join(one, 'works.json'), 'utf8'), '{"pinned":["res:topic/top_one1/artifacts/chart.png"],"files":[]}');
  assert.equal(readFileSync(join(two, 'view.json'), 'utf8'), '{"main":"files","args":{"dir":"0:artifacts"}}', 'a view name is not a folder');
  assert.equal(readFileSync(join(two, 'tmp', 'notes.md'), 'utf8'), 'res:topic/top_two2/files/plan.md stays in scratch');
  const after = new DatabaseSync(join(root, 'hostlet.db'), { readOnly: true });
  assert.deepEqual({ ...after.prepare("SELECT content, parts FROM messages WHERE id = 'm1'").get() },
    { content: 'open res:topic/top_one1/artifacts/chart.png', parts: '[{"type":"image","path":"artifacts/chart.png"}]' });
  after.close();
  const [backup] = readdirSync(join(root, 'backups'));
  assert.ok(existsSync(join(root, 'backups', backup!, 'hostlet.db')));
  assert.equal(readFileSync(join(root, 'backups', backup!, 'topics', 'top_one1', 'summary.md'), 'utf8'), '[RFC](files/docs/rfc.md)');
  assert.equal(migrateArtifacts(root, undefined, { apply: true }), undefined, 'a second run finds nothing to move');
});
