import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { OWNER_ID } from '../src/core/members.ts';
import type { Adapter, Member } from '../src/core/types.ts';
import type { Ctx, Plugin } from '../src/runtime/runtime.ts';
import type { ReviewRecord, ReviewService } from '../src/sdk/contracts.ts';
import { extractReviewObservations, listAllReviews } from '../src/plugins/model-profiles/review-source.ts';
import { actionableEvidenceForModel, computeMeasured, demoteExpiredLines, validateFamilyTagUpdate, validateProfileWrite } from '../src/plugins/model-profiles/rules.ts';
import type { Observation, ProfileRecord, ProfilesBook } from '../src/plugins/model-profiles/types.ts';
import { ProfilesStore, renderProfileCaption, renderProfileCard, renderProfileDetail, renderProfilePending } from '../src/plugins/model-profiles/storage.ts';
import { migrateObservationsIndex } from '../scripts/migrate-model-profiles-observations.ts';
import { migrateProfilesBook } from '../scripts/migrate-model-profiles-book.ts';
import { mention, testDirectory, testHost, until, writePluginSettings } from './helpers.ts';

type Host = Awaited<ReturnType<typeof testHost>>;
const fakeModelScript = fileURLToPath(new URL('./fake-turn-model.ts', import.meta.url));
const fakeCmd = (protocol: string, scenario = 'default') => `"${process.execPath}" "${fakeModelScript}" ${protocol} ${scenario}`;

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

function seedTurn(
  t: Host,
  opts: {
    id: string;
    topicId: string;
    memberId: string;
    replyId: string;
    model: string | null;
    status?: 'completed' | 'failed' | 'canceled';
    startedAt: number;
    endedAt: number;
    client?: string;
    failure?: 'session';
    modelMismatch?: string;
  },
) {
  const db = t.host.runtime.get('store').db;
  const trace = {
    parts: [],
    read: [],
    ...(opts.failure ? { failure: opts.failure } : {}),
    ...(opts.modelMismatch ? { modelMismatch: opts.modelMismatch } : {}),
  };
  db.prepare(`INSERT INTO a2a_turns
    (id, topic_id, member_id, status, origin, reply_id, started_at, ended_at, session_id, model, trace, usage)
    VALUES (?, ?, ?, ?, 'host', ?, ?, ?, ?, ?, ?, NULL)`).run(
    opts.id, opts.topicId, opts.memberId, opts.status ?? 'completed', opts.replyId,
    opts.startedAt, opts.endedAt, 'sess-' + opts.memberId, opts.model, JSON.stringify(trace),
  );
  if (opts.client) {
    db.prepare('INSERT INTO a2a_turn_clients (turn_id, client) VALUES (?, ?)').run(opts.id, opts.client);
  }
}

test('model families come solely from verified runtime profile tags with no hardcoded prefix table or retired settings', async () => {
  const home = testDirectory('model-family-');
  writePluginSettings(home, 'models', { families: [{ match: 'sample', family: 'sample-maker' }] });
  const t = await testHost(home);
  try {
    const models = t.host.runtime.get('models');
    const entry = t.host.runtime.get('entry');
    // Without runtime tags, no model is recognized by hardcoded prefixes or retired settings.
    assert.deepEqual(models.familiesOf('gpt-6.2-sol'), []);
    assert.deepEqual(models.familiesOf('claude-opus-5-5'), []);
    assert.deepEqual(models.familiesOf('gemini-4-neon'), []);
    assert.deepEqual(models.familiesOf('kimi-code/k3.1-pro'), []);
    assert.deepEqual(models.familiesOf('unknown-custom-model'), []);
    assert.deepEqual(models.familiesOf('sample-v2'), []);
    assert.deepEqual(models.familiesOf(null), []);

    assert.equal(t.config.hasVisibleConfig('plugin:models'), false);
    assert.deepEqual(t.config.project('plugin:models').groups, []);
    const retired = await fetch(t.host.url + '/api/config', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'plugin:models', updates: { families: [] } }),
    });
    assert.equal(retired.status, 400);
    assert.match(await retired.text(), /没有声明配置项 plugin:models\.families/);

    // Registering a resolver (or tagging via profiles.write) populates familiesOf cleanly and disposes on remove.
    const dispose = t.registerFamilyResolver((m) => (m === 'sample-v2' ? ['sample-maker'] : undefined));
    assert.deepEqual(models.familiesOf('sample-v2'), ['sample-maker']);
    dispose();
    assert.deepEqual(models.familiesOf('sample-v2'), []);

    await entry.invoke('profiles.write', { model: 'gpt-6.2-sol', baseVersion: 0, families: ['openai'] });
    await entry.invoke('profiles.write', { model: 'claude-sonnet-4', baseVersion: 0, families: ['anthropic'] });

    const topic = t.topics.create({ title: 'Models Query' });
    const agent = t.members.save({ name: 'Sol', handle: 'sol', adapter: 'echo', options: { model: 'alias-not-used' } });
    const unconfigured = t.members.save({ name: 'Bare', handle: 'bare', adapter: 'echo' });
    // Before any turn, memberModel is null (never falls back to configured options.model),
    // while effectiveModel uses configured options.model when no turn model is reported yet.
    assert.equal(models.memberModel(agent.id), null);
    assert.equal(models.effectiveModel(agent.id), 'alias-not-used');
    assert.equal(models.effectiveModel(agent.id, 'turn_missing'), 'alias-not-used');
    assert.equal(models.effectiveModel(unconfigured.id), null);

    const now = Date.now();
    seedTurn(t, {
      id: 'turn_m1', topicId: topic.id, memberId: agent.id, replyId: 'msg_r1',
      model: 'gpt-6.2-sol', status: 'failed', failure: 'session', modelMismatch: 'alias-not-used',
      startedAt: now - 5000, endedAt: now - 1000, client: 'codex',
    });
    seedTurn(t, {
      id: 'turn_bare', topicId: topic.id, memberId: unconfigured.id, replyId: 'msg_rb',
      model: 'gpt-6.2-sol', startedAt: now - 4000, endedAt: now - 1000, client: 'codex',
    });

    assert.equal(models.turnModel('turn_m1'), 'gpt-6.2-sol');
    assert.equal(models.turnModel('turn_missing'), null);
    assert.deepEqual(models.memberModel(agent.id), { model: 'gpt-6.2-sol', turnId: 'turn_m1', at: now - 1000 });
    // Reported turn model wins over configured model; unconfigured member falls back to latest reported turn model.
    assert.equal(models.effectiveModel(agent.id, 'turn_m1'), 'gpt-6.2-sol');
    assert.equal(models.effectiveModel(agent.id, 'turn_unreported'), 'alias-not-used');
    assert.equal(models.effectiveModel(unconfigured.id, 'turn_unreported'), 'gpt-6.2-sol');

    // a2a.settledUsage carries the 5 new fields (status, failure, replyId, startedAt, modelMismatch).
    const bills = [...t.a2a.settledUsage(now - 10_000, now + 1)];
    const bill = bills.find((b) => b.id === 'turn_m1');
    assert.ok(bill);
    assert.equal(bill.status, 'failed');
    assert.equal(bill.failure, 'session');
    assert.equal(bill.replyId, 'msg_r1');
    assert.equal(bill.startedAt, now - 5000);
    assert.equal(bill.modelMismatch, 'alias-not-used');

    seedTurn(t, {
      id: 'turn_m2', topicId: topic.id, memberId: agent.id, replyId: 'msg_r2',
      model: 'claude-sonnet-4', startedAt: now - 500, endedAt: now, client: 'codex',
    });
    assert.deepEqual(models.familiesOf(models.turnModel('turn_m1')), ['openai']);
    assert.deepEqual(models.familiesOf(models.memberModel(agent.id)?.model), ['anthropic']);
  } finally {
    await t.close();
  }
});

test('model-profiles auto-creates plugin topic with board view, exposes skill, serves live book, and indexes into memory.sources', async () => {
  const t = await testHost();
  try {
    const profileTopic = t.topics.all().find((topic) => topic.plugin === 'model-profiles');
    assert.ok(profileTopic, 'model-profiles plugin topic should be created on empty home');
    assert.equal(profileTopic.title, '模型画像');
    assert.deepEqual(profileTopic.view, { main: 'model-profiles.board', panel: 'chat' });
    assert.equal(existsSync(join(profileTopic.dir, 'view.json')), false, 'no legacy topic-local view.json should be written');
    assert.equal(existsSync(join(profileTopic.dir, 'data', 'profiles.json')), false, 'startup must not write empty profiles.json');

    // Verify plugin PDL console index & fragment register model-profiles.board and book request.
    const pdlIndexRes = await fetch(`${t.host.url}/api/console/pdl`);
    assert.equal(pdlIndexRes.status, 200);
    const pdlIndex = await pdlIndexRes.json() as { plugin: string; topicViews?: { id: string }[] }[];
    assert.equal(pdlIndex.find((row) => row.plugin === 'model-profiles')?.topicViews?.[0]?.id, 'model-profiles.board');

    const pdlRes = await fetch(`${t.host.url}/api/console/pdl/model-profiles`);
    assert.equal(pdlRes.status, 200);
    const pdlBody = await pdlRes.json() as {
      requests?: { book?: { path: string } };
      views?: Record<string, { sources?: { profiles?: string } }>;
    };
    assert.equal(pdlBody.requests?.book?.path, 'book');
    assert.equal(pdlBody.views?.['model-profiles.board']?.sources?.profiles, 'book');

    // Verify GET /api/plugins/model-profiles/book computes stats and sources on read.
    const bookRes = await fetch(`${t.host.url}/api/plugins/model-profiles/book`);
    assert.equal(bookRes.status, 200);
    const bookBody = await bookRes.json() as ProfilesBook;
    assert.equal(bookBody.schemaVersion, 1);
    assert.equal(bookBody.noModels, true);
    assert.equal(bookBody.noClients, true);
    assert.equal(bookBody.stats.find((s) => s.l === '模型画像')?.v, 0);

    // Skill model-profile is discoverable.
    const { skills } = await t.host.runtime.get('entry').invoke('skills.list', {}) as {
      skills: { name: string; plugin?: string; source?: string }[];
    };
    const foundSkill = skills.find((s) => s.name === 'model-profile');
    assert.ok(foundSkill, 'model-profile skill should be discovered');
    assert.equal(foundSkill.plugin, 'model-profiles');
    assert.equal(foundSkill.source, '插件「模型画像」');

    // Write a self-described baseline profile with verified family (as owner) and verify memory.search finds it.
    const entry = t.host.runtime.get('entry');
    await entry.invoke('profiles.write', {
      model: 'claude-opus-5-5',
      baseVersion: 0,
      families: ['anthropic'],
      lines: {
        strengths: [],
        cautions: [],
        review: [{ text: '擅长复杂架构分析与长上下文审阅', evidence: [], selfDescribed: true, reason: '自述' }],
      },
    });

    const memory = t.host.runtime.implementations('memory')[0]!.value;
    await memory.rebuild();
    const hit = await memory.search('复杂架构分析', { scope: 'all' });
    assert.ok(hit.hits.some((item) => item.where.topicId === profileTopic.id && item.id.includes('claude-opus-5-5')));

    // Verify persisted profiles.json stores ONLY durable fields (no stats, updatedAt, measured, or rendered strings).
    const path = join(profileTopic.dir, 'data', 'profiles.json');
    const persisted = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(persisted).sort(), ['clients', 'models', 'schemaVersion']);
    const savedModel = (persisted.models as Record<string, unknown>[]).find((record) => record.key === 'claude-opus-5-5')!;
    for (const derived of ['families', 'measured', 'meta', 'summary', 'detail', 'caption', 'card', 'pending']) {
      assert.equal(derived in savedModel, false, `profiles.json must not persist derived field ${derived}`);
    }

    // Reloading plugin must not rewrite profiles.json, and live book/get compute fresh families & rendered fields on read.
    const staleRaw = JSON.stringify({
      ...persisted,
      models: [{ ...savedModel, families: ['retired-local-classification'], summary: 'retired-local-classification', detail: 'retired-local-classification' }],
    });
    writeFileSync(path, staleRaw);
    const inoBeforeReload = statSync(path).ino;
    await entry.invoke('host.plugin_reload', { name: 'model-profiles' });
    assert.equal(statSync(path).ino, inoBeforeReload, 'plugin reload must not rewrite profiles.json');
    const liveBook = await entry.invoke('profiles.book', {}) as ProfilesBook;
    const refreshed = liveBook.models.find((record) => record.key === 'claude-opus-5-5')!;
    assert.deepEqual(refreshed.families, ['anthropic']);
    assert.match(refreshed.summary, /anthropic/);
    assert.equal('detail' in refreshed, false, 'the board row leaves the members\' Markdown to profiles.get');
    assert.equal(refreshed.version, 1);
  } finally {
    await t.close();
  }
});

test('model-profiles works without a review provider, and rebuild matches live turn/plan/member observations', async () => {
  const t = await testHost();
  try {
    const entry = t.host.runtime.get('entry');
    const profileTopic = t.topics.all().find((topic) => topic.plugin === 'model-profiles')!;
    const rootTopic = t.topics.create({ title: 'Hostlet Dev' });
    const domainTopic = t.topics.create({ title: 'Runtime', parentId: rootTopic.id });
    const leafTopic = t.topics.create({ title: 'Feature A', parentId: domainTopic.id });

    const dev = t.members.save({ name: 'Dev', handle: 'dev', adapter: 'codex', options: { model: 'gpt-alias' } });
    const rev = t.members.save({ name: 'Rev', handle: 'rev', adapter: 'claude', options: { model: 'claude-alias' } });

    const now = Date.now();
    // Seed settled turns (including in-place retry and modelMismatch).
    const msg1 = t.messages.publish({ topicId: leafTopic.id, from: { kind: 'member', id: dev.id }, content: 'done 1' });
    seedTurn(t, {
      id: 't_ok1', topicId: leafTopic.id, memberId: dev.id, replyId: msg1.id,
      model: 'gpt-6.2-sol', status: 'completed', startedAt: now - 40_000, endedAt: now - 35_000, client: 'codex',
    });
    seedTurn(t, {
      id: 't_fail1', topicId: leafTopic.id, memberId: dev.id, replyId: msg1.id,
      model: 'gpt-6.2-sol', status: 'failed', failure: 'session', modelMismatch: 'gpt-alias',
      startedAt: now - 34_000, endedAt: now - 30_000, client: 'codex',
    });
    seedTurn(t, {
      id: 't_rev1', topicId: leafTopic.id, memberId: rev.id, replyId: 'msg_rev1',
      model: 'claude-opus-5-5', status: 'completed', startedAt: now - 20_000, endedAt: now - 15_000, client: 'claude',
    });

    // Rebuild once to ingest seeded turns, then create a plan with waiting (agent + owner) and drop.
    await entry.invoke('profiles.rebuild', { since: now - DAY });

    const ownerMsg = t.messages.publish({ topicId: leafTopic.id, from: { kind: 'member', id: 'owner' }, content: 'Build feature' });
    const plan = await entry.invoke('plans.note', {
      title: 'Feature A plan', message: ownerMsg.id, state: 'doing', at: leafTopic.id,
    }, { member: dev, topicId: leafTopic.id }) as { id: string };

    // Wait on rev (should be recorded when cleared), then clear.
    await entry.invoke('plans.set', {
      id: plan.id, waiting: { on: '@rev', why: '待复核合入' },
    }, { member: dev, topicId: leafTopic.id });
    await entry.invoke('plans.set', {
      id: plan.id, waiting: null,
    }, { member: dev, topicId: leafTopic.id });

    // Wait on owner (MUST NOT be recorded), then drop plan.
    await entry.invoke('plans.set', {
      id: plan.id, waiting: { on: '@me', why: '待机主确认' },
    }, { member: dev, topicId: leafTopic.id });
    await entry.invoke('plans.set', {
      id: plan.id, state: 'dropped', why: '不再需要',
    }, { member: dev, topicId: leafTopic.id });

    const readDiskObservations = (): Observation[] => {
      const reader = new ProfilesStore(profileTopic.dir, join(t.home, 'data', 'model-profiles'));
      try {
        return [...reader.readObservationsIndex().values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
      } finally {
        reader.close();
      }
    };

    // Wait for plans.changed async listener to record.
    await until(() => {
      const idxPath = join(t.home, 'data', 'model-profiles', 'observations.sqlite');
      if (!existsSync(idxPath)) return false;
      const list = readDiskObservations();
      return list.some((o) => o.source === 'plan' && o.kind === 'dropped');
    }, 'plan observations to be recorded');

    // Also record a member observation.
    const observed = await entry.invoke('profiles.observe', {
      member: '@dev', role: '实现', kind: '过度防御', sign: '-',
      link: `#chat-${leafTopic.id}/${msg1.id}`, note: '加了多余的兜底分支', plan: plan.id,
    }, { member: rev, topicId: leafTopic.id }) as Observation;
    assert.equal(observed.model, 'gpt-6.2-sol');
    assert.equal(observed.workId, plan.id);
    assert.equal(observed.domain, domainTopic.id);

    // Check review is reported unavailable.
    const beforeDev = await entry.invoke('profiles.evidence', { model: 'gpt-6.2-sol' }) as {
      sources: Record<string, boolean>; observations: Observation[];
    };
    assert.equal(beforeDev.sources.review, false);
    assert.equal(beforeDev.sources.turn, true);
    assert.equal(beforeDev.sources.plan, true);
    assert.equal(beforeDev.sources.member, true);

    const beforeRevPlan = await entry.invoke('profiles.evidence', { model: 'claude-opus-5-5', source: 'plan' }) as {
      observations: Observation[];
    };
    assert.ok(beforeRevPlan.observations.some((o) => o.kind === 'wait-merge' && o.role === '复核'));

    // Ensure owner wait was NOT recorded anywhere.
    const allDiskBefore = readDiskObservations();
    assert.equal(allDiskBefore.some((o) => o.member === 'owner'), false);

    // Check mismatch was recorded under client 'codex' and reflected in client measured stats, not model stats.
    const devProfile = await entry.invoke('profiles.get', { member: dev.id }) as {
      measured: { turns?: { modelMismatches?: number; inPlaceRetries?: number } };
      clientMeasured: { turns?: { modelMismatches?: number } };
    };
    assert.equal(devProfile.measured.turns?.modelMismatches, undefined);
    assert.equal(devProfile.measured.turns?.inPlaceRetries, 1);
    assert.equal(devProfile.clientMeasured.turns?.modelMismatches, 1);

    // Delete derived observations index and rebuild -> turn, mismatch, plan, member must match!
    const indexFile = join(t.home, 'data', 'model-profiles', 'observations.sqlite');
    const snapshotBefore = readDiskObservations();
    if (process.platform === 'win32') {
      // Windows refuses to delete the file the running plugin holds open: empty the index in place instead.
      const index = new DatabaseSync(indexFile);
      try {
        index.exec('DELETE FROM observations');
        assert.equal((index.prepare('SELECT COUNT(*) AS n FROM observations').get() as { n: number }).n, 0);
      } finally {
        index.close();
      }
    } else {
      // Elsewhere the index file goes away under the plugin, which has to notice and open a new one.
      unlinkSync(indexFile);
      assert.equal(existsSync(indexFile), false);
    }

    await entry.invoke('profiles.rebuild', { since: now - DAY });
    assert.equal(existsSync(indexFile), true);
    const snapshotAfter = readDiskObservations();
    assert.deepEqual(snapshotAfter, snapshotBefore);

    assert.ok(profileTopic.id);
  } finally {
    await t.close();
  }
});

test('profiles.get resolves 2-level actual model and falls back cleanly to configured_only without using alias as key', async () => {
  const t = await testHost();
  try {
    const entry = t.host.runtime.get('entry');
    const topic = t.topics.create({ title: 'Get Model Levels' });

    // Member 1: only configured alias, no turns.
    const aliasOnly = t.members.save({ name: 'Alias', handle: 'alias', adapter: 'codex', options: { model: 'my-alias' } });
    const resAlias = await entry.invoke('profiles.get', { member: aliasOnly.id }) as {
      model: string | null; modelSource: string; configuredModel: string | null; configuredNote: string; profile: unknown; client: string;
    };
    assert.equal(resAlias.model, null);
    assert.equal(resAlias.modelSource, 'configured_only');
    assert.equal(resAlias.configuredModel, 'my-alias');
    assert.equal(resAlias.configuredNote, '配置值，可能是别名');
    assert.equal(resAlias.profile, null);
    assert.equal(resAlias.client, 'codex');
    for (const member of ['@ALIAS', 'alias', aliasOnly.id]) {
      const found = await entry.invoke('profiles.get', { member }, { member: aliasOnly, topicId: topic.id }) as { member: { id: string } };
      assert.equal(found.member.id, aliasOnly.id);
    }

    // Member 2: has a turn within 7 days in DB, NOT in plugin's in-memory latest turn cache (Level 2: recent_7d).
    await entry.invoke('profiles.write', { model: 'claude-sonnet-4-5', baseVersion: 0, families: ['anthropic'] });
    await entry.invoke('profiles.write', { model: 'claude-main', baseVersion: 0, families: ['anthropic'] });
    const recent = t.members.save({ name: 'Recent', handle: 'recent', adapter: 'claude', options: { model: 'claude-alias' } });
    const now = Date.now();
    seedTurn(t, {
      id: 't_recent_7d', topicId: topic.id, memberId: recent.id, replyId: 'msg_rec1',
      model: 'claude-sonnet-4-5', startedAt: now - 3 * DAY, endedAt: now - 3 * DAY + 1000, client: 'claude',
    });
    const resRecent = await entry.invoke('profiles.get', { member: recent.id }) as {
      model: string | null; modelSource: string; families: string[];
    };
    assert.equal(resRecent.model, 'claude-sonnet-4-5');
    assert.equal(resRecent.modelSource, 'recent_7d');
    assert.deepEqual(resRecent.families, ['anthropic']);

    // Member 3: turn > 7 days ago -> falls back to configured_only!
    const stale = t.members.save({ name: 'Stale', handle: 'stale', adapter: 'agy', options: { model: 'gemini-alias' } });
    seedTurn(t, {
      id: 't_stale_9d', topicId: topic.id, memberId: stale.id, replyId: 'msg_stale1',
      model: 'gemini-4-neon', startedAt: now - 9 * DAY, endedAt: now - 9 * DAY + 1000, client: 'agy',
    });
    const resStale = await entry.invoke('profiles.get', { member: stale.id }) as {
      model: string | null; modelSource: string; configuredModel: string | null;
    };
    assert.equal(resStale.model, null);
    assert.equal(resStale.modelSource, 'configured_only');
    assert.equal(resStale.configuredModel, 'gemini-alias');

    // Member 4: real live turn -> Level 1 (latest_turn), plus self-awareness with empty args!
    const liveAgent = t.members.save({ name: 'ClaudeLive', handle: 'claudelive', adapter: 'claude', options: { command: fakeCmd('claude') } });
    t.say(topic.id, `${mention(liveAgent.handle)}\nhello`);
    await until(() => t.a2a.turns(topic.id, { memberId: liveAgent.id }).some((r) => r.status === 'completed'), 'live turn to end');
    const resSelf = await entry.invoke('profiles.get', {}, { member: liveAgent, topicId: topic.id }) as {
      model: string | null; modelSource: string; families: string[];
    };
    assert.equal(resSelf.model, 'claude-main');
    assert.equal(resSelf.modelSource, 'latest_turn');
    assert.deepEqual(resSelf.families, ['anthropic']);
  } finally {
    await t.close();
  }
});

test('profiles.observe rejects mismatched turn member and stores unknown model when link has no turn', async () => {
  const t = await testHost();
  try {
    const entry = t.host.runtime.get('entry');
    const topic = t.topics.create({ title: 'Observe Validation' });
    const alice = t.members.save({ name: 'Alice', handle: 'alice', adapter: 'codex' });
    const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'claude' });
    const msgBob = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: bob.id }, content: 'bob reply' });
    const now = Date.now();
    seedTurn(t, {
      id: 't_bob_1', topicId: topic.id, memberId: bob.id, replyId: msgBob.id,
      model: 'claude-opus-5-5', startedAt: now - 2000, endedAt: now - 1000, client: 'claude',
    });

    // Wrong member for Bob's turn reply -> rejected!
    await assert.rejects(
      () => entry.invoke('profiles.observe', {
        member: '@alice', role: '实现', kind: '缺陷', sign: '-',
        link: `#chat-${topic.id}/${msgBob.id}`, note: '误指认',
      }, { member: alice, topicId: topic.id }),
      /不符/,
    );

    // Invalid link -> rejected!
    await assert.rejects(
      () => entry.invoke('profiles.observe', {
        member: '@bob', role: '实现', kind: '缺陷', sign: '-',
        link: 'https://example.com/not-host', note: '外部链接',
      }, { member: alice, topicId: topic.id }),
      /宿主内可打开的地址/,
    );

    // Plan link (no turn) + no plan arg -> saved with model: null and workId: null!
    const ownerMsg = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: 'src' });
    const plan = await entry.invoke('plans.note', { topic: topic.id, title: 'P1', message: ownerMsg.id }) as { id: string };
    const unknownObs = await entry.invoke('profiles.observe', {
      member: '@bob', role: '承接', kind: '跟进慢', sign: '-',
      link: `#plans/${plan.id}`, note: '对应不到回合',
    }, { member: alice, topicId: topic.id }) as Observation;
    assert.equal(unknownObs.model, null);
    assert.equal(unknownObs.workId, null);

    // Unrelated plan (from another topic) -> workId downgraded to null so unrelated plans cannot inflate workId count!
    const otherTopic = t.topics.create({ title: 'Unrelated Topic' });
    const otherMsg = t.messages.publish({ topicId: otherTopic.id, from: { kind: 'member', id: 'owner' }, content: 'other' });
    const otherPlan = await entry.invoke('plans.note', { topic: otherTopic.id, title: 'Other', message: otherMsg.id }) as { id: string };
    const unrelatedObs = await entry.invoke('profiles.observe', {
      member: '@bob', role: '实现', kind: '缺陷', sign: '-',
      link: `#chat-${topic.id}/${msgBob.id}`, note: '挂了不相关规划', plan: otherPlan.id,
    }, { member: alice, topicId: topic.id }) as Observation;
    assert.equal(unrelatedObs.model, 'claude-opus-5-5');
    assert.equal(unrelatedObs.workId, null);
  } finally {
    await t.close();
  }
});

test('profiles.write enforces every validation rule, version conflicts, history log, and 14-day expiry demotion', async () => {
  const now = Date.now();
  const families: Record<string, string[]> = {
    'gpt-6.2-sol': ['openai'],
    'gpt-6.0-mini': ['openai'],
    'claude-opus-5-5': ['anthropic'],
    'gemini-4-neon': ['google'],
  };
  const familiesOf = (m: string | null | undefined) => (m ? families[m] ?? [] : []);
  const sourceKinds = new Map([
    ['turn', 'fact' as const],
    ['plan', 'fact' as const],
    ['member', 'judgment' as const],
    ['review', 'judgment' as const],
  ]);

  const obsList: Observation[] = [
    {
      id: 'turn:1', source: 'turn', at: now - 1000, member: 'm_gpt', model: 'gpt-6.2-sol', client: 'codex',
      role: '执行', kind: 'provider', sign: '-', domain: 'dom_1', link: '#chat-t1/m1', workId: null,
    },
    // Same-family judge
    {
      id: 'member:same1', source: 'member', at: now - 1000, member: 'm_gpt', model: 'gpt-6.2-sol', client: 'codex',
      role: '实现', kind: '过度防御', sign: '-', domain: 'dom_1', link: '#chat-t1/m2', note: 'same family',
      workId: 'plan_1', judge: { member: 'm_gpt2', model: 'gpt-6.0-mini' },
    },
    // Cross-family caution 1 (workId plan_1, judge claude)
    {
      id: 'member:c1', source: 'member', at: now - 2 * DAY, member: 'm_gpt', model: 'gpt-6.2-sol', client: 'codex',
      role: '实现', kind: '过度防御', sign: '-', domain: 'dom_1', link: '#chat-t1/m3', note: '多余兜底 1',
      workId: 'plan_1', judge: { member: 'm_claude', model: 'claude-opus-5-5' },
    },
    // Cross-family caution 2 (same workId plan_1, different judge gemini -> still only 1 workId!)
    {
      id: 'member:c2_same_work', source: 'member', at: now - 2 * DAY, member: 'm_gpt', model: 'gpt-6.2-sol', client: 'codex',
      role: '实现', kind: '过度防御', sign: '-', domain: 'dom_1', link: '#chat-t1/m4', note: '同工作项',
      workId: 'plan_1', judge: { member: 'm_gemini', model: 'gemini-4-neon' },
    },
    // Cross-family caution 3 (workId plan_2, judge gemini -> satisfies 2 workIds + 2 judges!)
    {
      id: 'member:c3', source: 'member', at: now - DAY, member: 'm_gpt', model: 'gpt-6.2-sol', client: 'codex',
      role: '实现', kind: '过度防御', sign: '-', domain: 'dom_1', link: '#chat-t1/m5', note: '多余兜底 2',
      workId: 'plan_2', judge: { member: 'm_gemini', model: 'gemini-4-neon' },
    },
    // Cross-family caution without workId (does not count)
    {
      id: 'member:c_nowork', source: 'member', at: now - DAY, member: 'm_gpt', model: 'gpt-6.2-sol', client: 'codex',
      role: '实现', kind: '过度防御', sign: '-', domain: 'dom_1', link: '#chat-t1/m6', note: '无工作项',
      workId: null, judge: { member: 'm_gemini', model: 'gemini-4-neon' },
    },
    // Cross-family strengths in dom_1
    {
      id: 'member:s1', source: 'member', at: now - 3 * DAY, member: 'm_gpt', model: 'gpt-6.2-sol', client: 'codex',
      role: '实现', kind: '亮点', sign: '+', domain: 'dom_1', link: '#chat-t1/m7', note: '测试全面',
      workId: 'plan_3', judge: { member: 'm_claude', model: 'claude-opus-5-5' },
    },
    {
      id: 'member:s2', source: 'member', at: now - DAY, member: 'm_gpt', model: 'gpt-6.2-sol', client: 'codex',
      role: '实现', kind: '亮点', sign: '+', domain: 'dom_1', link: '#chat-t1/m8', note: '边界清晰',
      workId: 'plan_4', judge: { member: 'm_gemini', model: 'gemini-4-neon' },
    },
  ];
  const obsMap = new Map(obsList.map((o) => [o.id, o]));

  const baseCtx = {
    kind: 'model' as const,
    key: 'gpt-6.2-sol',
    baseVersion: 0,
    current: undefined as ProfileRecord | undefined,
    observations: obsMap,
    sourceKinds,
    familiesOf,
    callerId: 'm_claude',
    callerModel: 'claude-opus-5-5',
    now,
  };

  // 待复核 keeps conclusions and short self-description only: at most 3 lines, no links, short reason tags.
  const reviewOnly = (review: { text: string; reason?: string; selfDescribed?: boolean }[]) => validateProfileWrite({
    ...baseCtx, lines: { strengths: [], cautions: [], review: review.map((line) => ({ ...line, evidence: [] })) },
  });
  assert.throws(() => reviewOnly([{ text: 'a' }, { text: 'b' }, { text: 'c' }, { text: 'd' }]), /「待复核」最多 3 行/);
  assert.throws(() => reviewOnly([{ text: '见 https://example.com/blog' }]), /不要放链接/);
  assert.throws(() => reviewOnly([{ text: '定位', reason: 'Cognition《Introducing SWE-2》 https://x' }]), /不要放链接/);
  assert.throws(() => reviewOnly([{ text: '见[模型画像主题](#chat-top_x/msg_y)' }]), /不要放链接/);
  assert.throws(() => reviewOnly([{ text: '见 #plans/plan_abc' }]), /不要放链接/);
  assert.throws(() => reviewOnly([{ text: '见 res:topic/top_x/a.md' }]), /不要放链接/);
  // Lines the expiry check demoted keep their evidence and do not count toward the 3-line limit, but only as carried over.
  const demotedLine = { text: '旧结论', role: '实现' as const, evidence: ['member:c1'], expiredAt: now - 1000, reason: '原擅长，证据已过期' };
  const threeOwn = [{ text: 'a', evidence: [] }, { text: 'b', evidence: [] }, { text: 'c', evidence: [] }];
  const withDemoted = { ...baseCtx, baseVersion: 1, current: { key: 'gpt-6.2-sol', kind: 'model', families: ['openai'], version: 1, updatedAt: now, updatedBy: 'm', updatedByModel: null, measured: { windowDays: 14, computedAt: now }, lines: { strengths: [], cautions: [], review: [...threeOwn, demotedLine] }, meta: '', summary: '', detail: '', caption: '', card: '', pending: [] } as ProfileRecord };
  assert.equal(validateProfileWrite({ ...withDemoted, lines: { strengths: [], cautions: [], review: [...threeOwn, demotedLine] } }).review.length, 4);
  assert.throws(() => validateProfileWrite({ ...withDemoted, lines: { strengths: [], cautions: [], review: [...threeOwn, { ...demotedLine, text: '伪装的过期行' }] } }), /「待复核」最多 3 行/);
  // Written back as profiles.get shows it (no expiredAt), the demoted line is recognized and keeps its mark and tag.
  const { expiredAt: _e, reason: _r, ...plainDemoted } = demotedLine;
  const roundTrip = validateProfileWrite({ ...withDemoted, lines: { strengths: [], cautions: [], review: [...threeOwn, plainDemoted] } });
  assert.deepEqual(roundTrip.review[3], demotedLine);
  // Each stored demoted line is carried back at most once; a second copy is a line written now and counts.
  assert.throws(() => validateProfileWrite({ ...withDemoted, lines: { strengths: [], cautions: [], review: [...threeOwn, plainDemoted, plainDemoted] } }), /「待复核」最多 3 行/);
  const twoCopies = validateProfileWrite({ ...withDemoted, lines: { strengths: [], cautions: [], review: [threeOwn[0]!, plainDemoted, plainDemoted] } });
  assert.deepEqual(twoCopies.review.map((line) => line.expiredAt !== undefined), [false, true, false]);
  // An explicitly edited reason makes it a line written now: the edit is saved and the expiry mark dropped.
  const edited = validateProfileWrite({ ...withDemoted, lines: { strengths: [], cautions: [], review: [threeOwn[0]!, { ...plainDemoted, reason: '等待现场复测' }] } });
  assert.equal(edited.review[1]!.reason, '等待现场复测');
  assert.equal(edited.review[1]!.expiredAt, undefined);
  // Moving a demoted conclusion back into 擅长/注意 never keeps its old expiry mark.
  const reconfirmed = validateProfileWrite({ ...withDemoted, lines: { strengths: [], cautions: [{ ...demotedLine, text: '提审前自查偏弱', evidence: ['member:c1', 'member:c3'] }], review: [] } });
  assert.equal(reconfirmed.cautions[0]!.expiredAt, undefined);
  // A labels-only write keeps all three sections exactly as stored, even ones that predate the current text rules.
  const legacy = { ...withDemoted.current!, lines: { strengths: [], cautions: [], review: [...threeOwn, { text: '见 https://x', evidence: [] }] } };
  assert.deepEqual(validateProfileWrite({ ...withDemoted, current: legacy, lines: legacy.lines, keepLines: true }), legacy.lines);
  assert.throws(() => validateProfileWrite({ ...withDemoted, current: legacy, lines: legacy.lines }), /「待复核」最多 3 行|不要放链接/);
  assert.throws(() => reviewOnly([{ text: '亮点', reason: '3条亮点分属不同领域且1条判断人模型为空' }]), /reason 最多 12 字/);
  assert.equal(reviewOnly([{ text: '亮点待确认', reason: '仅 1 位判断人' }]).review.length, 1);

  // Rejects fact observation in cautions.
  assert.throws(
    () => validateProfileWrite({
      ...baseCtx,
      lines: { strengths: [], cautions: [{ text: '服务商失败多', role: '执行', evidence: ['turn:1'] }], review: [] },
    }),
    /事实类证据/,
  );

  // Rejects same-family judge only.
  assert.throws(
    () => validateProfileWrite({
      ...baseCtx,
      lines: { strengths: [], cautions: [{ text: '容易过度防御', role: '实现', evidence: ['member:same1', 'member:c1'] }], review: [] },
    }),
    /跨系列门槛/,
  );

  // Rejects 2 judges on only 1 workId.
  assert.throws(
    () => validateProfileWrite({
      ...baseCtx,
      lines: { strengths: [], cautions: [{ text: '容易过度防御', role: '实现', evidence: ['member:c1', 'member:c2_same_work'] }], review: [] },
    }),
    /2 个不同工作项/,
  );

  // Rejects missing workId even with 2 judges.
  assert.throws(
    () => validateProfileWrite({
      ...baseCtx,
      lines: { strengths: [], cautions: [{ text: '容易过度防御', role: '实现', evidence: ['member:c1', 'member:c_nowork'] }], review: [] },
    }),
    /2 个不同工作项/,
  );

  // Rejects same-family caller writing strengths/cautions ("不能自己评自己").
  assert.throws(
    () => validateProfileWrite({
      ...baseCtx,
      callerId: 'm_gpt2',
      callerModel: 'gpt-6.0-mini',
      lines: { strengths: [{ text: '测试好', role: '实现', domain: 'dom_1', evidence: ['member:s1', 'member:s2'] }], cautions: [], review: [] },
    }),
    /不能自己评自己/,
  );

  // Same-family caller writing review succeeds and auto-marks selfDescribed.
  const selfRes = validateProfileWrite({
    ...baseCtx,
    callerId: 'm_gpt2',
    callerModel: 'gpt-6.0-mini',
    lines: { strengths: [], cautions: [], review: [{ text: '擅长代码重构', evidence: [] }] },
  });
  assert.equal(selfRes.review[0]!.selfDescribed, true);
  assert.equal(selfRes.review[0]!.reason, '自述');

  // Rejects > 3 lines and > 200 chars.
  assert.throws(
    () => validateProfileWrite({
      ...baseCtx,
      lines: {
        strengths: Array.from({ length: 4 }, (_, i) => ({ text: `好${i}`, role: '实现' as const, domain: 'dom_1', evidence: ['member:s1', 'member:s2'] })),
        cautions: [], review: [],
      },
    }),
    /最多 3 行/,
  );
  assert.throws(
    () => validateProfileWrite({
      ...baseCtx,
      lines: { strengths: [], cautions: [], review: [{ text: '字'.repeat(201), evidence: [] }] },
    }),
    /不能超过 200 字/,
  );

  // Valid cross-family write succeeds!
  const validLines = validateProfileWrite({
    ...baseCtx,
    lines: {
      strengths: [{ text: '运行时模块测试覆盖全面', role: '实现', domain: 'dom_1', evidence: ['member:s1', 'member:s2'] }],
      cautions: [{ text: '实现阶段容易过度防御', role: '实现', evidence: ['member:c1', 'member:c3'] }],
      review: [],
    },
  });
  assert.equal(validLines.strengths.length, 1);
  assert.equal(validLines.cautions.length, 1);

  const existingProfile: ProfileRecord = {
    key: 'gpt-6.2-sol',
    kind: 'model',
    families: ['openai'],
    version: 1,
    updatedAt: now,
    updatedBy: 'm_claude',
    updatedByModel: 'claude-opus-5-5',
    measured: { windowDays: 14, computedAt: now },
    lines: validLines,
    meta: '',
    summary: '',
    detail: '', caption: '', card: '', pending: [],
  };

  // Same-family caller CANNOT clear or modify existing cautions!
  assert.throws(
    () => validateProfileWrite({
      ...baseCtx,
      baseVersion: 1,
      current: existingProfile,
      callerId: 'm_gpt2',
      callerModel: 'gpt-6.0-mini',
      lines: { strengths: validLines.strengths, cautions: [], review: [] },
    }),
    /不能自己评自己/,
  );

  // Same-family caller CAN update review if existing strengths & cautions stay line-for-line identical;
  // spoofing expiredAt on a new review line cannot bypass selfDescribed, while existing expired review lines stay preserved.
  const existingWithExpired: ProfileRecord = {
    ...existingProfile,
    lines: {
      ...validLines,
      review: [{ text: '旧过期结论', role: '实现', evidence: ['member:c1'], expiredAt: now - 1000, reason: '原注意，证据已过期' }],
    },
  };
  const preservedSelf = validateProfileWrite({
    ...baseCtx,
    baseVersion: 1,
    current: existingWithExpired,
    callerId: 'm_gpt2',
    callerModel: 'gpt-6.0-mini',
    lines: {
      strengths: validLines.strengths,
      cautions: validLines.cautions,
      review: [
        { text: '旧过期结论', role: '实现', evidence: ['member:c1'] },
        { text: '补充自述', evidence: [], expiredAt: now - 500 },
      ],
    },
  });
  assert.equal(preservedSelf.cautions.length, 1);
  assert.equal(preservedSelf.review[0]!.expiredAt, now - 1000);
  assert.equal(preservedSelf.review[0]!.selfDescribed, undefined);
  assert.equal(preservedSelf.review[1]!.expiredAt, undefined);
  assert.equal(preservedSelf.review[1]!.selfDescribed, true);
  assert.equal(preservedSelf.review[1]!.reason, '自述');

  // Unknown-model caller CANNOT modify or clear existing strengths!
  assert.throws(
    () => validateProfileWrite({
      ...baseCtx,
      baseVersion: 1,
      current: existingProfile,
      callerId: 'm_unknown',
      callerModel: null,
      lines: {
        strengths: [{ text: '改写擅长', role: '实现', domain: 'dom_1', evidence: ['member:s1', 'member:s2'] }],
        cautions: validLines.cautions,
        review: [],
      },
    }),
    /无法核实跨系列/,
  );
  assert.throws(
    () => validateProfileWrite({
      ...baseCtx,
      baseVersion: 1,
      current: existingProfile,
      callerId: 'm_unknown',
      callerModel: null,
      lines: { strengths: [], cautions: validLines.cautions, review: [] },
    }),
    /无法核实跨系列/,
  );

  // Expiry demotion after 15 days moves both lines to review!
  const demoted = demoteExpiredLines(validLines, obsMap, now + 15 * DAY);
  assert.equal(demoted.demoted, 2);
  assert.equal(demoted.next.strengths.length, 0);
  assert.equal(demoted.next.cautions.length, 0);
  assert.equal(demoted.next.review.length, 2);
  assert.ok(demoted.next.review.every((l) => l.expiredAt === now + 15 * DAY));

  // Verify baseVersion conflict and history log in a real host!
  const t = await testHost();
  try {
    const entry = t.host.runtime.get('entry');
    const profileTopic = t.topics.all().find((topic) => topic.plugin === 'model-profiles')!;
    const v1 = await entry.invoke('profiles.write', {
      model: 'gpt-6.2-sol',
      baseVersion: 0,
      lines: { strengths: [], cautions: [], review: [{ text: '初版自述', evidence: [] }] },
    }) as ProfileRecord;
    assert.equal(v1.version, 1);

    // Wrong baseVersion -> 409 conflict!
    await assert.rejects(
      () => entry.invoke('profiles.write', {
        model: 'gpt-6.2-sol',
        baseVersion: 0,
        lines: { strengths: [], cautions: [], review: [{ text: '冲突写入', evidence: [] }] },
      }),
      /版本冲突/,
    );

    const v2 = await entry.invoke('profiles.write', {
      model: 'gpt-6.2-sol',
      baseVersion: 1,
      lines: { strengths: [], cautions: [], review: [{ text: '二版自述', evidence: [] }] },
    }) as ProfileRecord;
    assert.equal(v2.version, 2);

    const historyLines = readFileSync(join(profileTopic.dir, 'data', 'profiles.history.jsonl'), 'utf8').trim().split('\n');
    assert.equal(historyLines.length, 2);
    assert.equal(JSON.parse(historyLines[0]!).version, 1);
    assert.equal(JSON.parse(historyLines[1]!).version, 2);
  } finally {
    await t.close();
  }
});

test('wakeup enforces threshold, 24h cooldown, cross-family deferral, busy/quota checks, and rotation', async (tc) => {
  // Custom adapters with controllable quota responses.
  let lowQuota = false;
  const makeQuotaAdapter = (title: string, used: () => number | null): Adapter => ({
    title,
    append: false,
    applies: { prompt: 'restart', tools: 'restart', model: 'restart', options: 'restart' },
    async quota() {
      const pct = used();
      if (pct === null) throw new Error('quota unavailable');
      return [{ label: '5h', usedPercent: pct }];
    },
    open() {
      return {
        start: async () => 'sess',
        send: async () => {},
        interrupt: async () => {},
        answer: () => {},
        stop: async () => {},
        onEvent: () => () => {},
      };
    },
  });

  const quotaPlugin: Plugin = {
    name: 'test-quota-adapters',
    start(ctx) {
      ctx.implement('adapter', { name: 'q-ok', adapter: makeQuotaAdapter('q-ok', () => (lowQuota ? 95 : 20)) });
      ctx.implement('adapter', { name: 'q-unknown', adapter: makeQuotaAdapter('q-unknown', () => null) });
    },
  };

  const t = await testHost(undefined, [quotaPlugin]);
  try {
    const entry = t.host.runtime.get('entry');
    const mp = t.host.runtime.get('modelProfiles');
    const profileTopic = t.topics.all().find((topic) => topic.plugin === 'model-profiles')!;
    const workTopic = t.topics.create({ title: 'Work' });

    const gptUser = t.members.save({ name: 'Dex', handle: 'dex', adapter: 'q-ok' });
    const claudeOk = t.members.save({ name: 'Clay', handle: 'clay', adapter: 'q-ok' });
    const geminiUnknown = t.members.save({ name: 'Wasat', handle: 'wasat', adapter: 'q-unknown' });

    const now = Date.now();
    const checkAt = async (at: number) => {
      // The wakeup policy and the entry quota cache observe the same elapsed time.
      const clock = tc.mock.method(Date, 'now', () => at);
      try { return await mp.checkWakeup(at); } finally { clock.mock.restore(); }
    };
    // Seed turns so each member has a known actual model & family.
    const msgGpt = t.messages.publish({ topicId: workTopic.id, from: { kind: 'member', id: gptUser.id }, content: 'gpt work' });
    seedTurn(t, { id: 'w_t1', topicId: workTopic.id, memberId: gptUser.id, replyId: msgGpt.id, model: 'gpt-6.2-sol', startedAt: now - 10_000, endedAt: now - 9000, client: 'q-ok' });
    seedTurn(t, { id: 'w_t2', topicId: workTopic.id, memberId: claudeOk.id, replyId: 'r_c', model: 'claude-opus-5-5', startedAt: now - 10_000, endedAt: now - 9000, client: 'q-ok' });
    seedTurn(t, { id: 'w_t3', topicId: workTopic.id, memberId: geminiUnknown.id, replyId: 'r_g', model: 'gemini-4-neon', startedAt: now - 10_000, endedAt: now - 9000, client: 'q-unknown' });
    await mp.rebuild(now - DAY);

    // Tag verified families and write baseline profile for gpt-6.2-sol so we test evidence wakeup (not new_model).
    await entry.invoke('profiles.write', { model: 'claude-opus-5-5', baseVersion: 0, families: ['anthropic'] });
    await entry.invoke('profiles.write', { model: 'gemini-4-neon', baseVersion: 0, families: ['google'] });
    await entry.invoke('profiles.write', {
      model: 'gpt-6.2-sol',
      baseVersion: 0,
      families: ['openai'],
      lines: { strengths: [], cautions: [], review: [{ text: '基线', evidence: [] }] },
    });

    // Seed 5 distinct plans so observations carry valid workIds.
    const ownerMsg = t.messages.publish({ topicId: workTopic.id, from: { kind: 'member', id: 'owner' }, content: '需求原话' });
    const planIds: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const p = await entry.invoke('plans.note', { title: `任务 ${i}`, message: ownerMsg.id }, { member: claudeOk, topicId: workTopic.id }) as { id: string };
      planIds.push(p.id);
    }

    // Override a2a.live temporarily while recording judge observations so profiles.observe stamps judge.model,
    // then clear live turns so wakeup treats candidates as idle.
    const origLive = t.a2a.live.bind(t.a2a);
    let fakeLive: { topicId: string; memberId: string; turnId: string; model: string }[] = [];
    Object.assign(t.a2a, {
      live: (tid: string) => fakeLive.filter((l) => l.topicId === tid) as ReturnType<typeof origLive>,
    });

    const recordJudgeObs = async (judge: Member, judgeModel: string, planId: string | undefined, note: string) => {
      fakeLive = [{ topicId: workTopic.id, memberId: judge.id, turnId: `live_${judge.id}`, model: judgeModel }];
      try {
        return await entry.invoke('profiles.observe', {
          member: '@dex', role: '实现', kind: '过度防御', sign: '-',
          link: `#chat-${workTopic.id}/${msgGpt.id}`, note,
          ...(planId ? { plan: planId } : {}),
        }, { member: judge, topicId: workTopic.id }) as Observation;
      } finally {
        fakeLive = [];
      }
    };

    // 3 observations from only 1 judge (not writable!) MUST NOT trigger a wasted wakeup!
    await recordJudgeObs(claudeOk, 'claude-opus-5-5', planIds[0], '单判断人 1');
    await recordJudgeObs(claudeOk, 'claude-opus-5-5', planIds[1], '单判断人 2');
    await recordJudgeObs(claudeOk, 'claude-opus-5-5', undefined, '无工作项 3');
    const rUnwritable = await checkAt(now + 1000);
    assert.equal(rUnwritable.woke.length, 0);

    // Adding a 2nd cross-family judge on a distinct workId makes first-ever caution writable -> wakes immediately!
    const obsCross = await recordJudgeObs(geminiUnknown, 'gemini-4-neon', planIds[2], '证据 3');

    // Known-sufficient quota (claudeOk) should be preferred over unknown quota (geminiUnknown)!
    const r3 = await checkAt(now + 2000);
    assert.equal(r3.woke.length, 1);
    assert.equal(r3.woke[0]!.model, 'gpt-6.2-sol');
    assert.equal(r3.woke[0]!.memberId, claudeOk.id);
    assert.equal(r3.woke[0]!.reason, 'evidence');
    const wakeMsg = t.messages.get(r3.woke[0]!.messageId)!;
    assert.equal(wakeMsg.topicId, profileTopic.id);
    assert.match(wakeMsg.content, /证据 3/);
    assert.match(wakeMsg.content, /单判断人 1/);
    assert.ok(obsCross.id);

    // Within 24h cooldown -> deferred, no second wakeup.
    const rCooldown = await checkAt(now + 2 * HOUR);
    assert.equal(rCooldown.woke.length, 0);
    assert.ok(rCooldown.deferred.includes('gpt-6.2-sol'));

    // After 24h cooldown, if claudeOk has low quota (>= 90%), skip claudeOk and pick geminiUnknown!
    lowQuota = true;
    const rAfterCooldown = await checkAt(now + 25 * HOUR);
    assert.equal(rAfterCooldown.woke.length, 1);
    assert.equal(rAfterCooldown.woke[0]!.memberId, geminiUnknown.id);

    // If ALL cross-family members are unavailable (disable geminiUnknown, keep claudeOk low quota),
    // MUST defer and NEVER fall back to same-family gptUser!
    t.members.save({ ...geminiUnknown, enabled: false });
    const rNoCross = await checkAt(now + 50 * HOUR);
    assert.equal(rNoCross.woke.length, 0);
    assert.ok(rNoCross.deferred.includes('gpt-6.2-sol'));

    // Regression (Finding 4 end-to-end):
    // 1. Same-family self-description write MUST NOT mark cross-family evidence as reviewed.
    t.members.save({ ...geminiUnknown, enabled: true });
    lowQuota = false;
    await entry.invoke('profiles.write', {
      model: 'gpt-6.2-sol',
      baseVersion: 1,
      lines: { strengths: [], cautions: [], review: [{ text: '同系补充自述', evidence: [] }] },
    }, { member: gptUser, topicId: profileTopic.id });
    const rAfterSelfWrite = await checkAt(now + 75 * HOUR);
    assert.equal(rAfterSelfWrite.woke.length, 1, 'same-family self-description must not suppress pending cross-family evidence');

    // 2. Cross-family reviewer inspects the same batch and intentionally keeps cautions empty ->
    //    24h+ later with 0 new observations, MUST NOT wake again!
    //    The reviewer answers the notice it received; only what that notice showed is settled.
    assert.equal(rAfterSelfWrite.woke[0]!.memberId, claudeOk.id);
    await entry.invoke('profiles.write', {
      model: 'gpt-6.2-sol',
      baseVersion: 2,
      notice: rAfterSelfWrite.woke[0]!.messageId,
      lines: { strengths: [], cautions: [], review: [{ text: '跨系已审，暂不落注意', evidence: [] }] },
    }, { member: claudeOk, topicId: profileTopic.id });
    const rNoRepeat = await checkAt(now + 100 * HOUR);
    assert.equal(rNoRepeat.woke.length, 0, 'already-reviewed empty write must not re-wake on the same batch after 24h');

    // Regression (Finding 2 end-to-end): 21 highlights where the 2nd judge's only observation is the oldest (#21).
    // The wakeup message (capped at 20 displayed items) MUST retain the 2nd judge's observation so profiles.write succeeds!
    const highlightPlans: string[] = [];
    for (let i = 1; i <= 21; i++) {
      const p = await entry.invoke('plans.note', { title: `亮点任务 ${i}`, message: ownerMsg.id }, { member: claudeOk, topicId: workTopic.id }) as { id: string };
      highlightPlans.push(p.id);
    }
    const recordHighlight = async (judge: Member, judgeModel: string, planId: string, note: string) => {
      fakeLive = [{ topicId: workTopic.id, memberId: judge.id, turnId: `live_h_${judge.id}`, model: judgeModel }];
      try {
        return await entry.invoke('profiles.observe', {
          member: '@dex', role: '实现', kind: '亮点', sign: '+',
          link: `#chat-${workTopic.id}/${msgGpt.id}`, note, plan: planId,
        }, { member: judge, topicId: workTopic.id }) as Observation;
      } finally {
        fakeLive = [];
      }
    };
    const oldestJudge2 = await recordHighlight(geminiUnknown, 'gemini-4-neon', highlightPlans[0]!, '第二位判断人亮点');
    let newestJudge1!: Observation;
    for (let i = 1; i < 21; i++) {
      newestJudge1 = await recordHighlight(claudeOk, 'claude-opus-5-5', highlightPlans[i]!, `第一位判断人亮点 ${i}`);
    }
    const r21 = await checkAt(now + 125 * HOUR);
    assert.equal(r21.woke.length, 1);
    const wakeMsg21 = t.messages.get(r21.woke[0]!.messageId)!;
    assert.match(wakeMsg21.content, /以下展示 20 条并已保留达标所需的跨系列证据组合/);
    assert.ok(wakeMsg21.content.includes(oldestJudge2.id), 'wakeup message must include the 21st observation from judge 2');
    const writtenFromWakeup = await entry.invoke('profiles.write', {
      model: 'gpt-6.2-sol',
      baseVersion: 3,
      lines: {
        strengths: [{ text: '实现稳定且跨判断人认可', role: '实现', evidence: [newestJudge1.id, oldestJudge2.id] }],
        cautions: [],
        review: [],
      },
    }, { member: claudeOk, topicId: profileTopic.id }) as ProfileRecord;
    assert.equal(writtenFromWakeup.lines.strengths.length, 1);

    // Restore original live implementation before closing.
    Object.assign(t.a2a, { live: origLive });
  } finally {
    await t.close();
  }
});

test('computeMeasured separates client mismatches and counts retries and durations accurately', () => {
  const now = Date.now();
  const obs: Observation[] = [
    { id: 'turn:1', source: 'turn', at: now - 1000, member: 'a', model: 'gpt-6', client: 'codex', role: '执行', kind: 'completed', sign: '·', domain: 'd', link: '#chat-t/1', workId: null, meta: { durationMs: 2000, replyId: 'r1', status: 'completed' } },
    { id: 'turn:2', source: 'turn', at: now - 2000, member: 'a', model: 'gpt-6', client: 'codex', role: '执行', kind: 'network', sign: '-', domain: 'd', link: '#chat-t/1', workId: null, meta: { durationMs: 4000, replyId: 'r1', status: 'failed' } },
    { id: 'mismatch:2', source: 'mismatch', at: now - 2000, member: 'a', model: 'gpt-6', client: 'codex', role: '执行', kind: 'modelMismatch', sign: '-', domain: 'd', link: '#chat-t/1', workId: null },
  ];
  const mStats = computeMeasured(obs, 'gpt-6', 'model', now);
  assert.equal(mStats.turns?.total, 2);
  assert.equal(mStats.turns?.completed, 1);
  assert.equal(mStats.turns?.failed, 1);
  assert.equal(mStats.turns?.inPlaceRetries, 1);
  assert.equal(mStats.turns?.avgDurationMs, 3000);
  assert.equal(mStats.turns?.modelMismatches, undefined);

  const cStats = computeMeasured(obs, 'codex', 'client', now);
  assert.equal(cStats.turns?.modelMismatches, 1);
  assert.equal(cStats.turns?.failuresByClass.network, 1);
});

test('cross-domain strengths, cross-kind cautions, and aligned wakeup actionability prevent empty wakeups', () => {
  const now = Date.now();
  const familiesOf = (m: string | null | undefined) => {
    if (!m) return [];
    if (m.includes('claude')) return ['anthropic'];
    if (m.includes('gpt')) return ['openai'];
    if (m.includes('gemini')) return ['google'];
    return [];
  };
  const sourceKinds = new Map<string, 'fact' | 'judgment'>([['review', 'judgment'], ['member', 'judgment'], ['turn', 'fact']]);

  const obsList: Observation[] = [
    // Two cross-family positive highlights in DIFFERENT domains (dom_a vs dom_b).
    {
      id: 'review:h1', source: 'review', at: now - 3 * DAY, member: 'm_claude', model: 'claude-opus-5-5',
      role: '实现', kind: '亮点', sign: '+', domain: 'dom_a', link: '#chat-a/1', note: '边界清晰',
      workId: 'w_1', judge: { member: 'm_gpt', model: 'gpt-6.2-sol' },
    },
    {
      id: 'review:h2', source: 'review', at: now - DAY, member: 'm_claude', model: 'claude-opus-5-5',
      role: '实现', kind: '亮点', sign: '+', domain: 'dom_b', link: '#chat-b/2', note: '回归测试扎实',
      workId: 'w_2', judge: { member: 'm_gemini', model: 'gemini-4-neon' },
    },
    // Two cross-family negative observations on role '实现' with DIFFERENT kinds (违反设计约束 vs 缺陷).
    {
      id: 'review:n1', source: 'review', at: now - 2 * DAY, member: 'm_claude', model: 'claude-opus-5-5',
      role: '实现', kind: '违反设计约束', sign: '-', domain: 'dom_a', link: '#chat-a/3', note: '加了兼容分支',
      workId: 'w_3', judge: { member: 'm_gpt', model: 'gpt-6.2-sol' },
    },
    {
      id: 'review:n2', source: 'review', at: now - HOUR, member: 'm_claude', model: 'claude-opus-5-5',
      role: '实现', kind: '缺陷', sign: '-', domain: 'dom_b', link: '#chat-b/4', note: '遗漏边界检查',
      workId: 'w_4', judge: { member: 'm_gemini', model: 'gemini-4-neon' },
    },
    // Review-role caution mixing 1 漏检 + 1 non-漏检 MUST still be rejected (复核·漏检 requires 2 distinct fixes).
    {
      id: 'review:rm1', source: 'review', at: now - 2 * DAY, member: 'm_claude', model: 'claude-opus-5-5',
      role: '复核', kind: '漏检', sign: '-', domain: 'dom_a', link: '#chat-a/5', note: '漏检 1',
      workId: 'w_5', judge: { member: 'm_gpt', model: 'gpt-6.2-sol' },
    },
    {
      id: 'review:ro1', source: 'review', at: now - HOUR, member: 'm_claude', model: 'claude-opus-5-5',
      role: '复核', kind: '漏测试', sign: '-', domain: 'dom_b', link: '#chat-b/6', note: '未重跑',
      workId: 'w_6', judge: { member: 'm_gemini', model: 'gemini-4-neon' },
    },
  ];
  const obsMap = new Map(obsList.map((o) => [o.id, o]));

  const baseCtx = {
    kind: 'model' as const,
    key: 'claude-opus-5-5',
    baseVersion: 0,
    current: undefined as ProfileRecord | undefined,
    observations: obsMap,
    sourceKinds,
    familiesOf,
    callerId: 'm_gpt',
    callerModel: 'gpt-6.2-sol',
    now,
  };

  // 1. Cross-domain strength (domain omitted) succeeds!
  const okCross = validateProfileWrite({
    ...baseCtx,
    lines: {
      strengths: [{ text: '实现边界清晰且测试扎实', role: '实现', evidence: ['review:h1', 'review:h2'] }],
      cautions: [{ text: '实现阶段偶有约束偏差或边界缺陷', role: '实现', evidence: ['review:n1', 'review:n2'] }],
      review: [],
    },
  });
  assert.equal(okCross.strengths.length, 1);
  assert.equal(okCross.strengths[0]!.domain, undefined);
  assert.equal(okCross.cautions.length, 1);

  // 2. Domain-specific strength (domain provided) STILL rejects mismatched domain evidence!
  assert.throws(
    () => validateProfileWrite({
      ...baseCtx,
      lines: {
        strengths: [{ text: '单领域优势', role: '实现', domain: 'dom_a', evidence: ['review:h1', 'review:h2'] }],
        cautions: [],
        review: [],
      },
    }),
    /领域为 dom_b，与声明领域 dom_a 不一致/,
  );

  // 3. 复核·漏检 mixed with non-漏检 STILL rejects (requires 2 distinct confirmed post-merge fixes).
  assert.throws(
    () => validateProfileWrite({
      ...baseCtx,
      lines: {
        strengths: [],
        cautions: [{ text: '复核容易漏检', role: '复核', evidence: ['review:rm1', 'review:ro1'] }],
        review: [],
      },
    }),
    /复核·漏检，需要近 14 天内至少 2 次已确认的不同事后修复/,
  );

  // 3b. Regression (Finding 1): 2 member hand-notes with 复核·漏检 on 2 plans & 2 judges (0 confirmed fix cards)
  //     MUST be rejected by BOTH validateProfileWrite AND actionableEvidenceForModel!
  const memberMissedNotes: Observation[] = [
    {
      id: 'member:mm1', source: 'member', at: now - 2 * DAY, member: 'm_claude', model: 'claude-opus-5-5',
      role: '复核', kind: '漏检', sign: '-', domain: 'dom_a', link: '#chat-a/m1', note: '手记漏检 1',
      workId: 'plan_m1', judge: { member: 'm_gpt', model: 'gpt-6.2-sol' },
    },
    {
      id: 'member:mm2', source: 'member', at: now - DAY, member: 'm_claude', model: 'claude-opus-5-5',
      role: '复核', kind: '漏检', sign: '-', domain: 'dom_b', link: '#chat-b/m2', note: '手记漏检 2',
      workId: 'plan_m2', judge: { member: 'm_gemini', model: 'gemini-4-neon' },
    },
  ];
  const memberMissedMap = new Map([...obsMap, ...memberMissedNotes.map((o) => [o.id, o] as const)]);
  assert.throws(
    () => validateProfileWrite({
      ...baseCtx,
      observations: memberMissedMap,
      lines: {
        strengths: [],
        cautions: [{ text: '手记复核漏检', role: '复核', evidence: ['member:mm1', 'member:mm2'] }],
        review: [],
      },
    }),
    /复核·漏检，需要近 14 天内至少 2 次已确认的不同事后修复（当前 0 次已确认修复|0 次已确认修复/,
  );
  const actionMemberMissed = actionableEvidenceForModel({
    observations: memberMissedNotes,
    model: 'claude-opus-5-5',
    targetFamilies: ['anthropic'],
    familiesOf,
    sourceKinds,
    existing: undefined,
    now,
  });
  assert.deepEqual(actionMemberMissed.canWriteCautionRoles, []);
  assert.equal(actionMemberMissed.shouldWake, false);

  // 3c. Regression (Finding 3a): 1 highlight today + 1 highlight 15 days ago MUST be rejected consistently
  //     by BOTH validateProfileWrite AND actionableEvidenceForModel, while an unchanged active line
  //     (whose latest evidence is still within 14 days) is preserved when editing other sections.
  const staleObs: Observation = {
    id: 'review:h_old', source: 'review', at: now - 15 * DAY, member: 'm_claude', model: 'claude-opus-5-5',
    role: '实现', kind: '亮点', sign: '+', domain: 'dom_a', link: '#chat-a/old', note: '15 天前亮点',
    workId: 'w_old', judge: { member: 'm_gpt', model: 'gpt-6.2-sol' },
  };
  const todayObs: Observation = {
    id: 'review:h_today', source: 'review', at: now - HOUR, member: 'm_claude', model: 'claude-opus-5-5',
    role: '实现', kind: '亮点', sign: '+', domain: 'dom_a', link: '#chat-a/today', note: '今天亮点',
    workId: 'w_today', judge: { member: 'm_gemini', model: 'gemini-4-neon' },
  };
  const windowMap = new Map([...obsMap, [staleObs.id, staleObs], [todayObs.id, todayObs]]);
  assert.throws(
    () => validateProfileWrite({
      ...baseCtx,
      observations: windowMap,
      lines: {
        strengths: [{ text: '跨窗口拼接', role: '实现', evidence: ['review:h_old', 'review:h_today'] }],
        cautions: [],
        review: [],
      },
    }),
    /近 14 天内至少 2 个不同工作项/,
  );
  const actionStalePair = actionableEvidenceForModel({
    observations: [staleObs, todayObs],
    model: 'claude-opus-5-5',
    targetFamilies: ['anthropic'],
    familiesOf,
    sourceKinds,
    existing: undefined,
    now,
  });
  assert.equal(actionStalePair.canWriteStrength, false);
  assert.equal(actionStalePair.shouldWake, false);

  // Unchanged active line [15d ago, today] (latest within 14d, not demoted) survives when adding a caution.
  const existingWithOldAndFresh: ProfileRecord = {
    key: 'claude-opus-5-5', kind: 'model', families: ['anthropic'], version: 1,
    updatedAt: now - 5 * DAY, updatedBy: 'm_gpt', updatedByModel: 'gpt-6.2-sol',
    measured: { windowDays: 14, computedAt: now },
    lines: {
      strengths: [{ text: '既有未过期擅长', role: '实现', evidence: ['review:h_old', 'review:h_today'] }],
      cautions: [],
      review: [],
    },
    meta: '', summary: '', detail: '', caption: '', card: '', pending: [],
  };
  const keptActiveLine = validateProfileWrite({
    ...baseCtx,
    baseVersion: 1,
    current: existingWithOldAndFresh,
    observations: windowMap,
    lines: {
      strengths: existingWithOldAndFresh.lines.strengths,
      cautions: [{ text: '新增注意', role: '实现', evidence: ['review:n1', 'review:n2'] }],
      review: [],
    },
  });
  assert.equal(keptActiveLine.strengths.length, 1);
  assert.equal(keptActiveLine.cautions.length, 1);

  // 3d. Regression (Finding 3b): 2 confirmed 复核·漏检 fixes + 3 new non-漏检 复核 negative obs from 1 judge
  //     is writable as a combined group AND triggers wakeup with witness + fresh obs preserved!
  const revMissed1: Observation = {
    id: 'review:fix_a:fix:missed:m_claude', source: 'review', at: now - 5 * DAY, member: 'm_claude', model: 'claude-opus-5-5',
    role: '复核', kind: '漏检', sign: '-', domain: 'dom_a', link: '#chat-a/fa', note: '确认漏检 1',
    workId: 'fix_a', judge: { member: 'm_gpt', model: 'gpt-6.2-sol' },
  };
  const revMissed2: Observation = {
    id: 'review:fix_b:fix:missed:m_claude', source: 'review', at: now - 4 * DAY, member: 'm_claude', model: 'claude-opus-5-5',
    role: '复核', kind: '漏检', sign: '-', domain: 'dom_b', link: '#chat-b/fb', note: '确认漏检 2',
    workId: 'fix_b', judge: { member: 'm_gemini', model: 'gemini-4-neon' },
  };
  const extraReviewNegs: Observation[] = [1, 2, 3].map((i) => ({
    id: `member:rn${i}`, source: 'member', at: now - i * HOUR, member: 'm_claude', model: 'claude-opus-5-5',
    role: '复核', kind: '漏测试', sign: '-', domain: 'dom_a', link: `#chat-a/rn${i}`, note: `复核问题 ${i}`,
    workId: `w_rn_${i}`, judge: { member: 'm_gpt', model: 'gpt-6.2-sol' },
  }));
  const revComboObs = [revMissed1, revMissed2, ...extraReviewNegs];
  const revComboMap = new Map(revComboObs.map((o) => [o.id, o]));
  const combinedWrite = validateProfileWrite({
    ...baseCtx,
    observations: revComboMap,
    lines: {
      strengths: [],
      cautions: [{ text: '复核容易漏检且偶发漏测', role: '复核', evidence: revComboObs.map((o) => o.id) }],
      review: [],
    },
  });
  assert.equal(combinedWrite.cautions.length, 1);
  const existingRevMissed: ProfileRecord = {
    key: 'claude-opus-5-5', kind: 'model', families: ['anthropic'], version: 2,
    updatedAt: now - 3 * DAY, updatedBy: 'm_gpt', updatedByModel: 'gpt-6.2-sol',
    measured: { windowDays: 14, computedAt: now },
    lines: {
      strengths: [],
      cautions: [{ text: '复核漏检', role: '复核', evidence: [revMissed1.id, revMissed2.id] }],
      review: [],
    },
    meta: '', summary: '', detail: '', caption: '', card: '', pending: [],
  };
  const actionRevCombo = actionableEvidenceForModel({
    observations: revComboObs,
    model: 'claude-opus-5-5',
    targetFamilies: ['anthropic'],
    familiesOf,
    sourceKinds,
    existing: existingRevMissed,
    reviewedEvidenceIds: [revMissed1.id, revMissed2.id],
    now,
  });
  assert.deepEqual(actionRevCombo.canWriteCautionRoles, ['复核']);
  assert.equal(actionRevCombo.fresh.length, 3);
  assert.equal(actionRevCombo.shouldWake, true);

  // 3e. Regression (Finding 2): 21 highlights where newest 20 are from judge A and 21st is from judge B:
  //     displayEvidence (capped at 20) MUST keep judge B's 21st observation so the woken member can write!
  const judgeA20: Observation[] = Array.from({ length: 20 }, (_, i) => ({
    id: `review:ja_${String(i + 1).padStart(2, '0')}`, source: 'review', at: now - (i + 1) * 1000,
    member: 'm_claude', model: 'claude-opus-5-5', role: '实现', kind: '亮点', sign: '+',
    domain: 'dom_a', link: `#chat-a/ja_${i + 1}`, note: `亮点 A${i + 1}`,
    workId: `w_ja_${i + 1}`, judge: { member: 'm_gpt', model: 'gpt-6.2-sol' },
  }));
  const judgeB21: Observation = {
    id: 'review:jb_21', source: 'review', at: now - 5 * DAY,
    member: 'm_claude', model: 'claude-opus-5-5', role: '实现', kind: '亮点', sign: '+',
    domain: 'dom_b', link: '#chat-b/jb_21', note: '第二位判断人亮点',
    workId: 'w_jb_21', judge: { member: 'm_gemini', model: 'gemini-4-neon' },
  };
  const all21 = [...judgeA20, judgeB21];
  const action21 = actionableEvidenceForModel({
    observations: all21,
    model: 'claude-opus-5-5',
    targetFamilies: ['anthropic'],
    familiesOf,
    sourceKinds,
    existing: undefined,
    now,
  });
  assert.equal(action21.shouldWake, true);
  assert.equal(action21.qualifying.length, 21);
  assert.equal(action21.displayEvidence.length, 20);
  assert.ok(action21.displayEvidence.some((o) => o.id === 'review:jb_21'), '20-item display cap must retain the 2nd judge witness');
  // Writing using ONLY IDs present in displayEvidence MUST succeed!
  const writeFromDisplay = validateProfileWrite({
    ...baseCtx,
    observations: new Map(all21.map((o) => [o.id, o])),
    lines: {
      strengths: [{
        text: '跨判断人实现稳定',
        role: '实现',
        evidence: [action21.displayEvidence[0]!.id, 'review:jb_21'],
      }],
      cautions: [],
      review: [],
    },
  });
  assert.equal(writeFromDisplay.strengths.length, 1);

  // 4. actionableEvidenceForModel:
  //    - Model with 0 strengths & 2 cross-domain highlights & never-reviewed backlog (reviewedEvidenceIds undefined) -> wakes once!
  const actionFirst = actionableEvidenceForModel({
    observations: [obsList[0]!, obsList[1]!],
    model: 'claude-opus-5-5',
    targetFamilies: ['anthropic'],
    familiesOf,
    sourceKinds,
    existing: undefined,
    reviewedEvidenceIds: undefined,
    now,
  });
  assert.equal(actionFirst.canWriteStrength, true);
  assert.equal(actionFirst.fresh.length, 2);
  assert.equal(actionFirst.shouldWake, true);

  //    - Regression (Finding 4): After a cross-family reviewer inspected [h1, h2] and intentionally kept strengths empty,
  //      re-running with the exact same reviewedEvidenceIds MUST NOT wake again (fresh === 0)!
  const actionReviewedEmpty = actionableEvidenceForModel({
    observations: [obsList[0]!, obsList[1]!],
    model: 'claude-opus-5-5',
    targetFamilies: ['anthropic'],
    familiesOf,
    sourceKinds,
    existing: undefined,
    reviewedEvidenceIds: [obsList[0]!.id, obsList[1]!.id],
    now,
  });
  assert.equal(actionReviewedEmpty.canWriteStrength, false);
  assert.equal(actionReviewedEmpty.fresh.length, 0);
  assert.equal(actionReviewedEmpty.shouldWake, false);

  //    - Model with ONLY 1 cross-family judge across 3 works -> NOT actionable (zero empty wakeup)!
  const singleJudgeObs: Observation[] = [1, 2, 3].map((i) => ({
    id: `review:sj${i}`, source: 'review', at: now - i * 1000, member: 'm_claude', model: 'claude-opus-5-5',
    role: '实现', kind: '亮点', sign: '+', domain: 'dom_a', link: `#chat-a/${i}`,
    workId: `w_sj_${i}`, judge: { member: 'm_gpt', model: 'gpt-6.2-sol' },
  }));
  const actionSingleJudge = actionableEvidenceForModel({
    observations: singleJudgeObs,
    model: 'claude-opus-5-5',
    targetFamilies: ['anthropic'],
    familiesOf,
    sourceKinds,
    existing: undefined,
    now,
  });
  assert.equal(actionSingleJudge.canWriteStrength, false);
  assert.equal(actionSingleJudge.shouldWake, false);

  //    - Once model already has strengths citing h1+h2 (or reviewed [h1, h2] and left empty),
  //      2 new highlights don't churn yet; 3rd unreviewed highlight triggers wakeup!
  const populated: ProfileRecord = {
    key: 'claude-opus-5-5', kind: 'model', families: ['anthropic'], version: 2,
    updatedAt: now - 5 * HOUR, updatedBy: 'm_gpt', updatedByModel: 'gpt-6.2-sol',
    measured: { windowDays: 14, computedAt: now },
    lines: okCross,
    meta: '', summary: '', detail: '', caption: '', card: '', pending: [],
  };
  const extra1: Observation = {
    id: 'review:h3', source: 'review', at: now - 4 * HOUR, member: 'm_claude', model: 'claude-opus-5-5',
    role: '实现', kind: '亮点', sign: '+', domain: 'dom_c', link: '#chat-c/1', workId: 'w_10',
    judge: { member: 'm_gpt', model: 'gpt-6.2-sol' },
  };
  const extra2: Observation = {
    id: 'review:h4', source: 'review', at: now - 3 * HOUR, member: 'm_claude', model: 'claude-opus-5-5',
    role: '实现', kind: '亮点', sign: '+', domain: 'dom_c', link: '#chat-c/2', workId: 'w_11',
    judge: { member: 'm_gemini', model: 'gemini-4-neon' },
  };
  const extra3: Observation = {
    id: 'review:h5', source: 'review', at: now - 2 * HOUR, member: 'm_claude', model: 'claude-opus-5-5',
    role: '实现', kind: '亮点', sign: '+', domain: 'dom_d', link: '#chat-d/3', workId: 'w_12',
    judge: { member: 'm_gpt', model: 'gpt-6.2-sol' },
  };
  const actionBelow3 = actionableEvidenceForModel({
    observations: [obsList[0]!, obsList[1]!, extra1, extra2],
    model: 'claude-opus-5-5', targetFamilies: ['anthropic'], familiesOf, sourceKinds,
    existing: populated, reviewedEvidenceIds: [obsList[0]!.id, obsList[1]!.id], now,
  });
  assert.equal(actionBelow3.shouldWake, false);

  const actionDeclinedBelow3 = actionableEvidenceForModel({
    observations: [obsList[0]!, obsList[1]!, extra1, extra2],
    model: 'claude-opus-5-5', targetFamilies: ['anthropic'], familiesOf, sourceKinds,
    existing: undefined, reviewedEvidenceIds: [obsList[0]!.id, obsList[1]!.id], now,
  });
  assert.equal(actionDeclinedBelow3.shouldWake, false);

  const actionAt3 = actionableEvidenceForModel({
    observations: [obsList[0]!, obsList[1]!, extra1, extra2, extra3],
    model: 'claude-opus-5-5', targetFamilies: ['anthropic'], familiesOf, sourceKinds,
    existing: populated, reviewedEvidenceIds: [obsList[0]!.id, obsList[1]!.id], now,
  });
  assert.equal(actionAt3.shouldWake, true);
  assert.equal(actionAt3.fresh.length, 3);
});

test('same-family review does not count toward thresholds and 复核·漏检 requires 2 distinct post-merge fixes', () => {
  const now = Date.now();
  const familiesOf = (m: string | null | undefined) => {
    if (!m) return [];
    if (m.includes('claude')) return ['anthropic'];
    if (m.includes('gpt')) return ['openai'];
    if (m.includes('gemini')) return ['google'];
    return [];
  };
  const sourceKinds = new Map<'review' | 'turn', 'judgment' | 'fact'>([['review', 'judgment'], ['turn', 'fact']]);

  const obs = new Map<string, Observation>([
    // Same-family highlight (claude-sonnet-4 judging claude-opus-5-5) + 1 cross-family highlight -> only 1 cross-family!
    ['review:c1:highlight:eve', {
      id: 'review:c1:highlight:eve', source: 'review', at: now - 1000, member: 'ann', model: 'claude-opus-5-5',
      role: '实现', kind: '亮点', sign: '+', domain: 'top_d', link: '#chat-top_d/c1', note: '同系好评',
      workId: 'c1', judge: { member: 'eve', model: 'claude-sonnet-4' },
    }],
    ['review:c2:highlight:bob', {
      id: 'review:c2:highlight:bob', source: 'review', at: now - 1000, member: 'ann', model: 'claude-opus-5-5',
      role: '实现', kind: '亮点', sign: '+', domain: 'top_d', link: '#chat-top_d/c2', note: '跨系好评',
      workId: 'c2', judge: { member: 'bob', model: 'gpt-6.2-sol' },
    }],
    // Only 1 post-merge fix for 复核·漏检 (even if 2 judges signed the same fix card, workId is identical!).
    ['review:fix1:fix:missed:bob:a', {
      id: 'review:fix1:fix:missed:bob:a', source: 'review', at: now - 1000, member: 'bob', model: 'gpt-6.2-sol',
      role: '复核', kind: '漏检', sign: '-', domain: 'top_d', link: '#chat-top_d/fix1',
      workId: 'fix1', judge: { member: 'ann', model: 'claude-opus-5-5' },
    }],
    ['review:fix1:fix:missed:bob:b', {
      id: 'review:fix1:fix:missed:bob:b', source: 'review', at: now - 1000, member: 'bob', model: 'gpt-6.2-sol',
      role: '复核', kind: '漏检', sign: '-', domain: 'top_d', link: '#chat-top_d/fix1',
      workId: 'fix1', judge: { member: 'geo', model: 'gemini-4-neon' },
    }],
    // Second distinct post-merge fix (fix2) judged by geo.
    ['review:fix2:fix:missed:bob', {
      id: 'review:fix2:fix:missed:bob', source: 'review', at: now - 500, member: 'bob', model: 'gpt-6.2-sol',
      role: '复核', kind: '漏检', sign: '-', domain: 'top_d', link: '#chat-top_d/fix2',
      workId: 'fix2', judge: { member: 'geo', model: 'gemini-4-neon' },
    }],
  ]);

  // Same-family review does NOT count -> only 1 cross-family highlight -> rejected!
  assert.throws(() => validateProfileWrite({
    kind: 'model', key: 'claude-opus-5-5', baseVersion: 0, current: undefined,
    observations: obs, sourceKinds, familiesOf, callerId: 'bob', callerModel: 'gpt-6.2-sol', now,
    lines: {
      strengths: [{ text: '实现稳健', role: '实现', domain: 'top_d', evidence: ['review:c1:highlight:eve', 'review:c2:highlight:bob'] }],
      cautions: [], review: [],
    },
  }), /跨系列门槛/);

  // 2 judges on the SAME post-merge fix (same workId) -> only 1 distinct post-merge fix -> rejected!
  assert.throws(() => validateProfileWrite({
    kind: 'model', key: 'gpt-6.2-sol', baseVersion: 0, current: undefined,
    observations: obs, sourceKinds, familiesOf, callerId: 'ann', callerModel: 'claude-opus-5-5', now,
    lines: {
      strengths: [],
      cautions: [{ text: '容易漏检边界', role: '复核', evidence: ['review:fix1:fix:missed:bob:a', 'review:fix1:fix:missed:bob:b'] }],
      review: [],
    },
  }), /跨系列门槛/);

  // 2 distinct post-merge fixes (fix1, fix2) with 2 cross-family judges -> accepted!
  const ok = validateProfileWrite({
    kind: 'model', key: 'gpt-6.2-sol', baseVersion: 0, current: undefined,
    observations: obs, sourceKinds, familiesOf, callerId: 'ann', callerModel: 'claude-opus-5-5', now,
    lines: {
      strengths: [],
      cautions: [{ text: '复核边界测试易漏检', role: '复核', evidence: ['review:fix1:fix:missed:bob:a', 'review:fix2:fix:missed:bob'] }],
      review: [],
    },
  });
  assert.equal(ok.cautions.length, 1);
});

test('review source paginates beyond 100 records without silent truncation and throws on broken cursors', async () => {
  const now = Date.now();
  const makeRecord = (i: number): ReviewRecord => ({
    dir: '/tmp/repo',
    repo: 'repo-1',
    branch: 'main',
    commit: String(i).padStart(40, '0'),
    plan: `plan_${i}`,
    reviewer: 'mem_rev',
    card: `msg_card_${String(i).padStart(4, '0')}`,
    author: 'mem_author',
    topicId: 'top_work',
    turnId: 'turn_author',
    at: now - 10_000 + i,
    source: {},
    status: 'approved',
    signatures: [{ by: 'mem_rev', at: now - 5_000 + i, turnId: 'turn_rev', approved: true, text: 'ok', values: { tests: 'passed' } }],
    updates: [],
  });

  const all125 = Array.from({ length: 125 }, (_, i) => makeRecord(i + 1));
  let calls = 0;
  const pagedService: ReviewService = {
    list(opts) {
      calls++;
      const limit = opts?.limit ?? 50;
      const start = opts?.after ? all125.findIndex((r) => r.card === opts.after) + 1 : 0;
      const page = all125.slice(start, start + limit);
      return { items: page, next: start + page.length < all125.length ? page.at(-1)!.card : null };
    },
  };

  const fetched = await listAllReviews(pagedService);
  assert.equal(fetched.length, 125);
  assert.equal(calls, 2);

  // Broken cursor (loops back to same cursor) MUST throw rather than silently truncating or hanging.
  const loopingService: ReviewService = {
    list() {
      return { items: [makeRecord(1)], next: 'msg_card_0001' };
    },
  };
  await assert.rejects(listAllReviews(loopingService), /重复卡号|分页游标/);

  // Empty page with non-null next cursor MUST throw.
  const stalledService: ReviewService = {
    list() {
      return { items: [], next: 'stuck_cursor' };
    },
  };
  await assert.rejects(listAllReviews(stalledService), /空页/);

  // End-to-end rebuild with 125 paginated records from a review provider counts all 125 in measured.review!
  let records125: ReviewRecord[] = [];
  const provider: Plugin = {
    name: 'review-pages',
    start(ctx) {
      ctx.provide('review', {
        list(opts) {
          const limit = Math.min(100, opts?.limit ?? 50);
          const start = opts?.after ? records125.findIndex((r) => r.card === opts.after) + 1 : 0;
          const page = records125.slice(start, start + limit);
          return { items: page, next: start + page.length < records125.length ? page.at(-1)!.card : null };
        },
      });
    },
  };
  const t = await testHost(undefined, [provider]);
  try {
    const entry = t.host.runtime.get('entry');
    const topic = t.topics.create({ title: 'Scale Test' });
    const author = t.members.save({ name: 'Author', handle: 'author', adapter: 'echo' });
    const rev = t.members.save({ name: 'Reviewer', handle: 'reviewer', adapter: 'echo' });
    records125 = Array.from({ length: 125 }, (_, i) => ({
      ...makeRecord(i + 1),
      author: author.id,
      reviewer: rev.id,
      topicId: topic.id,
      signatures: [{ by: rev.id, at: now - 5_000 + i, turnId: 'turn_rev', approved: true, text: 'ok', values: { tests: 'passed' } }],
    }));
    const models = t.host.runtime.get('models');
    Object.assign(models, {
      turnModel: (turnId: string) => (turnId === 'turn_author' ? 'claude-opus-5-5' : turnId === 'turn_rev' ? 'gpt-6.2-sol' : null),
    });

    await entry.invoke('profiles.rebuild', { since: now - DAY });
    const stats = await entry.invoke('profiles.get', { model: 'claude-opus-5-5' }) as {
      measured: { review?: { submitted: number; firstPassApproved: number; reviewerTestsPassed: number } };
    };
    assert.deepEqual(stats.measured.review, { submitted: 125, firstPassApproved: 125, reviewerTestsPassed: 125 });
  } finally {
    await t.close();
  }
});

test('a pass over the reviews gives way to other work and reads turns only for the relayer held to account', async () => {
  let ctx: Ctx | undefined, records: ReviewRecord[] = [];
  const provider: Plugin = {
    name: 'review-relayed',
    start(own) {
      ctx = own;
      own.provide('review', {
        list(opts) {
          for (const until = performance.now() + 10; performance.now() < until;);   // a page of a long history
          const start = opts?.after ? records.findIndex((r) => r.card === opts.after) + 1 : 0;
          const items = records.slice(start, start + 100);
          return { items, next: start + items.length < records.length ? items.at(-1)!.card : null };
        },
      });
    },
  };
  const t = await testHost(undefined, [provider]);
  try {
    const now = Date.now(), topic = t.topics.create({ title: 'Relayed work' });
    const [author, relayer, reviewer] = ['author', 'relayer', 'reviewer'].map((handle) => t.members.save({ name: handle, handle, adapter: 'echo' }));
    const wish = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: OWNER_ID }, content: 'What is wanted' });
    const handover = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: relayer!.id }, content: 'What was passed on' });
    t.host.runtime.get('store').db.prepare(`INSERT INTO a2a_turns (id, topic_id, member_id, status, origin, reply_id, started_at, ended_at, session_id, model, trace, usage)
      VALUES ('turn_relayer', ?, ?, 'completed', 'host', 'msg_other', ?, ?, 'fixture', 'relayer-model', '{}', NULL)`)
      .run(topic.id, relayer!.id, handover.createdAt - 1000, handover.createdAt + 1000);
    records = Array.from({ length: 250 }, (_, i): ReviewRecord => ({
      dir: '/tmp/repo', repo: 'repo-1', branch: 'main', commit: String(i).padStart(40, '0'), plan: 'plan_none', reviewer: reviewer!.id,
      card: `msg_card_${String(i).padStart(4, '0')}`, author: author!.id, topicId: topic.id, at: now + i,
      source: { message: `chat-${topic.id}/${wish.id}`, assignment: `chat-${topic.id}/${handover.id}` },
      status: i ? 'approved' : 'rejected', updates: [],
      signatures: [{ by: reviewer!.id, at: now + i, approved: i > 0, text: 'read', values: i ? {} : { stage: '转述', reason: '遗漏', source: wish.id } }],
    }));
    const reads: unknown[] = [], turns = t.a2a.turns;
    t.a2a.turns = (id, opts) => { reads.push(opts); return turns(id, opts); };
    let others = 0, on = true;
    const other = () => { others++; if (on) setImmediate(other); };
    setImmediate(other);
    const found = await extractReviewObservations(ctx!, 0);
    on = false;

    assert.equal(found.length, 251);
    const [relayed, ...more] = found.filter((obs) => obs.role === '转述');
    assert.equal(more.length, 0);
    assert.deepEqual([relayed!.member, relayed!.model, relayed!.client, relayed!.sign], [relayer!.id, 'relayer-model', 'echo', '-']);
    assert.ok(others >= 2, 'other work runs between the pages');
    assert.deepEqual(reads, [{ memberId: relayer!.id, limit: 200, summary: true }]);
  } finally {
    await t.close();
  }
});

test('validateFamilyTagUpdate enforces cold-start bootstrap, steady-state anti-spoofing, and 2 independent verifiers', () => {
  const now = Date.now();
  const known: Record<string, string[]> = {
    'claude-opus-5-5': ['anthropic'],
    'gpt-6.2-sol': ['openai'],
    'gpt-6.2-astra': ['openai'],
    'gemini-4-neon': ['google'],
  };
  const familiesOf = (m: string | null | undefined) => (m ? known[m] ?? [] : []);
  const makeRecord = (patch: Partial<ProfileRecord>): ProfileRecord => ({
    key: 'fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium',
    kind: 'model',
    families: [],
    version: 1,
    updatedAt: now,
    updatedBy: 'pinion',
    updatedByModel: 'fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium',
    measured: { windowDays: 14, computedAt: now },
    lines: { strengths: [], cautions: [], review: [] },
    meta: '',
    summary: '',
    detail: '', caption: '', card: '', pending: [],
    ...patch,
  });

  // Invalid tags rejected.
  assert.throws(() => validateFamilyTagUpdate({
    key: 'custom-model', inputFamilies: [], current: undefined, bootstrapped: true,
    familiesOf, callerId: OWNER_ID, callerModel: null, now,
  }), /非空数组/);
  assert.throws(() => validateFamilyTagUpdate({
    key: 'custom-model', inputFamilies: ['bad tag!'], current: undefined, bootstrapped: true,
    familiesOf, callerId: OWNER_ID, callerModel: null, now,
  }), /无效的系列标签/);

  // Cold-start bootstrap (bootstrapped: false, empty familiesOf):
  // - self cannot confirm;
  // - 2 members on the SAME model cannot bootstrap-promote;
  // - 2 distinct members on 2 DIFFERENT models promote!
  const emptyFamilies = () => [];
  const boot0 = validateFamilyTagUpdate({
    key: 'claude-opus-5-5', inputFamilies: ['anthropic'], current: undefined, bootstrapped: false,
    familiesOf: emptyFamilies, callerId: 'clay', callerModel: 'claude-opus-5-5', now,
  });
  assert.equal(boot0.verifiedFamilies, undefined);
  assert.deepEqual(boot0.pendingFamilies?.confirmers, []);

  const bootRec0 = makeRecord({ key: 'claude-opus-5-5', pendingFamilies: boot0.pendingFamilies });
  const boot1 = validateFamilyTagUpdate({
    key: 'claude-opus-5-5', inputFamilies: ['anthropic'], current: bootRec0, bootstrapped: false,
    familiesOf: emptyFamilies, callerId: 'dex', callerModel: 'gpt-6.2-sol', now: now + 100,
  });
  assert.equal(boot1.verifiedFamilies, undefined);
  assert.equal(boot1.pendingFamilies?.confirmers.length, 1);

  const bootRec1 = makeRecord({ key: 'claude-opus-5-5', pendingFamilies: boot1.pendingFamilies });
  const bootSameModel = validateFamilyTagUpdate({
    key: 'claude-opus-5-5', inputFamilies: ['anthropic'], current: bootRec1, bootstrapped: false,
    familiesOf: emptyFamilies, callerId: 'dex2', callerModel: 'gpt-6.2-sol', now: now + 200,
  });
  assert.equal(bootSameModel.verifiedFamilies, undefined);

  const boot2 = validateFamilyTagUpdate({
    key: 'claude-opus-5-5', inputFamilies: ['anthropic'], current: bootRec1, bootstrapped: false,
    familiesOf: emptyFamilies, callerId: 'pollux', callerModel: 'gemini-4-neon', now: now + 300,
  });
  assert.deepEqual(boot2.verifiedFamilies, ['anthropic']);
  assert.equal(boot2.pendingFamilies, undefined);

  // Steady-state (bootstrapped: true): self-proposal saves pendingFamilies with 0 confirmers (not verified yet).
  const target = 'fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium';
  const step1 = validateFamilyTagUpdate({
    key: target, inputFamilies: ['Cognition', 'Anthropic', 'anthropic'], current: undefined, bootstrapped: true,
    familiesOf, callerId: 'pinion', callerModel: target, now,
  });
  assert.equal(step1.verifiedFamilies, undefined);
  assert.deepEqual(step1.pendingFamilies?.families, ['anthropic', 'cognition']);
  assert.deepEqual(step1.pendingFamilies?.confirmers, []);

  // Unverified model cannot act as confirmer once bootstrapped!
  const rec1 = makeRecord({ pendingFamilies: step1.pendingFamilies });
  const unverifiedAttempt = validateFamilyTagUpdate({
    key: target, inputFamilies: ['anthropic', 'cognition'], current: rec1, bootstrapped: true,
    familiesOf, callerId: 'sprocket', callerModel: 'swe-2-high', now: now + 500,
  });
  assert.equal(unverifiedAttempt.verifiedFamilies, undefined);
  assert.deepEqual(unverifiedAttempt.pendingFamilies?.confirmers, []);

  // Single colluding member (anthropic) proposing fake ['cognition'] gets only 1/2 -> stays unverified!
  const clayAttempt = validateFamilyTagUpdate({
    key: target, inputFamilies: ['cognition'], current: rec1, bootstrapped: true,
    familiesOf, callerId: 'clay', callerModel: 'claude-opus-5-5', now: now + 1000,
  });
  assert.equal(clayAttempt.verifiedFamilies, undefined);
  assert.deepEqual(clayAttempt.pendingFamilies?.families, ['cognition']);
  assert.equal(clayAttempt.pendingFamilies?.confirmers.length, 1);

  // Legitimate Verifier #1 (openai) confirms ['anthropic', 'cognition'] -> 1/2 pending.
  const step2 = validateFamilyTagUpdate({
    key: target, inputFamilies: ['anthropic', 'cognition'], current: rec1, bootstrapped: true,
    familiesOf, callerId: 'dex', callerModel: 'gpt-6.2-sol', now: now + 2000,
  });
  assert.equal(step2.verifiedFamilies, undefined);
  assert.equal(step2.pendingFamilies?.confirmers.length, 1);

  // Same-family Verifier #2 (another openai member) does NOT promote -> still pending!
  const rec2 = makeRecord({ pendingFamilies: step2.pendingFamilies });
  const sameFamilySecond = validateFamilyTagUpdate({
    key: target, inputFamilies: ['anthropic', 'cognition'], current: rec2, bootstrapped: true,
    familiesOf, callerId: 'vela', callerModel: 'gpt-6.2-astra', now: now + 3000,
  });
  assert.equal(sameFamilySecond.verifiedFamilies, undefined);
  assert.equal(sameFamilySecond.pendingFamilies?.confirmers.length, 2);

  // Self cannot overwrite pending proposal once independent confirmers exist.
  assert.throws(() => validateFamilyTagUpdate({
    key: target, inputFamilies: ['banana'], current: rec2, bootstrapped: true,
    familiesOf, callerId: 'pinion', callerModel: target, now: now + 3500,
  }), /已有独立成员提交/);

  // Independent Verifier #2 (google, disjoint from openai and from ['anthropic', 'cognition']) promotes to verified!
  const step3 = validateFamilyTagUpdate({
    key: target, inputFamilies: ['anthropic', 'cognition'], current: rec2, bootstrapped: true,
    familiesOf, callerId: 'pollux', callerModel: 'gemini-4-neon', now: now + 4000,
  });
  assert.deepEqual(step3.verifiedFamilies, ['anthropic', 'cognition']);
  assert.equal(step3.pendingFamilies, undefined);

  // Once verified, same-family / self cannot modify families.
  const recVerified = makeRecord({ families: ['anthropic', 'cognition'], verifiedFamilies: ['anthropic', 'cognition'] });
  assert.throws(() => validateFamilyTagUpdate({
    key: target, inputFamilies: ['banana'], current: recVerified, bootstrapped: true,
    familiesOf, callerId: 'clay', callerModel: 'claude-opus-5-5', now: now + 5000,
  }), /不能自己修改所属系列/);

  // A lone independent verifier proposing a revision preserves existing verifiedFamilies while pending (no DoS).
  const revision1 = validateFamilyTagUpdate({
    key: target, inputFamilies: ['anthropic', 'cognition', 'moonshot'], current: recVerified, bootstrapped: true,
    familiesOf, callerId: 'dex', callerModel: 'gpt-6.2-sol', now: now + 6000,
  });
  assert.deepEqual(revision1.verifiedFamilies, ['anthropic', 'cognition']);
  assert.deepEqual(revision1.pendingFamilies?.families, ['anthropic', 'cognition', 'moonshot']);

  // Owner immediately verifies any valid family tag.
  const ownerSet = validateFamilyTagUpdate({
    key: 'swe-2-high', inputFamilies: ['cognition'], current: undefined, bootstrapped: true,
    familiesOf, callerId: OWNER_ID, callerModel: null, now: now + 7000,
  });
  assert.deepEqual(ownerSet.verifiedFamilies, ['cognition']);
  assert.equal(ownerSet.pendingFamilies, undefined);
});

test('model-profiles follows the review service across providers and reloads, not a plugin name', { timeout: 60_000 }, async () => {
  const source = testDirectory('review-provider-');
  writeFileSync(join(source, 'plugin.yaml'), 'pluginId: review-provider\nname: Review provider fixture\nruntime:\n  entrypoint: index.mjs\n');
  writeFileSync(join(source, 'index.mjs'), `export default () => ({ name: 'review-provider', start(ctx) {
    ctx.provide('review', { list() { globalThis.reviewProviderReads = (globalThis.reviewProviderReads ?? 0) + 1; return { items: [], next: null }; } });
  } });`);
  const reads = () => (globalThis as { reviewProviderReads?: number }).reviewProviderReads ?? 0;
  const t = await testHost();
  try {
    const entry = t.host.runtime.get('entry');
    const profileTopic = t.topics.all().find((topic) => topic.plugin === 'model-profiles')!;
    const reviewAvailable = async () => ((await entry.invoke('profiles.book', {})) as ProfilesBook).sources.review;
    assert.equal(await reviewAvailable(), false, 'the host ships no review provider');

    await entry.invoke('host.plugin_install', { source: { kind: 'local-directory', path: source } });
    await until(() => reads() > 0, 'a differently named provider to be read');
    assert.equal(await reviewAvailable(), true, 'a differently named provider should be reported available');

    const before = reads();
    await entry.invoke('host.plugin_reload', { name: 'review-provider' });
    await until(() => reads() > before, 'the reloaded provider instance to be read again');
    assert.equal(await reviewAvailable(), true);

    await entry.invoke('host.plugin_switch', { name: 'review-provider', action: 'disable' });
    assert.equal(await reviewAvailable(), false, 'review source reported as unavailable after the provider stops');
    assert.equal(existsSync(join(profileTopic.dir, 'data', 'profiles.json')), false, 'plugin changes must not write profiles.json');
  } finally {
    await t.close();
  }
});

test('the page row shows evidence counts and folds 待复核 into its own expand area, while profiles.get keeps evidence IDs', () => {
  const now = Date.now();
  const record = {
    key: 'gpt-6.2-sol', kind: 'model' as const, families: ['openai'], version: 5, updatedAt: now,
    measured: { windowDays: 14, computedAt: now },
    lines: {
      strengths: [{ text: '先定位根因再小范围改动', role: '实现' as const, evidence: ['review:a', 'review:b', 'review:c'] }],
      cautions: [],
      review: [
        { text: '曾沿用旧规则被打回', role: '实现' as const, domain: 'top_d', evidence: ['review:d'], reason: '仅 1 位判断人' },
        { text: 'OpenAI GPT-6.2，定位日常编程', evidence: [], selfDescribed: true },
      ],
    },
  };
  const card = renderProfileCard(record);
  assert.match(card, /- 先定位根因再小范围改动（证据 3 条）/);
  assert.doesNotMatch(card, /review:a|<sub>|曾沿用旧规则|定位日常编程/);
  assert.equal(renderProfileCaption(record), 'gpt-6.2-sol · openai · v5 · 待复核 2 条');
  // A domain is a topic reference: the page shows the topic's current title.
  assert.deepEqual(renderProfilePending(record), [
    { text: '曾沿用旧规则被打回（#chat-top_d · 仅 1 位判断人 · 证据 1 条）' },
    { text: 'OpenAI GPT-6.2，定位日常编程（自述）' },
  ]);
  assert.match(renderProfileDetail({ ...record, updatedBy: 'm' }, (id) => id), /review:a、review:b、review:c/);
});

test('ProfilesStore incremental SQLite observation writes avoid full rewrites and support delta deletes', () => {
  const dir = testDirectory('mp-sqlite-store-');
  const topicDir = join(dir, 'topic');
  const dataDir = join(dir, 'data');
  const store = new ProfilesStore(topicDir, dataDir);
  const now = Date.now();
  try {
    // Seed 1,500 existing observations via replaceAllObservations.
    const initial = new Map<string, Observation>();
    for (let i = 0; i < 1500; i++) {
      const obs: Observation = {
        id: `turn:seed_${i}`, source: 'turn', at: now - (1500 - i) * 1000,
        member: 'm_dev', model: 'gpt-6.2-sol', client: 'codex', role: '执行', kind: 'completed',
        sign: '·', domain: 'top_d', link: `#chat-top_d/msg_${i}`, workId: null,
        meta: { durationMs: 1200, replyId: `msg_${i}`, status: 'completed' },
      };
      initial.set(obs.id, obs);
    }
    store.replaceAllObservations(initial);
    const dbSizeAfterSeed = statSync(store.observationsPath).size;
    assert.ok(dbSizeAfterSeed > 200_000, 'seeded DB should be > 200KB');
    const dbMtimeBefore = statSync(store.observationsPath).mtimeMs;

    // Incremental single-row upsert should write only a tiny WAL delta, NOT rewrite the main DB file!
    const added: Observation = {
      id: 'turn:inc_1', source: 'turn', at: now,
      member: 'm_dev', model: 'gpt-6.2-sol', client: 'codex', role: '执行', kind: 'completed',
      sign: '·', domain: 'top_d', link: '#chat-top_d/msg_inc_1', workId: null,
      meta: { durationMs: 900, replyId: 'msg_inc_1', status: 'completed' },
    };
    const updated: Observation = { ...initial.get('turn:seed_0')!, note: 'updated' };
    store.applyObservationDelta([added, updated], ['turn:seed_1']);

    const walPath = `${store.observationsPath}-wal`;
    const walBytes = existsSync(walPath) ? statSync(walPath).size : 0;
    assert.ok(walBytes < 64_000, `incremental delta WAL should stay small, got ${walBytes} bytes`);
    assert.equal(statSync(store.observationsPath).mtimeMs, dbMtimeBefore, 'main SQLite file must not be rewritten on small delta');
    assert.equal(existsSync(join(dataDir, 'observations.json')), false, 'no legacy observations.json created');
  } finally {
    store.close();
  }

  // Reopen fresh store and verify exact persisted state.
  const reopened = new ProfilesStore(topicDir, dataDir);
  try {
    const loaded = reopened.readObservationsIndex();
    assert.equal(loaded.size, 1500);
    assert.equal(loaded.has('turn:inc_1'), true);
    assert.equal(loaded.has('turn:seed_1'), false);
    assert.equal(loaded.get('turn:seed_0')?.note, 'updated');
  } finally {
    reopened.close();
  }
});

test('profiles.get and profiles.book compute stats on read without ever rewriting profiles.json on observations or rebuild', async () => {
  const t = await testHost();
  try {
    const entry = t.host.runtime.get('entry');
    const profileTopic = t.topics.all().find((topic) => topic.plugin === 'model-profiles')!;
    const workTopic = t.topics.create({ title: 'OnDemand' });
    const dev = t.members.save({ name: 'Dev', handle: 'dev', adapter: 'echo' });

    await entry.invoke('profiles.write', {
      model: 'gpt-6.2-sol',
      baseVersion: 0,
      families: ['openai'],
      lines: { strengths: [], cautions: [], review: [{ text: '基线', evidence: [] }] },
    });
    const profilesFile = join(profileTopic.dir, 'data', 'profiles.json');
    const beforeStat = statSync(profilesFile);
    const beforeRaw = readFileSync(profilesFile, 'utf8');

    const now = Date.now();
    t.host.runtime.emitPhase('turn.ended', {
      turn: {
        id: 't_ondemand_1', topicId: workTopic.id, memberId: dev.id, replyId: 'r_od_1',
        model: 'gpt-6.2-sol', status: 'completed', startedAt: now - 3000, endedAt: now - 1000,
      },
    } as never);

    // profiles.json inode and content must NEVER change on observations!
    assert.equal(statSync(profilesFile).ino, beforeStat.ino, 'profiles.json inode must not change on turn.ended');
    assert.equal(readFileSync(profilesFile, 'utf8'), beforeRaw);

    // Yet profiles.get and profiles.book MUST return up-to-date measured stats and observation counts immediately!
    const byModel = await entry.invoke('profiles.get', { model: 'gpt-6.2-sol' }) as {
      measured: { turns?: { total: number; completed: number } };
      profile: ProfileRecord;
    };
    assert.equal(byModel.measured.turns?.total, 1);
    assert.equal(byModel.measured.turns?.completed, 1);
    assert.equal(byModel.profile.measured.turns?.total, 1);
    assert.match(byModel.profile.detail, /完成 1/);

    const liveBook = await entry.invoke('profiles.book', {}) as ProfilesBook;
    assert.equal(liveBook.stats.find((s) => s.l === '观察索引')?.v, 1);
    assert.equal(liveBook.models[0]?.measured.turns?.completed, 1);
    assert.match(liveBook.models[0]!.card, /完成 1/);

    const byMember = await entry.invoke('profiles.get', { member: dev.id }) as {
      measured: { turns?: { total: number } };
      clientMeasured: { turns?: { total: number } };
      profile: ProfileRecord;
    };
    assert.equal(byMember.measured.turns?.total, 1);
    assert.equal(byMember.clientMeasured.turns?.total, 1);
    assert.equal(byMember.profile.measured.turns?.total, 1);

    // profiles.rebuild and plugin_reload also must NEVER rewrite profiles.json!
    await entry.invoke('profiles.rebuild', {});
    assert.equal(statSync(profilesFile).ino, beforeStat.ino, 'profiles.rebuild must not rewrite profiles.json');
    await entry.invoke('host.plugin_reload', { name: 'model-profiles' });
    assert.equal(statSync(profilesFile).ino, beforeStat.ino, 'plugin reload must not rewrite profiles.json');
    assert.equal(readFileSync(profilesFile, 'utf8'), beforeRaw);
  } finally {
    await t.close();
  }
});

test('migrate-model-profiles-book strips derived fields, removes legacy view.json, and updates topic.json when requested', () => {
  const home = testDirectory('mp-book-migrate-');
  const topicDir = join(home, 'topics', 'top_profiles_legacy');
  const dataDir = join(topicDir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const now = Date.now();

  const legacyBook = {
    schemaVersion: 1,
    updatedAt: now - 5000,
    sources: { turn: true, mismatch: true, plan: true, member: true, review: true },
    stats: [{ l: '模型画像', v: 1 }, { l: '观察索引', v: 999 }],
    noModels: false,
    noClients: true,
    models: [
      {
        key: 'claude-opus-5-5',
        kind: 'model',
        families: ['anthropic'],
        verifiedFamilies: ['anthropic'],
        version: 4,
        updatedAt: now - 10_000,
        updatedBy: 'owner',
        updatedByModel: null,
        measured: { windowDays: 14, computedAt: now - 5000, turns: { total: 10, completed: 10, failed: 0, canceled: 0, failuresByClass: {}, inPlaceRetries: 0, avgDurationMs: 1000 } },
        lines: { strengths: [], cautions: [], review: [{ text: '基线', evidence: [], selfDescribed: true }] },
        meta: 'v4',
        summary: 'anthropic',
        detail: 'old detail',
        caption: 'old caption',
        card: 'old card',
        pending: [{ text: '基线（自述）' }],
      },
    ],
    clients: [],
  };
  const profilesPath = join(dataDir, 'profiles.json');
  const viewPath = join(topicDir, 'view.json');
  const topicJsonPath = join(topicDir, 'topic.json');
  writeFileSync(profilesPath, `${JSON.stringify(legacyBook, null, 2)}\n`);
  writeFileSync(viewPath, `${JSON.stringify({ version: 1, data: { profiles: { file: 'data/profiles.json' } }, blocks: [] }, null, 2)}\n`);
  writeFileSync(topicJsonPath, `${JSON.stringify({ id: 'top_profiles_legacy', plugin: 'model-profiles', view: { main: 'topic:local', panel: 'chat' } }, null, 2)}\n`);

  // Preview touches nothing.
  const preview = migrateProfilesBook(home, { apply: false, offlineTopicView: true, now });
  assert.equal(preview.applied, false);
  assert.equal(preview.topics.length, 1);
  assert.equal(preview.topics[0]!.profilesChanged, true);
  assert.equal(preview.topics[0]!.removedViewJson, true);
  assert.equal(preview.topics[0]!.updatedTopicView, true);
  assert.equal(existsSync(viewPath), true);

  // Apply strips derived fields, backs up originals, removes legacy view.json, and updates topic.json.
  const applied = migrateProfilesBook(home, { apply: true, offlineTopicView: true, now });
  assert.equal(applied.applied, true);
  assert.ok(applied.backupDir && existsSync(join(applied.backupDir, 'topics', 'top_profiles_legacy', 'data', 'profiles.json')));
  assert.ok(existsSync(join(applied.backupDir!, 'topics', 'top_profiles_legacy', 'view.json')));
  assert.equal(existsSync(viewPath), false);

  const migratedBook = JSON.parse(readFileSync(profilesPath, 'utf8')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(migratedBook).sort(), ['clients', 'models', 'schemaVersion']);
  const model = (migratedBook.models as Record<string, unknown>[])[0]!;
  assert.equal(model.key, 'claude-opus-5-5');
  assert.deepEqual(model.verifiedFamilies, ['anthropic']);
  assert.equal(model.version, 4);
  for (const derived of ['families', 'measured', 'meta', 'summary', 'detail', 'caption', 'card', 'pending']) {
    assert.equal(derived in model, false);
  }
  const migratedTopic = JSON.parse(readFileSync(topicJsonPath, 'utf8')) as { view: { main: string; panel: string } };
  assert.deepEqual(migratedTopic.view, { main: 'model-profiles.board', panel: 'chat' });

  // Second run is a clean no-op.
  const again = migrateProfilesBook(home, { apply: true, offlineTopicView: true, now });
  assert.equal(again.applied, false);
  assert.equal(again.topics.length, 0);
});

test('migrate-model-profiles-observations converts legacy observations.json into observations.sqlite cleanly', () => {
  const home = testDirectory('mp-obs-migrate-');
  const dataDir = join(home, 'data', 'model-profiles');
  mkdirSync(dataDir, { recursive: true });
  const now = Date.now();
  const legacy: Observation[] = [
    {
      id: 'turn:a', source: 'turn', at: now - 2000, member: 'm1', model: 'gpt-6.2-sol', client: 'codex',
      role: '执行', kind: 'completed', sign: '·', domain: 'top_1', link: '#chat-top_1/m1', workId: null,
    },
    {
      id: 'turn:a', source: 'turn', at: now - 1000, member: 'm1', model: 'gpt-6.2-sol', client: 'codex',
      role: '执行', kind: 'completed', sign: '·', domain: 'top_1', link: '#chat-top_1/m1', note: 'latest', workId: null,
    },
    {
      id: 'review:c1:highlight:m2', source: 'review', at: now - 500, member: 'm1', model: 'gpt-6.2-sol', client: 'codex',
      role: '实现', kind: '亮点', sign: '+', domain: 'top_1', link: '#chat-top_1/c1', note: '清晰', workId: 'c1',
      judge: { member: 'm2', model: 'claude-opus-5-5' },
    },
  ];
  const legacyPath = join(dataDir, 'observations.json');
  writeFileSync(legacyPath, `${JSON.stringify(legacy, null, 2)}\n`);

  // Preview mode touches nothing.
  const preview = migrateObservationsIndex(home, { apply: false, now });
  assert.equal(preview.sourceExists, true);
  assert.equal(preview.rawRows, 3);
  assert.equal(preview.uniqueRows, 2);
  assert.equal(preview.applied, false);
  assert.equal(existsSync(join(dataDir, 'observations.sqlite')), false);

  // Apply mode creates backup + SQLite DB and removes legacy file when requested.
  const applied = migrateObservationsIndex(home, { apply: true, removeSource: true, now });
  assert.equal(applied.applied, true);
  assert.equal(applied.uniqueRows, 2);
  assert.equal(applied.removedSource, true);
  assert.equal(existsSync(legacyPath), false);
  assert.ok(applied.backupPath && existsSync(applied.backupPath));
  assert.equal(existsSync(applied.targetPath), true);

  const store = new ProfilesStore(join(home, 'topic'), dataDir);
  try {
    const loaded = store.readObservationsIndex();
    assert.equal(loaded.size, 2);
    assert.equal(loaded.get('turn:a')?.note, 'latest');
    assert.equal(loaded.get('review:c1:highlight:m2')?.note, '清晰');
  } finally {
    store.close();
  }
});
