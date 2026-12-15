import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { MIGRATION_ACTOR, migrateModelFamilies } from '../scripts/migrate-model-families.ts';
import type { ProfileRecord } from '../src/plugins/model-profiles/types.ts';
import { testDirectory, testHost } from './helpers.ts';

function legacyBookFixture() {
  return {
    schemaVersion: 1,
    updatedAt: 1796218410071,
    sources: { turn: true, mismatch: true, plan: true, member: true, review: true },
    stats: [],
    noModels: false,
    noClients: true,
    models: [
      {
        key: 'claude-opus-5-5',
        kind: 'model',
        family: 'anthropic',
        version: 1,
        updatedAt: 1796114467742,
        updatedBy: 'mem_claude',
        updatedByModel: 'claude-opus-5-5',
        measured: { windowDays: 14, computedAt: 1796218395317 },
        lines: { strengths: [], cautions: [], review: [{ text: 'Claude self', evidence: [], selfDescribed: true }] },
        meta: 'v1 · 12/1/2026',
        summary: 'anthropic · 近14天回合 10/10 · 擅长 0 · 注意 0 · 待复核 1',
        detail: '模型 `claude-opus-5-5` · 系列：anthropic · v1 · 更新于 12/1/2026\n\n### 待复核\n- [自述] Claude self',
      },
      {
        key: 'gpt-6.2-sol',
        kind: 'model',
        family: 'OpenAI',
        version: 2,
        updatedAt: 1796212733675,
        updatedBy: 'mem_ds',
        updatedByModel: 'deepseek-v4.1',
        measured: { windowDays: 14, computedAt: 1796218410069 },
        lines: {
          strengths: [{ text: 'Solid', role: '实现', domain: 'top_core', evidence: ['review:msg_1:highlight:mem_1'] }],
          cautions: [],
          review: [],
        },
        meta: 'v2 · 12/2/2026',
        summary: 'openai · 近14天回合 5/5 · 擅长 1 · 注意 0 · 待复核 0',
        detail: '模型 `gpt-6.2-sol` · 系列：openai · v2 · 更新于 12/2/2026\n\n### 擅长\n- [实现][宿主核心与插件运行时] Solid',
      },
      {
        key: 'fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium',
        kind: 'model',
        family: null,
        version: 1,
        updatedAt: 1796115074333,
        updatedBy: 'mem_pinion',
        updatedByModel: 'fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium',
        measured: { windowDays: 14, computedAt: 1796218394731 },
        lines: { strengths: [], cautions: [], review: [{ text: 'Fusion self', evidence: [], selfDescribed: true }] },
        meta: 'v1 · 12/1/2026',
        summary: '近14天回合 2/2 · 擅长 0 · 注意 0 · 待复核 1',
        detail: '模型 `fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium` · v1 · 更新于 12/1/2026\n\n### 待复核\n- [自述] Fusion self',
      },
      {
        key: 'already-tagged-model',
        kind: 'model',
        family: 'stale-legacy',
        families: ['google'],
        verifiedFamilies: ['google'],
        version: 3,
        updatedAt: 1796210000000,
        updatedBy: 'owner',
        updatedByModel: null,
        measured: { windowDays: 14, computedAt: 1796218394731 },
        lines: { strengths: [], cautions: [], review: [] },
        meta: 'v3 · 12/2/2026',
        summary: 'google · 擅长 0 · 注意 0 · 待复核 0',
        detail: '模型 `already-tagged-model` · 系列：google · v3 · 更新于 12/2/2026',
      },
    ],
    clients: [],
  };
}

test('migrateModelFamilies previews without modifying disk, migrates with backups and history, and is idempotent', () => {
  const root = testDirectory('model-families-migration-');
  const dataDir = join(root, 'topics', 'top_profiles1', 'data');
  mkdirSync(dataDir, { recursive: true });

  const profilesFile = join(dataDir, 'profiles.json');
  const historyFile = join(dataDir, 'profiles.history.jsonl');
  const originalJson = JSON.stringify(legacyBookFixture(), null, 2);
  const originalHistory = `${JSON.stringify({ key: 'claude-opus-5-5', kind: 'model', version: 1, at: 1796114467742, by: 'mem_claude', byModel: 'claude-opus-5-5', lines: { strengths: [], cautions: [], review: [] } })}\n`;
  writeFileSync(profilesFile, originalJson);
  writeFileSync(historyFile, originalHistory);

  // Preview changes nothing on disk.
  const preview = migrateModelFamilies(root, undefined, { now: 1796220000000 });
  assert.ok(preview);
  assert.equal(preview.migratedCount, 2);
  assert.equal(preview.cleanedCount, 2);
  assert.equal(preview.backup, undefined);
  assert.deepEqual(preview.topics[0]!.migrated, [
    { key: 'claude-opus-5-5', family: 'anthropic', version: 2 },
    { key: 'gpt-6.2-sol', family: 'openai', version: 3 },
  ]);
  assert.deepEqual(preview.topics[0]!.cleaned, [
    'fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium',
    'already-tagged-model',
  ]);
  assert.equal(readFileSync(profilesFile, 'utf8'), originalJson);
  assert.equal(readFileSync(historyFile, 'utf8'), originalHistory);
  assert.equal(existsSync(join(root, 'backups')), false);

  // Apply migrates records, backs up original files, appends history entries, and preserves detail bodies.
  const applied = migrateModelFamilies(root, undefined, { apply: true, now: 1796220000000 });
  assert.ok(applied);
  assert.equal(applied.migratedCount, 2);
  assert.equal(applied.cleanedCount, 2);
  assert.ok(applied.backup?.startsWith(join(root, 'backups', 'model-families-migration-')));

  const [backupDir] = readdirSync(join(root, 'backups'));
  assert.equal(readFileSync(join(root, 'backups', backupDir!, 'topics', 'top_profiles1', 'data', 'profiles.json'), 'utf8'), originalJson);
  assert.equal(readFileSync(join(root, 'backups', backupDir!, 'topics', 'top_profiles1', 'data', 'profiles.history.jsonl'), 'utf8'), originalHistory);

  const afterBook = JSON.parse(readFileSync(profilesFile, 'utf8')) as { models: Record<string, unknown>[] };
  for (const record of afterBook.models) {
    assert.equal('family' in record, false, `legacy family key must be stripped on ${String(record.key)}`);
  }

  const claude = afterBook.models.find((m) => m.key === 'claude-opus-5-5')!;
  assert.deepEqual(claude.verifiedFamilies, ['anthropic']);
  assert.deepEqual(claude.families, ['anthropic']);
  assert.equal(claude.version, 2);
  assert.equal(claude.updatedBy, MIGRATION_ACTOR);
  assert.equal(claude.updatedByModel, null);

  const gpt = afterBook.models.find((m) => m.key === 'gpt-6.2-sol')!;
  assert.deepEqual(gpt.verifiedFamilies, ['openai']);
  assert.deepEqual(gpt.families, ['openai']);
  assert.equal(gpt.version, 3);
  assert.match(String(gpt.detail), /系列：openai · v3/, 'detail header updates version');
  assert.match(String(gpt.detail), /\[实现\]\[宿主核心与插件运行时\] Solid/, 'detail body preserves domain title');

  const fusion = afterBook.models.find((m) => m.key === 'fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium')!;
  assert.deepEqual(fusion.families, []);
  assert.equal(fusion.verifiedFamilies, undefined, 'null legacy family stays unverified');
  assert.equal(fusion.version, 1, 'null legacy family cleanup does not bump version');

  const already = afterBook.models.find((m) => m.key === 'already-tagged-model')!;
  assert.deepEqual(already.verifiedFamilies, ['google'], 'existing verifiedFamilies is never overwritten');
  assert.deepEqual(already.families, ['google']);
  assert.equal(already.version, 3);

  const historyLines = readFileSync(historyFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(historyLines.length, 3, '1 original + 2 migration entries');
  assert.equal(historyLines[1]!.key, 'claude-opus-5-5');
  assert.equal(historyLines[1]!.version, 2);
  assert.equal(historyLines[1]!.by, MIGRATION_ACTOR);
  assert.deepEqual(historyLines[1]!.verifiedFamilies, ['anthropic']);
  assert.equal(historyLines[2]!.key, 'gpt-6.2-sol');
  assert.equal(historyLines[2]!.version, 3);
  assert.deepEqual(historyLines[2]!.verifiedFamilies, ['openai']);

  // Second run is a clean no-op.
  assert.equal(migrateModelFamilies(root, undefined, { apply: true, now: 1796220001000 }), undefined);
});

test('migrated profiles.json boots host directly into bootstrapped steady-state with all families active', async (ctx) => {
  const t1 = await testHost();
  const home = t1.home;
  const pluginTopic = t1.topics.list().find((item) => item.plugin === 'model-profiles')!;
  const profilesFile = join(home, 'topics', pluginTopic.id, 'data', 'profiles.json');
  await t1.close(true);

  // Overwrite with legacy profiles.json (4 disjoint families + 1 untagged fusion model).
  mkdirSync(join(home, 'topics', pluginTopic.id, 'data'), { recursive: true });
  writeFileSync(profilesFile, JSON.stringify({
    schemaVersion: 1,
    updatedAt: 1796218410071,
    sources: { turn: true, mismatch: true, plan: false, member: true, review: false },
    stats: [],
    noModels: false,
    noClients: true,
    models: [
      {
        key: 'claude-opus-5-5', kind: 'model', family: 'anthropic', version: 1,
        updatedAt: 1796114467742, updatedBy: 'm1', updatedByModel: 'claude-opus-5-5',
        measured: { windowDays: 14, computedAt: 1796218395317 }, lines: { strengths: [], cautions: [], review: [] },
        meta: 'v1', summary: 'anthropic', detail: '模型 `claude-opus-5-5` · 系列：anthropic · v1',
      },
      {
        key: 'gemini-4-neon', kind: 'model', family: 'google', version: 1,
        updatedAt: 1796114467742, updatedBy: 'm2', updatedByModel: 'gemini-4-neon',
        measured: { windowDays: 14, computedAt: 1796218395317 }, lines: { strengths: [], cautions: [], review: [] },
        meta: 'v1', summary: 'google', detail: '模型 `gemini-4-neon` · 系列：google · v1',
      },
      {
        key: 'gpt-6.2-sol', kind: 'model', family: 'openai', version: 1,
        updatedAt: 1796114467742, updatedBy: 'm3', updatedByModel: 'gpt-6.2-sol',
        measured: { windowDays: 14, computedAt: 1796218395317 }, lines: { strengths: [], cautions: [], review: [] },
        meta: 'v1', summary: 'openai', detail: '模型 `gpt-6.2-sol` · 系列：openai · v1',
      },
      {
        key: 'hostlet/deepseek/deepseek-v4.1-flash-1017', kind: 'model', family: 'deepseek', version: 1,
        updatedAt: 1796114467742, updatedBy: 'm4', updatedByModel: 'hostlet/deepseek/deepseek-v4.1-flash-1017',
        measured: { windowDays: 14, computedAt: 1796218395317 }, lines: { strengths: [], cautions: [], review: [] },
        meta: 'v1', summary: 'deepseek', detail: '模型 `hostlet/deepseek/deepseek-v4.1-flash-1017` · 系列：deepseek · v1',
      },
      {
        key: 'fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium', kind: 'model', family: null, version: 1,
        updatedAt: 1796114467742, updatedBy: 'm5', updatedByModel: 'fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium',
        measured: { windowDays: 14, computedAt: 1796218395317 }, lines: { strengths: [], cautions: [], review: [] },
        meta: 'v1', summary: 'fusion', detail: '模型 `fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium` · v1',
      },
    ],
    clients: [],
  }, null, 2));

  // Run offline migration before restarting host.
  const migrated = migrateModelFamilies(home, undefined, { apply: true });
  assert.ok(migrated);
  assert.equal(migrated.migratedCount, 4);
  assert.equal(migrated.cleanedCount, 1);

  // Restart host against the migrated home directory.
  const t2 = await testHost(home);
  ctx.after(() => t2.close());
  const models = t2.host.runtime.get('models');
  const entry = t2.host.runtime.get('entry');

  assert.deepEqual(models.familiesOf('claude-opus-5-5'), ['anthropic']);
  assert.deepEqual(models.familiesOf('gemini-4-neon'), ['google']);
  assert.deepEqual(models.familiesOf('gpt-6.2-sol'), ['openai']);
  assert.deepEqual(models.familiesOf('hostlet/deepseek/deepseek-v4.1-flash-1017'), ['deepseek']);
  assert.deepEqual(models.familiesOf('fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium'), []);

  const claudeProfile = await entry.invoke('profiles.get', { model: 'claude-opus-5-5' }) as {
    families: string[];
    profile: ProfileRecord;
  };
  assert.deepEqual(claudeProfile.families, ['anthropic']);
  assert.deepEqual(claudeProfile.profile.verifiedFamilies, ['anthropic']);

  const gptProfile = await entry.invoke('profiles.get', { model: 'gpt-6.2-sol' }) as {
    families: string[];
    profile: ProfileRecord;
  };
  assert.deepEqual(gptProfile.families, ['openai']);
  assert.deepEqual(gptProfile.profile.verifiedFamilies, ['openai']);

  // Verify strict bootstrapped mode: two untagged members can only leave pendingFamilies at 0/2 (unlike cold-start).
  const topic = t2.topics.create({ title: 'Steady State Check' });
  const mUnknown1 = t2.members.save({ name: 'Unknown1', handle: 'unknown1', adapter: 'echo' });
  const mUnknown2 = t2.members.save({ name: 'Unknown2', handle: 'unknown2', adapter: 'echo' });
  const db = t2.host.runtime.get('store').db;
  const now = Date.now();
  db.prepare(`INSERT INTO a2a_turns
    (id, topic_id, member_id, status, origin, reply_id, started_at, ended_at, session_id, model, trace, usage)
    VALUES (?, ?, ?, 'completed', 'host', ?, ?, ?, ?, ?, '{"parts":[],"read":[]}', NULL)`).run(
    't_u1', topic.id, mUnknown1.id, 'm_u1', now - 2000, now - 1000, 'sess-u1', 'swe-2-high',
  );
  db.prepare(`INSERT INTO a2a_turns
    (id, topic_id, member_id, status, origin, reply_id, started_at, ended_at, session_id, model, trace, usage)
    VALUES (?, ?, ?, 'completed', 'host', ?, ?, ?, ?, ?, '{"parts":[],"read":[]}', NULL)`).run(
    't_u2', topic.id, mUnknown2.id, 'm_u2', now - 2000, now - 1000, 'sess-u2', 'other-untagged-model',
  );
  const prop1 = await entry.invoke('profiles.write', {
    model: 'fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium',
    baseVersion: 1,
    families: ['anthropic', 'cognition'],
  }, { member: mUnknown1, topicId: topic.id }) as ProfileRecord;
  assert.deepEqual(prop1.families, []);
  assert.equal(prop1.verifiedFamilies, undefined);
  assert.equal(prop1.pendingFamilies?.confirmers.length, 0, 'untagged member does not count as a steady-state confirmer');

  const prop2 = await entry.invoke('profiles.write', {
    model: 'fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium',
    baseVersion: 2,
    families: ['anthropic', 'cognition'],
  }, { member: mUnknown2, topicId: topic.id }) as ProfileRecord;
  assert.deepEqual(prop2.families, []);
  assert.equal(prop2.verifiedFamilies, undefined, 'two untagged members must not activate families in steady-state');
  assert.equal(prop2.pendingFamilies?.confirmers.length, 0);
});
