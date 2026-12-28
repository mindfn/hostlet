import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readPluginPackage } from '../src/core/plugins/plugin-manifest.ts';
import { readJson, writeJson } from '../src/core/util.ts';
import { recoveryPlugin } from '../src/plugins/recovery/index.ts';
import { runSessionMcp, testDirectory, testHost, until, writePluginSettings } from './helpers.ts';
import type { Instance, InstanceContext } from '../src/core/types.ts';

const owner = { kind: 'member', id: 'owner' } as const;
const manifestDir = fileURLToPath(new URL('../src/plugins/recovery', import.meta.url));
type T = Awaited<ReturnType<typeof testHost>>;

// A no-network fixture client: a turn carrying `!fail` fails once, everything else answers OK.
// Local login has two pools: A (fixture-x, and any member without a model) is used up, B (fixture-y) is free.
let failuresLeft = 1;
const fixtureQuota = async (ctx?: { key?: unknown }) => ctx?.key ? [] : [
  { label: 'A', usedPercent: 100, models: ['fixture-x'] },
  { label: 'B', usedPercent: 10, models: ['fixture-y'] },
];
const fixtureOpen = (ctx: InstanceContext): Instance => ({
  async start() { return 'session-' + Math.random().toString(36).slice(2); },
  send(input) {
    const fail = failuresLeft > 0 && input.text.includes('!fail');
    if (fail) failuresLeft -= 1;
    const pace = input.text.includes('!slow') ? 800 : 10;
    setTimeout(() => {
      if (!fail) ctx.emit({ type: 'text', turn: input.turnId, delta: 'OK' });
      ctx.emit({
        type: 'turn_end', turn: input.turnId, outcome: fail ? 'failed' : 'completed',
        ...(fail ? { error: 'fixture call failed' } : {}),
      });
    }, pace);
  },
  async interrupt() {},
  answer() {},
  async stop() {},
});

async function boot(probeOptions?: NonNullable<Parameters<typeof recoveryPlugin>[2]>) {
  failuresLeft = 1;
  const home = testDirectory('recovery-relay-');
  if (probeOptions) {
    writeJson(join(home, 'settings.json'), { 'plugins.disabled': ['recovery'] });
    if (!readJson<{ endpoints?: unknown }>(join(home, 'data', 'recovery', 'settings.json'), {}).endpoints) {
      writePluginSettings(home, 'recovery', { endpoints: ['http://127.0.0.1:9/injected'] });
    }
  } else {
    writePluginSettings(home, 'recovery', { endpoints: [] });
  }
  const t = await testHost(home);
  if (probeOptions) {
    await t.host.runtime.unload('recovery');
    const { manifest } = readPluginPackage(manifestDir);
    await t.host.runtime.load(recoveryPlugin(t.host.home, {
      id: 'recovery', dir: manifestDir, manifest,
      config: {
        get: (key) => t.config.get('plugin:recovery', key, { owner: 'recovery' }),
        all: () => t.config.all('plugin:recovery', { owner: 'recovery' }) as never,
        set: (key, value) => t.config.set('plugin:recovery', key, value, { owner: 'recovery' }),
        declare: (fields) => t.config.declare({ scope: 'plugin:recovery', owner: 'recovery', fields }),
        applyOperation: async () => ({ saved: true as const, scope: 'plugin:recovery' }),
      },
      secrets: { get: (key) => t.config.get('plugin:recovery', key, { owner: 'recovery', includeSecret: true }) },
      topic: () => { throw new Error('unused'); },
      reload: () => {},
    }, probeOptions));
  }
  const entry = t.host.runtime.get('entry');
  const echo = t.instances.adapters().find((one) => one.name === 'echo')!.adapter;
  t.registerAdapter('fixture', {
    ...echo,
    title: 'Fixture client',
    protocols: ['openai'],
    append: false,
    options: async () => [{ key: 'model', kind: 'string', label: 'Model', options: [{ value: 'fixture-x', label: 'Fixture X' }] }],
    open: fixtureOpen,
    quota: fixtureQuota,
  } as never);
  return { t, entry };
}

type Entry = Awaited<ReturnType<typeof boot>>['entry'];
const setup = async (t: T, entry: Entry) => {
  const key = await entry.invoke('keys.save', { name: 'Fake key', protocol: 'openai', apiKey: 'fake-secret' }) as { id: string };
  const ann = t.members.save({ name: 'Ann', handle: 'annrelay', adapter: 'fixture' });
  const bob = t.members.save({ name: 'Bob', handle: 'bobrelay', adapter: 'fixture' });
  const topic = t.topics.create({ title: 'relay work' });
  return { key, ann, bob, topic };
};
type Piece = { ann: { id: string }; topic: { id: string } };

const bundle = (memberId: string, actions: object[], enabled = true, dryRun = false, name?: string) => ({
  policies: [{
    id: 'p1', ...(name ? { name } : {}), enabled, dryRun,
    when: { path: 'issue.quotaFull', equals: true },
    actions,
    guard: { memberIds: [memberId], maxAttemptsPerReply: 2, cooldownSeconds: 1 },
  }],
});

const sendFailing = async (t: T, piece: Piece, watchHealth = true) => {
  t.a2a.send({ topicId: piece.topic.id, from: owner, content: '!fail do the work', targets: [piece.ann.id] });
  await until(() => t.a2a.turns(piece.topic.id, { memberId: piece.ann.id })[0]?.status === 'failed', 'fixture failure');
  if (watchHealth)
    await until(() => t.host.runtime.get('memberHealth').status(piece.ann.id, 'owner').failures.length > 0, 'failure on the health card');
  return t.a2a.turns(piece.topic.id, { memberId: piece.ann.id })[0]!;
};

const readRuns = async (entry: Entry) =>
  ((await entry.invoke('recovery.runs', {})) as { runs: { id: string; kind: string; memberId?: string; action?: string; target?: string; outcome?: string; dryRun?: boolean }[] }).runs;

test('manual approved switch rotates the key, keeps the model, retries, never reverts', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { key, ann, topic } = await setup(t, entry);
  t.members.save({ id: ann.id, options: { model: 'fixture-x' } });
  const turn = await sendFailing(t, { ann, topic });
  await entry.invoke('recovery.policy_save', { ...bundle(ann.id, [{ kind: 'notify' }], false) });
  const found = await entry.invoke('recovery.candidates', { memberId: ann.id, topicId: topic.id, replyId: turn.replyId, turnId: turn.id }) as { credentials: { keyId: string }[] };
  assert.deepEqual(found.credentials.map((one) => one.keyId), [key.id]);

  const result = await entry.invoke('recovery.switch_credential', {
    memberId: ann.id, topicId: topic.id, replyId: turn.replyId, turnId: turn.id, keyId: key.id, retry: true,
  }) as { keyId: string; outcome: string };
  assert.equal(result.keyId, key.id);
  assert.match(result.outcome, /重试/);
  const after = t.members.get(ann.id)!;
  assert.equal(after.key, key.id, 'the key rotates globally through members.save');
  assert.equal(after.options?.model, 'fixture-x', 'a compatible model survives the switch');
  await until(() => t.a2a.turns(topic.id, { memberId: ann.id }).some((one) => one.status === 'completed'), 'retry completes');
  assert.equal(t.members.get(ann.id)!.key, key.id, 'nothing switches back');
});

test('owner can check candidates and switch credential globally without topicId; agents must pass topicId', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { key, ann, topic } = await setup(t, entry);
  await entry.invoke('recovery.policy_save', { ...bundle('@annrelay', [{ kind: 'notify' }], false, false, '我的策略') });
  // @handle in policy_save normalized to canonical member id; optional name kept; no grants field.
  const pol = await entry.invoke('recovery.policies', {}) as { approved: boolean; digest: string; policies: { name?: string; guard: { memberIds?: string[] } }[] };
  assert.equal(pol.approved, true);
  assert.equal(pol.policies[0]!.name, '我的策略');
  assert.deepEqual(pol.policies[0]!.guard.memberIds, [ann.id]);
  assert.equal('grants' in pol, false, 'grants removed from policy bundle');

  // Legacy single-value keyId on switch_credential action is rejected (only keyIds is supported).
  await assert.rejects(
    () => Promise.resolve(entry.invoke('recovery.policy_save', {
      policies: [{
        id: 'bad-keyid', enabled: false, dryRun: true,
        when: { path: 'issue.quotaFull', equals: true },
        actions: [{ kind: 'switch_credential', keyId: key.id }],
        guard: { memberIds: [ann.id], maxAttemptsPerReply: 1, cooldownSeconds: 60 },
      }],
    })),
    /未知字段 keyId/,
  );

  // Optimistic concurrency: stale base returns 409.
  await assert.rejects(
    () => Promise.resolve(entry.invoke('recovery.policy_save', { policies: [], base: 'wrong-digest' })),
    (err: unknown) => (err as { status?: number }).status === 409,
    'stale base digest rejected with 409',
  );

  // Owner bare global candidates & switch without topicId.
  const found = await entry.invoke('recovery.candidates', { memberId: ann.id }) as { credentials: { keyId: string }[]; members: unknown[] };
  assert.deepEqual(found.credentials.map((c) => c.keyId), [key.id]);
  assert.deepEqual(found.members, []);

  await entry.invoke('recovery.switch_credential', { memberId: ann.id, keyId: key.id });
  assert.equal(t.members.get(ann.id)!.key, key.id);

  // Agent without topicId is rejected.
  await assert.rejects(
    () => Promise.resolve(entry.invoke('recovery.candidates', { memberId: ann.id }, { member: ann, topicId: topic.id })),
    /topicId/,
  );
});

test('a switch with retry also retries the member\'s other pending failures from before it', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { key, ann, topic } = await setup(t, entry);
  const other = t.topics.create({ title: 'another topic' });
  failuresLeft = 2;
  const turn = await sendFailing(t, { ann, topic });
  await sendFailing(t, { ann, topic: other });
  assert.equal(t.host.runtime.get('memberHealth').status(ann.id, 'owner').failures.length, 2);
  await entry.invoke('recovery.policy_save', { ...bundle(ann.id, [{ kind: 'notify' }], false) });
  const result = await entry.invoke('recovery.switch_credential', {
    memberId: ann.id, topicId: topic.id, replyId: turn.replyId, turnId: turn.id, keyId: key.id, retry: true,
  }) as { outcome: string };
  assert.match(result.outcome, /另重试 1 条/);
  for (const one of [topic, other])
    await until(() => t.a2a.turns(one.id, { memberId: ann.id }).some((item) => item.status === 'completed'), 'retry completes in ' + one.title);
  await until(() => t.host.runtime.get('memberHealth').status(ann.id, 'owner').failures.length === 0, 'no failure left behind');
});

test('a switch clears a model the new credential cannot confirm instead of keeping it', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { key, ann, topic } = await setup(t, entry);
  t.members.save({ id: ann.id, options: { model: 'incompatible-model', effort: 'high' } });
  const turn = await sendFailing(t, { ann, topic });
  await entry.invoke('recovery.policy_save', { ...bundle(ann.id, [{ kind: 'notify' }], false) });
  await entry.invoke('recovery.switch_credential', { memberId: ann.id, topicId: topic.id, replyId: turn.replyId, turnId: turn.id, keyId: key.id });
  const after = t.members.get(ann.id)!;
  assert.equal(after.key, key.id);
  assert.equal(after.options?.model, undefined);
  assert.equal(after.options?.effort, 'high');
});

test('a member call goes to an approval card and runs only after the owner approves; stale card fails', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { key, ann, topic } = await setup(t, entry);
  const turn = await sendFailing(t, { ann, topic });
  await entry.invoke('recovery.policy_save', { ...bundle(ann.id, [{ kind: 'notify' }], false) });

  const servers = await runSessionMcp(t.host.runtime, { topicId: topic.id, member: ann });
  const { url, headers } = servers.find((one) => one.name === 'hostlet')!;
  const ask = async () => {
    const res = await fetch(url!, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'host_invoke', arguments: { name: 'recovery.switch_credential', args: { memberId: ann.id, topicId: topic.id, replyId: turn.replyId, turnId: turn.id, keyId: key.id }, why: 'test' } } }),
    });
    const { result } = await res.json() as { result: { content: { text: string }[] } };
    return result.content[0]!.text;
  };

  // First card: becomes stale when member config changes before approval.
  const staleText = await ask();
  const cards = t.host.runtime.get('cards');
  const staleCard = cards.pending({ topicId: topic.id }).find((one) => staleText.includes(one.id))!;
  assert.ok(staleCard);
  t.members.save({ id: ann.id, options: { model: 'fixture-x' } });
  await fetch(`${t.host.url}/api/cards/${staleCard.id}/answer`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: t.host.url },
    body: JSON.stringify({ rev: (cards.get(staleCard.id)!.parts[0] as { rev: number }).rev, approved: true }),
  });
  await new Promise((r) => setTimeout(r, 200));
  assert.notEqual(t.members.get(ann.id)!.key, key.id, 'stale card never rotates');

  // Fresh card: executes cleanly on approval.
  const freshText = await ask();
  const freshCard = cards.pending({ topicId: topic.id }).find((one) => freshText.includes(one.id))!;
  assert.ok(freshCard);
  const ans = await fetch(`${t.host.url}/api/cards/${freshCard.id}/answer`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: t.host.url },
    body: JSON.stringify({ rev: (cards.get(freshCard.id)!.parts[0] as { rev: number }).rev, approved: true }),
  });
  assert.equal(ans.status, 200);
  await until(() => t.members.get(ann.id)!.key === key.id, 'approved switch executes');
});

test('automatic policy: switch then handoff fallthrough lands on the only healthy member once and runs carry unique ids', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { ann, bob, topic } = await setup(t, entry);
  t.members.save({ id: bob.id, options: { model: 'fixture-y' } });
  await entry.invoke('recovery.policy_save', {
    policies: [{
      id: 'p1', enabled: true, dryRun: false,
      when: { path: 'issue.quotaFull', equals: true },
      actions: [{ kind: 'switch_credential', keyIds: ['key_unavailable'] }, { kind: 'handoff' }],
      guard: { memberIds: [ann.id], maxAttemptsPerReply: 2, cooldownSeconds: 1 },
    }],
  });
  t.a2a.send({ topicId: topic.id, from: owner, content: 'warmup', targets: [bob.id] });
  await until(() => t.a2a.turns(topic.id, { memberId: bob.id })[0]?.status === 'completed', 'bob settles');
  const turn = await sendFailing(t, { ann, topic }, false);
  await until(() => t.a2a.turns(topic.id, { memberId: bob.id }).length >= 2, 'handoff reaches bob');
  await until(() => t.a2a.turns(topic.id, { memberId: bob.id }).every((one) => one.status === 'completed'), 'bob completes');
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(t.a2a.turns(topic.id, { memberId: bob.id }).length, 2);
  assert.equal(t.host.runtime.get('memberHealth').status(ann.id, 'owner').failures.some((one) => one.replyId === turn.replyId), false);

  const runs = await readRuns(entry);
  assert.ok(runs.length >= 2);
  assert.ok(runs.every((r) => typeof r.id === 'string' && r.id.startsWith('run_')), 'every run carries a stable id');
  assert.equal(new Set(runs.map((r) => r.id)).size, runs.length, 'run ids are unique');
  await entry.invoke('host.plugin_reload', { name: 'recovery' });
  const after = await readRuns(entry);
  assert.equal(after.length, runs.length, 'runs.json persists across reload');
});

test('dryRun records suggestions without mutating; free pool and unknown quota do not fire', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { key, ann, topic } = await setup(t, entry);
  await entry.invoke('recovery.policy_save', { ...bundle(ann.id, [{ kind: 'switch_credential' }, { kind: 'handoff' }], true, true) });
  await sendFailing(t, { ann, topic }, false);
  let dry: { kind: string; action?: string; target?: string }[] = [];
  for (let i = 0; i < 40; i++) {
    dry = (await readRuns(entry)).filter((one) => one.kind === 'dryrun');
    if (dry.length >= 2) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.deepEqual(dry.map((one) => one.action), ['handoff', 'switch_credential']);
  assert.equal(dry[1]!.target, key.id);
  assert.notEqual(t.members.get(ann.id)!.key, key.id);

  // Free pool (fixture-y) does not match quotaFull == true.
  failuresLeft = 1;
  const annFree = t.members.save({ name: 'AnnFree', handle: 'annfree', adapter: 'fixture', options: { model: 'fixture-y' } });
  const topic2 = t.topics.create({ title: 'free pool' });
  await entry.invoke('recovery.policy_save', { ...bundle(annFree.id, [{ kind: 'handoff' }], true, true) });
  await sendFailing(t, { ann: annFree, topic: topic2 });
  await new Promise((r) => setTimeout(r, 300));
  const dry2 = (await readRuns(entry)).filter((one) => one.kind === 'dryrun' && one.action === 'handoff');
  assert.equal(dry2.length, 1, 'free pool adds no dryrun');

  // Unknown quota (key has no windows) does not match quotaFull == false.
  failuresLeft = 1;
  const annUnk = t.members.save({ name: 'AnnUnk', handle: 'annunk', adapter: 'fixture', key: key.id });
  const topic3 = t.topics.create({ title: 'unknown quota' });
  await entry.invoke('recovery.policy_save', {
    policies: [{ id: 'p-unk', enabled: true, dryRun: true, when: { path: 'issue.quotaFull', equals: false }, actions: [{ kind: 'handoff' }], guard: { memberIds: [annUnk.id], maxAttemptsPerReply: 2, cooldownSeconds: 1 } }],
  });
  await sendFailing(t, { ann: annUnk, topic: topic3 });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await readRuns(entry)).filter((one) => one.kind === 'dryrun').length, 2, 'null quota is neither full nor free');
});

test('dismissed historical failure clears on next completed turn (or immediately on dismiss after later success) and unblocks handoff candidates', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { ann, bob, topic } = await setup(t, entry);
  const other = t.topics.create({ title: 'other topic' });
  t.members.save({ id: bob.id, options: { model: 'fixture-y' } });

  // Bob fails once in topic, then owner dismisses Bob's inbox card.
  failuresLeft = 1;
  t.a2a.send({ topicId: topic.id, from: owner, content: '!fail bob fails', targets: [bob.id] });
  await until(() => t.host.runtime.get('memberHealth').status(bob.id, 'owner').state === 'failed', 'bob failed');
  const bobCard = t.host.runtime.get('notices').list().find((n) => n.group?.key === 'member-health:' + bob.id)!;
  assert.ok(bobCard);
  const del = await fetch(`${t.host.url}/api/notices/${bobCard.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  // Before Bob proves healthy again, state remains failed and Bob is excluded from handoff candidates.
  assert.equal(t.host.runtime.get('memberHealth').status(bob.id, 'owner').state, 'failed');

  // Ann fails in topic; Bob is currently excluded as a handoff candidate.
  failuresLeft = 1;
  const annTurn = await sendFailing(t, { ann, topic });
  const before = await entry.invoke('recovery.candidates', { memberId: ann.id, topicId: topic.id, replyId: annTurn.replyId, turnId: annTurn.id }) as { members: { memberId: string }[] };
  assert.equal(before.members.some((m) => m.memberId === bob.id), false, 'dismissed Bob without a newer success stays excluded');

  // Bob completes a healthy turn in another topic -> dismissed old failure is pruned -> Bob returns to state: ok and enters candidates!
  failuresLeft = 0;
  t.a2a.send({ topicId: other.id, from: owner, content: 'healthy turn', targets: [bob.id] });
  await until(() => t.a2a.turns(other.id, { memberId: bob.id })[0]?.status === 'completed', 'bob succeeds');
  assert.equal(t.host.runtime.get('memberHealth').status(bob.id, 'owner').state, 'ok', 'dismissed failure pruned on later completed turn');
  const after = await entry.invoke('recovery.candidates', { memberId: ann.id, topicId: topic.id, replyId: annTurn.replyId, turnId: annTurn.id }) as { members: { memberId: string }[] };
  assert.equal(after.members.some((m) => m.memberId === bob.id), true, 'Bob re-enters handoff candidates immediately');

  // Active (non-dismissed) failure is NOT cleared by success in another topic, but dismissing it afterwards clears it immediately.
  failuresLeft = 1;
  t.a2a.send({ topicId: topic.id, from: owner, content: '!fail bob fails again', targets: [bob.id] });
  await until(() => t.host.runtime.get('memberHealth').status(bob.id, 'owner').failures.length === 1, 'bob second failure');
  failuresLeft = 0;
  t.a2a.send({ topicId: other.id, from: owner, content: 'another healthy turn', targets: [bob.id] });
  await until(() => t.a2a.turns(other.id, { memberId: bob.id }).filter((x) => x.status === 'completed').length === 2, 'bob second success');
  assert.equal(t.host.runtime.get('memberHealth').status(bob.id, 'owner').state, 'failed', 'unhandled non-dismissed notice survives cross-topic success');
  const bobCard2 = t.host.runtime.get('notices').list().find((n) => n.group?.key === 'member-health:' + bob.id)!;
  await fetch(`${t.host.url}/api/notices/${bobCard2.id}`, { method: 'DELETE' });
  assert.equal(t.host.runtime.get('memberHealth').status(bob.id, 'owner').state, 'ok', 'dismissing after a later success clears immediately via in-memory cache');
});

test('relay yields per-reply to outage probe/queue and runs once outage releases the reply as reachable', async (ctx) => {
  let resolveProbe!: (reachable: boolean) => void;
  let probeCalls = 0;
  const { t, entry } = await boot({
    probe: () => new Promise<boolean>((resolve) => { probeCalls += 1; resolveProbe = resolve; }),
    backoffMs: [10_000],
  });
  ctx.after(() => t.close());
  const { key, ann, topic } = await setup(t, entry);
  await entry.invoke('recovery.policy_save', {
    ...bundle(ann.id, [{ kind: 'switch_credential', retry: true }], true, false),
  });

  t.a2a.send({ topicId: topic.id, from: owner, content: '!fail quota hit', targets: [ann.id] });
  await until(() => probeCalls === 1, 'outage probe started');
  // While the reply is in outage candidates (probe in flight), relay yields and does NOT rotate yet.
  await new Promise((r) => setTimeout(r, 250));
  assert.notEqual(t.members.get(ann.id)!.key, key.id, 'relay yields while reply is owned by outage probe');

  // Probe concludes network IS reachable -> outage releases reply and wakes relay -> relay switches & retries!
  resolveProbe(true);
  await until(() => t.members.get(ann.id)!.key === key.id, 'relay runs immediately once outage releases reply');
  await until(() => t.a2a.turns(topic.id, { memberId: ann.id }).some((one) => one.status === 'completed'), 'retried turn completes');
});

test('doing plan handoff, private source exclusion, family ordering, and review exclusion', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { key, ann, bob, topic } = await setup(t, entry);
  const carol = t.members.save({ name: 'Carol', handle: 'carolrelay', adapter: 'fixture' });
  await entry.invoke('profiles.write', { model: 'fixture-a', baseVersion: 0, families: ['one'] }, {});
  await entry.invoke('profiles.write', { model: 'fixture-b', baseVersion: 0, families: ['two'] }, {});
  t.members.save({ id: ann.id, options: { model: 'fixture-a' } });
  t.members.save({ id: bob.id, options: { model: 'fixture-a' } });
  t.members.save({ id: carol.id, options: { model: 'fixture-b' } });
  failuresLeft = 0;
  for (const m of [bob, carol]) {
    t.a2a.send({ topicId: topic.id, from: owner, content: 'warmup', targets: [m.id] });
    await until(() => t.a2a.turns(topic.id, { memberId: m.id })[0]?.status === 'completed', m.name + ' settles');
  }
  const asked = t.a2a.send({ topicId: topic.id, from: owner, content: 'plan task', targets: [ann.id] });
  await until(() => t.a2a.turns(topic.id, { memberId: ann.id })[0]?.status === 'completed', 'ann settles');
  const noted = await entry.invoke('plans.note', {
    title: '在做的事', topic: topic.id, state: 'doing', message: asked.message.id,
    dispatch: { mode: 'existing', topic: topic.id, member: ann.id },
  }, {}) as { id: string };
  await entry.invoke('recovery.handoff', { memberId: ann.id, topicId: topic.id, planId: noted.id, to: bob.id });
  assert.equal((await entry.invoke('plans.get', { id: noted.id }, {}) as { assignee?: string }).assignee, bob.id);

  // Public failure: same family (Bob) ranks first; review excludes author family (Bob) and unknown author fails closed.
  failuresLeft = 1;
  const pubTurn = await sendFailing(t, { ann, topic });
  await entry.invoke('recovery.policy_save', { ...bundle(ann.id, [{ kind: 'notify' }], false) });
  const args = { memberId: ann.id, topicId: topic.id, replyId: pubTurn.replyId, turnId: pubTurn.id };
  const pub = await entry.invoke('recovery.candidates', args) as { members: { memberId: string }[] };
  assert.equal(pub.members[0]?.memberId, bob.id);
  const rev = await entry.invoke('recovery.candidates', { ...args, review: true, authorId: ann.id }) as { members: { memberId: string }[] };
  assert.equal(rev.members.some((m) => m.memberId === bob.id), false);
  assert.equal(rev.members.some((m) => m.memberId === carol.id), true);
  const unk = await entry.invoke('recovery.candidates', { ...args, review: true }) as { members: unknown[] };
  assert.equal(unk.members.length, 0);

  // Private failure: Bob cannot see source and is excluded.
  failuresLeft = 1;
  t.a2a.send({ topicId: topic.id, from: owner, content: '!fail secret work', targets: [ann.id], visibility: [owner.id, ann.id] });
  await until(() => t.a2a.turns(topic.id, { memberId: ann.id }).filter((x) => x.status === 'failed').length === 2, 'private failure');
  const privTurn = t.a2a.turns(topic.id, { memberId: ann.id }).find((x) => x.status === 'failed' && x.id !== pubTurn.id)!;
  const priv = await entry.invoke('recovery.candidates', { memberId: ann.id, topicId: topic.id, replyId: privTurn.replyId, turnId: privTurn.id }) as { members: { memberId: string }[] };
  assert.equal(priv.members.some((m) => m.memberId === bob.id), false);
});

test('recovery registers page.recovery (settings, configPage), ops.recovery, bundled recovery skill, and NO topicViews', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const index = await (await fetch(`${t.host.url}/api/console/pdl`)).json() as { plugin: string; topicViews?: unknown[]; views?: Record<string, { route?: string; space?: string; configPage?: boolean }> }[];
  const rec = index.find((row) => row.plugin === 'recovery')!;
  assert.ok(rec, 'recovery console fragment registered');
  assert.equal(rec.topicViews, undefined, 'no redundant topic sidebar view');
  assert.equal(rec.views?.['page.recovery']?.route, 'recovery');
  assert.equal(rec.views?.['page.recovery']?.space, 'settings');
  assert.equal(rec.views?.['page.recovery']?.configPage, true);
  assert.equal(index.some((row) => row.plugin === 'member-health'), false, 'member-health plugin is gone');

  const { skills } = await entry.invoke('skills.list', {}) as { skills: { name: string }[] };
  assert.ok(skills.map((one) => one.name).includes('recovery'), 'bundled recovery skill is registered');
});

test('recovery.runs is read-only with cutoff filtering, supports single delete, clear all, runKeepDays auto-pruning, and keyIds policy restriction', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { key, ann, topic } = await setup(t, entry);
  const key2 = await entry.invoke('keys.save', { name: 'Second key', protocol: 'openai', apiKey: 'fake-secret-2' }) as { id: string };

  // Policy keyIds restricts switch_credential to key2 only (default without keyIds would rank key before key2).
  failuresLeft = 1;
  await entry.invoke('recovery.policy_save', {
    ...bundle(ann.id, [{ kind: 'switch_credential', keyIds: [key2.id], retry: true }], true, false),
  });
  t.a2a.send({ topicId: topic.id, from: owner, content: '!fail do the work', targets: [ann.id] });
  await until(() => t.members.get(ann.id)!.key === key2.id, 'policy switches specifically to key2');
  await until(() => t.a2a.turns(topic.id, { memberId: ann.id }).some((one) => one.status === 'completed'), 'retry settles');

  // Seed 4 runs across distinct ages directly into runs.json and reload recovery:
  // 40d old (expired under default 30d), 10d old, 2d old, 1d old.
  const now = Date.now();
  const day = 86_400_000;
  const seeded = [
    { id: 'run_40d', at: now - 40 * day, kind: 'policy_save', memberId: '-', outcome: 'old 40d' },
    { id: 'run_10d', at: now - 10 * day, kind: 'policy_save', memberId: '-', outcome: 'mid 10d' },
    { id: 'run_2d', at: now - 2 * day, kind: 'dryrun', memberId: ann.id, topicId: topic.id, outcome: 'd2' },
    { id: 'run_1d', at: now - 1 * day, kind: 'dryrun', memberId: ann.id, topicId: topic.id, outcome: 'd1' },
  ];
  const runsPath = join(t.home, 'data', 'recovery', 'runs.json');
  writeJson(runsPath, seeded);
  await entry.invoke('host.plugin_reload', { name: 'recovery' });

  // Startup auto-prune under default runKeepDays=30 dropped run_40d; GET /api/recovery/runs is read-only and returns full newest-first list.
  const mtimeBeforeRead = statSync(runsPath).mtimeMs;
  const httpRes = await fetch(`${t.host.url}/api/recovery/runs`);
  assert.equal(httpRes.status, 200);
  const initial = await httpRes.json() as { runs: { id: string }[]; next?: unknown };
  assert.equal(initial.next, undefined);
  assert.deepEqual(initial.runs.map((r) => r.id), ['run_1d', 'run_2d', 'run_10d']);
  assert.equal(statSync(runsPath).mtimeMs, mtimeBeforeRead, 'GET /api/recovery/runs must not write runs.json');

  // Single delete works and 404s on missing id.
  await entry.invoke('recovery.run_remove', { id: 'run_2d' });
  await assert.rejects(() => entry.invoke('recovery.run_remove', { id: 'run_2d' }), /找不到/);
  assert.deepEqual((await readRuns(entry)).map((r) => r.id), ['run_1d', 'run_10d']);

  // Members require approval for run_remove and runs_clear.
  await assert.rejects(() => entry.invoke('recovery.run_remove', { id: 'run_1d' }, { member: ann, topicId: topic.id }), /批准/);
  await assert.rejects(() => entry.invoke('recovery.runs_clear', {}, { member: ann, topicId: topic.id }), /批准/);

  // Lowering runKeepDays to 7 via config immediately purges run_10d on disk and in memory.
  const cfgRes = await fetch(`${t.host.url}/api/config`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scope: 'plugin:recovery', updates: { runKeepDays: '7' } }),
  });
  assert.equal(cfgRes.status, 200);
  assert.deepEqual((await readRuns(entry)).map((r) => r.id), ['run_1d']);
  assert.deepEqual(readJson<{ id: string }[]>(runsPath, []).map((r) => r.id), ['run_1d']);

  // Clear all runs and confirm persistence across reload.
  const cleared = await entry.invoke('recovery.runs_clear', {}) as { cleared: number };
  assert.equal(cleared.cleared, 1);
  await entry.invoke('host.plugin_reload', { name: 'recovery' });
  assert.deepEqual(await readRuns(entry), []);

  // Legacy approved policies.json containing `grants` remains approved on reload until re-saved cleanly.
  const legacyBundle = {
    policies: [{
      id: 'legacy-agy', enabled: true, dryRun: false,
      when: { path: 'issue.quotaFull', equals: true },
      actions: [{ kind: 'switch_credential', retry: true }],
      guard: { memberIds: [ann.id], maxAttemptsPerReply: 1, cooldownSeconds: 60 },
    }],
    grants: [{ memberId: ann.id, keyId: key.id, workload: 'all', providerPermitted: true }],
  };
  const { bundleDigest } = await import('../src/plugins/recovery/policy.ts');
  writeJson(join(t.home, 'data', 'recovery', 'policies.json'), {
    bundle: legacyBundle,
    approved: { by: 'owner', at: Date.now(), digest: bundleDigest(legacyBundle) },
  });
  await entry.invoke('host.plugin_reload', { name: 'recovery' });
  const reloadedPol = await entry.invoke('recovery.policies', {}) as { approved: boolean; policies: { id: string }[] };
  assert.equal(reloadedPol.approved, true, 'existing approved policies.json with legacy grants stays approved');
  assert.deepEqual(reloadedPol.policies.map((p) => p.id), ['legacy-agy']);
});

test('disabling autoRetry during an active outage releases ownership to auto-relay without reloading the plugin', async (ctx) => {
  const { t, entry } = await boot({ probe: async () => false, backoffMs: [60_000] });
  ctx.after(() => t.close());
  const reloaded: unknown[] = [];
  const unlisten = t.host.runtime._listen('plugin.changed', (event) => {
    const change = event as { name: string; kind: string };
    if (change.name === 'recovery' && change.kind === 'reloaded') reloaded.push(change);
  });
  ctx.after(unlisten);

  const { ann, bob, topic } = await setup(t, entry);
  t.members.save({ id: bob.id, options: { model: 'fixture-y' } });
  await entry.invoke('recovery.policy_save', bundle(ann.id, [{ kind: 'handoff', preferMemberIds: [bob.id] }]));
  const handoffRuns = async () => (await readRuns(entry)).filter((r) => r.action === 'handoff');

  t.a2a.send({ topicId: topic.id, from: owner, content: '!fail please handle this', targets: [ann.id] });
  await until(() => t.host.runtime.get('notices').list().some((n) => n.key === 'recovery.outage'), 'outage owns the failure');
  assert.deepEqual(await handoffRuns(), [], 'auto-relay yields while outage owns the failure');

  // Turning off autoRetry live releases outage ownership and wakes auto-relay without reloading the plugin.
  const saveRes = await fetch(t.host.url + '/api/config', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', Origin: t.host.url },
    body: JSON.stringify({ scope: 'plugin:recovery', updates: { autoRetry: 'false' } }),
  });
  assert.equal(saveRes.status, 200);
  await until(() => t.messages.page(topic.id).some((m) => m.to.includes(bob.id) && m.from.id === 'recovery'), 'auto-relay hands off immediately after outage release');
  assert.equal((await handoffRuns()).length, 1);
  assert.deepEqual(reloaded, [], 'plugin never reloaded when autoRetry toggled off');
});

test('short claim refreshes stale keys.quota with fresh:true, completes switch+retry silently for caller/gather, and avoids owner inbox flash', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());

  // Dynamic quota: initially returns free (10%) to seed the 60s keys.quota cache, then switches to full (100%)
  // right before the failing turn so only `fresh: true` can observe the exhausted pool.
  let poolPercent = 10;
  let quotaCalls = 0;
  let annFailuresLeft = 1;
  const echo = t.instances.adapters().find((one) => one.name === 'echo')!.adapter;
  t.registerAdapter('fresh-fixture', {
    ...echo,
    title: 'Fresh quota fixture',
    protocols: ['openai'],
    append: false,
    options: async () => [{ key: 'model', kind: 'string', label: 'Model', options: [{ value: 'fixture-x', label: 'Fixture X' }] }],
    open(instCtx: InstanceContext): Instance {
      return {
        async start() { return 'session-' + Math.random().toString(36).slice(2); },
        send(input) {
          const fail = instCtx.member.handle === 'annfresh' && annFailuresLeft > 0 && input.text.includes('!fail');
          if (fail) annFailuresLeft -= 1;
          setTimeout(() => {
            if (!fail) instCtx.emit({ type: 'text', turn: input.turnId, delta: 'RECOVERED_OK' });
            instCtx.emit({
              type: 'turn_end', turn: input.turnId, outcome: fail ? 'failed' : 'completed',
              ...(fail ? { error: '429 quota exceeded' } : {}),
            });
          }, 15);
        },
        async interrupt() {},
        answer() {},
        async stop() {},
      };
    },
    quota: async (qCtx?: { key?: unknown }) => {
      quotaCalls += 1;
      return qCtx?.key ? [] : [{ label: 'A', usedPercent: poolPercent, models: ['fixture-x'] }];
    },
  } as never);

  const key2 = await entry.invoke('keys.save', { name: 'Backup key', protocol: 'openai', apiKey: 'backup-secret' }) as { id: string };
  const caller = t.members.save({ name: 'Caller', handle: 'callerfresh', adapter: 'fresh-fixture' });
  const ann = t.members.save({ name: 'Ann', handle: 'annfresh', adapter: 'fresh-fixture', options: { model: 'fixture-x' } });
  const topic = t.topics.create({ title: 'lossless recovery' });

  // Warm the keys.quota cache with a stale "free" reading (10%).
  const cached = await entry.invoke('keys.quota', { name: 'fresh-fixture', member: ann.id }, {}) as { usedPercent?: number }[];
  assert.equal(cached[0]?.usedPercent, 10);
  const callsAfterWarm = quotaCalls;

  await entry.invoke('recovery.policy_save', bundle(ann.id, [{ kind: 'switch_credential', retry: true }], true, false));

  // Track every owner inbox notice added during recovery to verify zero red flash.
  const noticedHealthKeys: string[] = [];
  const notices = t.host.runtime.get('notices');
  const origAdd = notices.add.bind(notices);
  notices.add = ((input: Parameters<typeof notices.add>[0]) => {
    if (input.key?.startsWith('member-health:')) noticedHealthKeys.push(input.key);
    return origAdd(input);
  }) as typeof notices.add;
  ctx.after(() => { notices.add = origAdd; });

  // Now the live quota hits 100%, while the cached reading is still 10%.
  poolPercent = 100;
  const head = t.a2a.send({ topicId: topic.id, from: owner, content: 'delegate cleanly', targets: [] }).message;
  t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: caller.id }, replyTo: head.id,
    content: '!fail please handle', targets: [ann.id], gather: true,
  });

  await until(() => t.members.get(ann.id)!.key === key2.id, 'policy broke stale cache with fresh:true and switched credential');
  await until(() => t.a2a.turns(topic.id, { memberId: caller.id }).some((one) => one.status === 'completed'), 'caller receives gather receipt');

  assert.ok(quotaCalls > callsAfterWarm, 'relay bypassed stale quota cache with fresh: true');
  assert.deepEqual(noticedHealthKeys, [], 'owner inbox never flashed a member-health red notice during short recovery');
  const callerTurns = t.a2a.turns(topic.id, { memberId: caller.id });
  assert.equal(callerTurns.length, 1, 'caller was woken exactly once with the completed gather receipt');
  assert.match(t.turnInput(callerTurns[0]!), /Ann：已回复/);
  assert.doesNotMatch(t.turnInput(callerTurns[0]!), /异常中止/);
});

test('give-up when no candidate credential exists releases claim once without memberHealth.changed bounce-back', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());

  const caller = t.members.save({ name: 'Caller', handle: 'callergiveup', adapter: 'fixture' });
  const ann = t.members.save({ name: 'Ann', handle: 'anngiveup', adapter: 'fixture', options: { model: 'fixture-x' } });
  const topic = t.topics.create({ title: 'give up floor' });
  // No backup keys registered -> switch_credential finds 0 candidates and gives up.
  await entry.invoke('recovery.policy_save', bundle(ann.id, [{ kind: 'switch_credential', retry: true }, { kind: 'notify' }], true, false));

  failuresLeft = 1;
  t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: caller.id },
    content: '!fail no backup key', targets: [ann.id],
  });

  await until(() => t.a2a.turns(topic.id, { memberId: caller.id }).some((one) => one.status === 'completed'), 'caller receives failure back-delivery after release');
  await until(() => t.host.runtime.get('notices').list().some((n) => n.key?.startsWith('member-health:')), 'owner inbox notice appears once claim releases');
  // Wait briefly to confirm release -> failures.refreshMember -> memberHealth.changed does NOT re-trigger relay.
  await new Promise((r) => setTimeout(r, 80));
  const runs = (await readRuns(entry)).filter((r) => r.memberId === ann.id);
  assert.equal(runs.filter((r) => r.kind === 'error').length, 1, 'relay ran once and permanently stopped after claim release');
  assert.equal(runs.filter((r) => r.kind === 'notify').length, 1, 'notify ran once with no bounce-back');
});

test('timeout late-callback guard blocks late members.save before switch and blocks late retry after members.save', async (ctx) => {
  // 1) Timeout fires while keys.quota is slow -> no members.save, no retry, owner inbox notice appears via mirror timer.
  const { t, entry } = await boot({ probe: async () => true, claimTimeoutMs: 70 });
  ctx.after(() => t.close());

  let releaseQuota!: () => void;
  const quotaGate = new Promise<void>((resolve) => { releaseQuota = resolve; });
  let quotaEntered!: () => void;
  const quotaStarted = new Promise<void>((resolve) => { quotaEntered = resolve; });
  const echo = t.instances.adapters().find((one) => one.name === 'echo')!.adapter;
  t.registerAdapter('slow-quota', {
    ...echo,
    title: 'Slow quota fixture',
    protocols: ['openai'],
    append: false,
    options: async () => [{ key: 'model', kind: 'string', label: 'Model', options: [{ value: 'fixture-x', label: 'Fixture X' }] }],
    open(instCtx: InstanceContext): Instance {
      return {
        async start() { return 'session-' + Math.random().toString(36).slice(2); },
        send(input) {
          const fail = instCtx.member.handle === 'annslow' && input.text.includes('!fail');
          setTimeout(() => {
            if (!fail) instCtx.emit({ type: 'text', turn: input.turnId, delta: 'OK' });
            instCtx.emit({ type: 'turn_end', turn: input.turnId, outcome: fail ? 'failed' : 'completed', ...(fail ? { error: '429 slow' } : {}) });
          }, 10);
        },
        async interrupt() {},
        answer() {},
        async stop() {},
      };
    },
    quota: async (qCtx?: { key?: unknown }) => {
      if (qCtx?.key) return [];
      quotaEntered();
      await quotaGate;
      return [{ label: 'A', usedPercent: 100, models: ['fixture-x'] }];
    },
  } as never);

  const key2 = await entry.invoke('keys.save', { name: 'Backup slow', protocol: 'openai', apiKey: 'backup-slow' }) as { id: string };
  const caller = t.members.save({ name: 'Caller', handle: 'callerslow', adapter: 'slow-quota' });
  const ann = t.members.save({ name: 'Ann', handle: 'annslow', adapter: 'slow-quota', options: { model: 'fixture-x' } });
  const topic = t.topics.create({ title: 'timeout late callback' });
  await entry.invoke('recovery.policy_save', bundle(ann.id, [{ kind: 'switch_credential', retry: true }], true, false));

  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: caller.id }, content: '!fail timeout test', targets: [ann.id] });
  await quotaStarted;
  // Wait until the 70ms hard claim timeout flushes failure back to caller and surfaces the owner inbox notice.
  await until(() => t.a2a.turns(topic.id, { memberId: caller.id }).some((one) => one.status === 'completed'), 'timeout flushed failure to caller');
  await until(() => t.host.runtime.get('notices').list().some((n) => n.key?.startsWith('member-health:')), 'mirror timer surfaced owner inbox notice after timeout');

  // Now let the slow keys.quota callback resolve late.
  releaseQuota();
  await new Promise((r) => setTimeout(r, 80));
  assert.notEqual(t.members.get(ann.id)!.key, key2.id, 'late callback after claim timeout must NOT mutate member key');
  assert.equal(t.a2a.turns(topic.id, { memberId: ann.id }).length, 1, 'late callback must NOT trigger duplicate retry');
  assert.equal((await readRuns(entry)).filter((r) => r.memberId === ann.id).length, 0, 'late callback writes no bogus run record');

  // 2) Manual recovery.switch_credential by owner still succeeds even after the auto-relay claim ended.
  const failedTurn = t.a2a.turns(topic.id, { memberId: ann.id })[0]!;
  const manual = await entry.invoke('recovery.switch_credential', {
    memberId: ann.id, topicId: topic.id, replyId: failedTurn.replyId, turnId: failedTurn.id, keyId: key2.id, retry: false,
  }) as { keyId: string };
  assert.equal(manual.keyId, key2.id, 'manual owner switch is unaffected by ended auto-relay claim');
});

test('real network outage releases short claim immediately so gather honors failure-is-final', async (ctx) => {
  let resolveProbe!: (reachable: boolean) => void;
  const probeGate = new Promise<boolean>((resolve) => { resolveProbe = resolve; });
  const { t, entry } = await boot({
    probe: async () => probeGate,
    backoffMs: [60_000],
    claimTimeoutMs: 25_000,
  });
  ctx.after(() => t.close());

  const { key, ann, topic } = await setup(t, entry);
  assert.ok(key.id);
  const caller = t.members.save({ name: 'Caller', handle: 'calleroutage', adapter: 'fixture' });
  t.members.save({ id: ann.id, options: { model: 'fixture-x' } });
  await entry.invoke('recovery.policy_save', bundle(ann.id, [{ kind: 'switch_credential', retry: true }], true, false));

  failuresLeft = 1;
  const head = t.a2a.send({ topicId: topic.id, from: owner, content: 'outage gather', targets: [] }).message;
  t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: caller.id }, replyTo: head.id,
    content: '!fail during outage', targets: [ann.id], gather: true,
  });

  await until(() => t.a2a.turns(topic.id, { memberId: ann.id })[0]?.status === 'failed', 'ann failed');
  // Confirm outage probe fails -> candidate moves into pending -> short claim releases IMMEDIATELY (far before 25s).
  resolveProbe(false);
  await until(() => t.host.runtime.get('notices').list().some((n) => n.key === 'recovery.outage'), 'outage entered pending');
  await until(() => t.a2a.turns(topic.id, { memberId: caller.id }).some((one) => one.status === 'completed'), 'gather settled aborted immediately on outage');
  const callerTurn = t.a2a.turns(topic.id, { memberId: caller.id })[0]!;
  assert.match(t.turnInput(callerTurn), /Ann：异常中止/);

  // A second failure while already in confirmed outage mode does not even hold a short claim.
  failuresLeft = 1;
  const head2 = t.a2a.send({ topicId: topic.id, from: owner, content: 'second outage gather', targets: [] }).message;
  t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: caller.id }, replyTo: head2.id,
    content: '!fail already in outage', targets: [ann.id], gather: true,
  });
  await until(() => t.a2a.turns(topic.id, { memberId: caller.id }).filter((one) => one.status === 'completed').length === 2, 'second gather aborts immediately while already in outage');
  assert.equal(t.host.runtime.get('store').db.prepare('SELECT COUNT(*) AS n FROM a2a_failure_deliveries').get()?.n, 0);
});

test('pure retry policy recovers silently and post-members.save timeout skips duplicate retry cleanly', async (ctx) => {
  // 1) Pure retry policy (reason-matched, no credential switch) claims and recovers without waking caller.
  const { t, entry } = await boot({ probe: async () => true, claimTimeoutMs: 5_000 });
  ctx.after(() => t.close());
  const { ann, topic } = await setup(t, entry);
  const caller = t.members.save({ name: 'Caller', handle: 'callerretry', adapter: 'fixture' });
  await entry.invoke('recovery.policy_save', {
    policies: [{
      id: 'p-retry', enabled: true, dryRun: false,
      when: { path: 'issue.reason', contains: 'fixture call failed' },
      actions: [{ kind: 'retry' }],
      guard: { memberIds: [ann.id], maxAttemptsPerReply: 1, cooldownSeconds: 1 },
    }],
  });
  failuresLeft = 1;
  const head = t.a2a.send({ topicId: topic.id, from: owner, content: 'retry floor', targets: [] }).message;
  t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: caller.id }, replyTo: head.id,
    content: '!fail transient error', targets: [ann.id], gather: true,
  });
  await until(() => t.a2a.turns(topic.id, { memberId: caller.id }).some((one) => one.status === 'completed'), 'caller gets replied gather receipt');
  const callerTurns = t.a2a.turns(topic.id, { memberId: caller.id });
  assert.equal(callerTurns.length, 1);
  assert.match(t.turnInput(callerTurns[0]!), /Ann：已回复/);
  assert.doesNotMatch(t.turnInput(callerTurns[0]!), /异常中止/);

  // 2) Narrow window: claim expires while `members.save` is awaiting -> truthfully records switch, skips member_health.retry.
  const { t: t2, entry: entry2 } = await boot({ probe: async () => true, claimTimeoutMs: 60 });
  ctx.after(() => t2.close());
  const { key: k2, ann: ann2, topic: topic2 } = await setup(t2, entry2);
  const caller2 = t2.members.save({ name: 'Caller2', handle: 'caller2', adapter: 'fixture' });
  t2.members.save({ id: ann2.id, options: { model: 'fixture-x' } });
  await entry2.invoke('recovery.policy_save', bundle(ann2.id, [{ kind: 'switch_credential', retry: true }], true, false));

  let retryInvokeCount = 0;
  const origInvoke = entry2.invoke.bind(entry2);
  entry2.invoke = (async (name: string, args: unknown, callerArg?: unknown) => {
    if (name === 'member_health.retry') retryInvokeCount += 1;
    if (name === 'members.save') {
      const res = await origInvoke(name as never, args as never, callerArg as never);
      // Wait past the 60ms hard timeout BEFORE returning to switchCredential.
      await new Promise((r) => setTimeout(r, 110));
      return res;
    }
    return origInvoke(name as never, args as never, callerArg as never);
  }) as typeof entry2.invoke;
  ctx.after(() => { entry2.invoke = origInvoke; });

  failuresLeft = 1;
  t2.a2a.send({ topicId: topic2.id, from: { kind: 'member', id: caller2.id }, content: '!fail narrow window', targets: [ann2.id] });
  const runsPath2 = join(t2.home, 'data', 'recovery', 'runs.json');
  await until(
    () => readJson<{ memberId?: string; outcome?: string }[]>(runsPath2, [])
      .some((r) => r.memberId === ann2.id && r.outcome?.includes('认领已超时未重试')),
    'truthful switch-without-retry record',
  );
  await until(() => t2.a2a.turns(topic2.id, { memberId: caller2.id }).some((one) => one.status === 'completed'), 'caller received timeout fallback');
  assert.equal(t2.members.get(ann2.id)!.key, k2.id, 'credential switch did occur');
  assert.equal(retryInvokeCount, 0, 'member_health.retry was NOT called after claim timed out during members.save');
  assert.equal(t2.a2a.turns(topic2.id, { memberId: ann2.id }).length, 1, 'no duplicate retry turn opened');
});

test('hot reloading recovery keeps a released attempt in automatic terminal state while preserving manual owner retry', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { ann, topic } = await setup(t, entry);
  const caller = t.members.save({ name: 'Caller', handle: 'callerreload', adapter: 'fixture' });
  await entry.invoke('recovery.policy_save', bundle(ann.id, [{ kind: 'retry' }]));

  const origInvoke = entry.invoke.bind(entry);
  const quotaRequest = Promise.withResolvers<void>();
  const quotaResponse = Promise.withResolvers<unknown>();
  const reloadedQuota = Promise.withResolvers<void>();
  let quotaCalls = 0;
  entry.invoke = ((name, args, callerArg) => {
    if (name === 'keys.quota') {
      if (++quotaCalls === 1) {
        quotaRequest.resolve();
        return quotaResponse.promise;
      }
      return reloadedQuota.promise.then(() => origInvoke(name, args, callerArg));
    }
    return origInvoke(name, args, callerArg);
  }) as typeof entry.invoke;
  ctx.after(() => { quotaResponse.resolve([]); reloadedQuota.resolve(); entry.invoke = origInvoke; });

  t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: caller.id },
    content: '!fail while quota check is pending', targets: [ann.id], gather: true,
  });
  await quotaRequest.promise;
  const failed = t.a2a.turns(topic.id, { memberId: ann.id })[0]!;
  assert.equal(failed.status, 'failed');
  assert.ok(!t.messages.stored(failed.replyId)?.to.includes(caller.id), 'first attempt is still claimed');

  const reloaded = await origInvoke('host.plugin_reload', { name: 'recovery' });
  assert.ok(reloaded);
  await until(() => t.a2a.turns(topic.id, { memberId: caller.id })[0]?.status === 'completed', 'caller received the final failure');
  assert.match(t.turnInput(t.a2a.turns(topic.id, { memberId: caller.id })[0]!), /Ann：异常中止/);
  assert.equal(t.a2a.turns(topic.id, { memberId: ann.id }).length, 1);

  reloadedQuota.resolve();
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(t.a2a.turns(topic.id, { memberId: ann.id }).length, 1, 'released attempt must never auto-retry after plugin reload');

  // Owner manual retry remains intact on the inbox notice / member_health.retry.
  const health = t.host.runtime.get('memberHealth').status(ann.id, 'owner');
  assert.ok(health.failures.some((f) => f.replyId === failed.replyId && f.turnId === failed.id));
  const manual = await origInvoke('member_health.retry', {
    memberId: ann.id,
    attempts: [{ replyId: failed.replyId, turnId: failed.id }],
  }, {}) as { started: string[] };
  assert.deepEqual(manual.started, [failed.replyId]);
  await until(() => t.a2a.turns(topic.id, { memberId: ann.id }).some((one) => one.status === 'completed'), 'manual owner retry completes');
});

test('a later retry policy or switch->handoff fallback does not suppress default failure back-delivery when handoff executes', async (ctx) => {
  // 1) Quota-dependent policy1 (handoff) wins over policy2 (retry): claim is released before handoff settles inputs.
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { ann, bob, topic } = await setup(t, entry);
  t.members.save({ id: bob.id, options: { model: 'fixture-y' } });
  const caller = t.members.save({ name: 'Caller', handle: 'callerhandoff', adapter: 'fixture' });
  const first = bundle(ann.id, [{ kind: 'handoff', preferMemberIds: [bob.id] }]).policies[0]!;
  const second = bundle(ann.id, [{ kind: 'retry' }]).policies[0]!;
  await entry.invoke('recovery.policy_save', { policies: [first, { ...second, id: 'p2' }] });
  t.a2a.send({ topicId: topic.id, from: owner, content: 'warmup', targets: [bob.id] });
  await until(() => t.a2a.turns(topic.id, { memberId: bob.id })[0]?.status === 'completed', 'bob available');

  t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: caller.id },
    content: '!fail normal delegation', targets: [ann.id],
  });
  await until(() => t.a2a.turns(topic.id, { memberId: bob.id }).length === 2, 'the first policy hands off to bob');
  await until(() => t.host.runtime.get('store').db.prepare('SELECT COUNT(*) AS n FROM a2a_failure_deliveries').get()?.n === 0, 'fallback completed');
  const failed = t.a2a.turns(topic.id, { memberId: ann.id })[0]!;
  assert.equal(failed.status, 'failed');
  assert.ok(t.messages.stored(failed.replyId)?.to.includes(caller.id), 'automatic handoff preserves default failure back-delivery to caller');
  await until(() => t.a2a.turns(topic.id, { memberId: caller.id }).some((one) => one.status === 'completed'), 'caller wakes on default failure back-delivery');

  // 2) Single policy with [switch_credential(retry: true), handoff] falls through to handoff when no backup key exists:
  // default failure back-delivery still reaches the caller intact.
  const { t: t2, entry: entry2 } = await boot();
  ctx.after(() => t2.close());
  const ann2 = t2.members.save({ name: 'Ann2', handle: 'annfallback', adapter: 'fixture', options: { model: 'fixture-x' } });
  const bob2 = t2.members.save({ name: 'Bob2', handle: 'bobfallback', adapter: 'fixture', options: { model: 'fixture-y' } });
  const caller2 = t2.members.save({ name: 'Caller2', handle: 'callerfallback', adapter: 'fixture' });
  const topic2 = t2.topics.create({ title: 'switch fallback to handoff' });
  await entry2.invoke('recovery.policy_save', bundle(ann2.id, [{ kind: 'switch_credential', retry: true }, { kind: 'handoff', preferMemberIds: [bob2.id] }]));
  t2.a2a.send({ topicId: topic2.id, from: owner, content: 'warmup', targets: [bob2.id] });
  await until(() => t2.a2a.turns(topic2.id, { memberId: bob2.id })[0]?.status === 'completed', 'bob2 available');

  failuresLeft = 1;
  t2.a2a.send({
    topicId: topic2.id, from: { kind: 'member', id: caller2.id },
    content: '!fail no backup key fallthrough', targets: [ann2.id],
  });
  await until(() => t2.a2a.turns(topic2.id, { memberId: bob2.id }).length === 2, 'fallthrough hands off to bob2');
  await until(() => t2.host.runtime.get('store').db.prepare('SELECT COUNT(*) AS n FROM a2a_failure_deliveries').get()?.n === 0, 'fallback completed');
  const failed2 = t2.a2a.turns(topic2.id, { memberId: ann2.id })[0]!;
  assert.ok(t2.messages.stored(failed2.replyId)?.to.includes(caller2.id), 'switch->handoff fallthrough preserves caller failure back-delivery');
  await until(() => t2.a2a.turns(topic2.id, { memberId: caller2.id }).some((one) => one.status === 'completed'), 'caller2 wakes on default failure back-delivery');
});

test('handoff rejected after fallback publication stops automatic retry, while pick-member miss still falls back to retry', async (ctx) => {
  // 1) handoff selected Bob and released claim before member_health.handoff -> rejected/skipped must NOT retry.
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { ann, bob, topic } = await setup(t, entry);
  t.members.save({ id: bob.id, options: { model: 'fixture-y' } });
  const caller = t.members.save({ name: 'Caller', handle: 'callerhandoffrace', adapter: 'fixture' });
  await entry.invoke('recovery.policy_save', bundle(ann.id, [{ kind: 'handoff', preferMemberIds: [bob.id] }, { kind: 'retry' }]));
  t.a2a.send({ topicId: topic.id, from: owner, content: 'warmup', targets: [bob.id] });
  await until(() => t.a2a.turns(topic.id, { memberId: bob.id })[0]?.status === 'completed', 'bob available');

  const origInvoke = entry.invoke.bind(entry);
  const handoffEntered = Promise.withResolvers<void>();
  const handoffResult = Promise.withResolvers<unknown>();
  entry.invoke = ((name, args, callerArg) => {
    if (name === 'member_health.handoff') {
      handoffEntered.resolve();
      return handoffResult.promise;
    }
    return origInvoke(name, args, callerArg);
  }) as typeof entry.invoke;
  ctx.after(() => { handoffResult.resolve({ handed: [], skipped: [] }); entry.invoke = origInvoke; });

  t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: caller.id },
    content: '!fail while handoff is rejected', targets: [ann.id], gather: true,
  });
  await handoffEntered.promise;
  await until(() => t.a2a.turns(topic.id, { memberId: caller.id })[0]?.status === 'completed', 'caller received the final failure');
  assert.match(t.turnInput(t.a2a.turns(topic.id, { memberId: caller.id })[0]!), /Ann：异常中止/);
  const original = t.a2a.turns(topic.id, { memberId: ann.id })[0]!;
  assert.equal(original.status, 'failed');

  handoffResult.resolve({ handed: [], skipped: [{ replyId: original.replyId, reason: 'candidate changed' }] });
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(t.a2a.turns(topic.id, { memberId: ann.id }).length, 1, 'a failed handoff after release must not reactivate the attempt');

  // 2) pickMember finds NO eligible candidate before release -> active claim survives and falls back to retry losslessly.
  const { t: t2, entry: entry2 } = await boot();
  ctx.after(() => t2.close());
  const ann2 = t2.members.save({ name: 'AnnSolo', handle: 'annsolo', adapter: 'fixture', options: { model: 'fixture-x' } });
  const caller2 = t2.members.save({ name: 'CallerSolo', handle: 'callersolo', adapter: 'fixture', options: { model: 'fixture-x' } });
  const topic2 = t2.topics.create({ title: 'no handoff candidate' });
  t2.topics.update(topic2.id, { members: [ann2.id, caller2.id] });
  // Restrict handoff to sameAdapter with no eligible peer (caller2 is excluded by full quota after warming quota_state).
  await entry2.invoke('keys.quota', { name: 'fixture', member: caller2.id }, {});
  await entry2.invoke('recovery.policy_save', bundle(ann2.id, [{ kind: 'handoff', sameAdapter: true }, { kind: 'retry' }]));

  failuresLeft = 1;
  const head2 = t2.a2a.send({ topicId: topic2.id, from: owner, content: 'solo floor', targets: [] }).message;
  t2.a2a.send({
    topicId: topic2.id, from: { kind: 'member', id: caller2.id }, replyTo: head2.id,
    content: '!fail pickMember misses then retries', targets: [ann2.id], gather: true,
  });
  await until(() => t2.a2a.turns(topic2.id, { memberId: caller2.id }).some((one) => one.status === 'completed'), 'caller2 receives replied receipt');
  assert.match(t2.turnInput(t2.a2a.turns(topic2.id, { memberId: caller2.id })[0]!), /AnnSolo：已回复/);
  assert.doesNotMatch(t2.turnInput(t2.a2a.turns(topic2.id, { memberId: caller2.id })[0]!), /异常中止/);
});

test('automatic switching for a new failure does not retry a previously terminal attempt while manual retry still works', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { key, ann, topic } = await setup(t, entry);
  const caller = t.members.save({ name: 'Caller', handle: 'callerotherattempt', adapter: 'fixture' });
  await entry.invoke('recovery.policy_save', bundle(ann.id, [{ kind: 'switch_credential', retry: true }]));

  const origInvoke = entry.invoke.bind(entry);
  const quotaEntered = Promise.withResolvers<void>();
  const quotaGate = Promise.withResolvers<unknown>();
  let quotaCalls = 0;
  entry.invoke = ((name, args, callerArg) => {
    if (name === 'keys.quota' && ++quotaCalls === 1) {
      quotaEntered.resolve();
      return quotaGate.promise;
    }
    return origInvoke(name, args, callerArg);
  }) as typeof entry.invoke;
  ctx.after(() => { quotaGate.resolve([]); entry.invoke = origInvoke; });

  t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: caller.id },
    content: '!fail before the plugin is reloaded', targets: [ann.id], gather: true,
  });
  await quotaEntered.promise;
  await origInvoke('host.plugin_reload', { name: 'recovery' });
  await until(() => t.a2a.turns(topic.id, { memberId: caller.id })[0]?.status === 'completed', 'caller received final failure');
  assert.match(t.turnInput(t.a2a.turns(topic.id, { memberId: caller.id })[0]!), /Ann：异常中止/);
  const oldFailed = t.a2a.turns(topic.id, { memberId: ann.id })[0]!;
  assert.equal(t.a2a.turns(topic.id, { memberId: ann.id }).length, 1);

  const secondTopic = t.topics.create({ title: 'later work for the same member' });
  failuresLeft = 1;
  t.a2a.send({ topicId: secondTopic.id, from: owner, content: '!fail on another topic', targets: [ann.id] });
  await until(() => t.members.get(ann.id)?.key === key.id, 'later failure caused the automatic credential switch');
  await until(() => t.a2a.turns(secondTopic.id, { memberId: ann.id }).some((one) => one.status === 'completed'), 'later failure retried successfully');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(t.a2a.turns(topic.id, { memberId: ann.id }).length, 1, 'automatic batch retry skips previously terminal attempt');

  // Owner manual retry still succeeds on the old unresolved attempt.
  const manual = await origInvoke('member_health.retry', {
    memberId: ann.id,
    attempts: [{ replyId: oldFailed.replyId, turnId: oldFailed.id }],
  }, {}) as { started: string[] };
  assert.deepEqual(manual.started, [oldFailed.replyId]);
  await until(() => t.a2a.turns(topic.id, { memberId: ann.id }).some((one) => one.status === 'completed'), 'manual owner retry still completes');
});

test('unresolved terminal claim lives on failures.json without capacity eviction and cleans up upon resolution', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { ann, topic } = await setup(t, entry);
  const caller = t.members.save({ name: 'Caller', handle: 'callerretention', adapter: 'fixture' });
  const second = t.members.save({ name: 'Ann2', handle: 'annretention', adapter: 'fixture', options: { model: 'fixture-x' } });
  const firstPolicy = bundle(ann.id, [{ kind: 'retry' }]).policies[0]!;
  const secondPolicy = bundle(second.id, [{ kind: 'retry' }]).policies[0]!;
  await entry.invoke('recovery.policy_save', { policies: [firstPolicy, { ...secondPolicy, id: 'p2' }] });

  const origInvoke = entry.invoke.bind(entry);
  const quotaEntered = Promise.withResolvers<void>();
  const quotaGate = Promise.withResolvers<unknown>();
  entry.invoke = ((name, args, callerArg) => {
    if (name === 'keys.quota' && (args as { member?: string })?.member === ann.id) {
      quotaEntered.resolve();
      return quotaGate.promise;
    }
    return origInvoke(name, args, callerArg);
  }) as typeof entry.invoke;
  ctx.after(() => { quotaGate.resolve([]); entry.invoke = origInvoke; });

  t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: caller.id },
    content: '!fail before many newer claims', targets: [ann.id], gather: true,
  });
  await quotaEntered.promise;
  const first = t.a2a.turns(topic.id, { memberId: ann.id })[0]!;
  await origInvoke('host.plugin_reload', { name: 'recovery' });
  await until(() => t.a2a.turns(topic.id, { memberId: caller.id })[0]?.status === 'completed', 'caller received final failure');

  const failuresFile = t.host.home.path('data', 'recovery', 'failures.json');
  const savedBefore = readJson<{ replyId: string; turnId: string; claimed?: boolean }[]>(failuresFile, []);
  assert.ok(savedBefore.some((ref) => ref.replyId === first.replyId && ref.turnId === first.id && ref.claimed === true));
  // Verify `claimed` is never leaked on the public Issue shape returned by memberHealth.status.
  const issue = t.host.runtime.get('memberHealth').status(ann.id, 'owner').failures.find((f) => f.turnId === first.id);
  assert.ok(issue && !('claimed' in issue));

  // Drive many newer claimed attempts on `second`; each resolves cleanly and cannot evict `first`.
  for (let i = 0; i < 6; i++) {
    failuresLeft = 1;
    t.a2a.send({ topicId: topic.id, from: owner, content: `!fail newer claim ${i}`, targets: [second.id] });
    await until(() => t.a2a.turns(topic.id, { memberId: second.id }).filter((one) => one.status === 'completed').length === i + 1, `newer claim ${i} completed`);
  }

  entry.invoke = origInvoke;
  await origInvoke('host.plugin_reload', { name: 'recovery' });
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(t.a2a.turns(topic.id, { memberId: ann.id }).length, 1, 'unresolved terminal failure stays terminal after reload');
  const savedAfter = readJson<{ replyId: string; turnId: string; claimed?: boolean }[]>(failuresFile, []);
  assert.deepEqual(savedAfter.map((ref) => ref.replyId), [first.replyId], 'resolved failures cleaned up while unresolved terminal ref remains');
});

test('automatic switch drops other attempts that expire while saving the credential and skips unclaimed out-of-scope failures', async (ctx) => {
  const networkProbe = Promise.withResolvers<boolean>();
  const { t, entry } = await boot({ probe: () => networkProbe.promise, claimTimeoutMs: 2_200 });
  ctx.after(() => { networkProbe.resolve(true); return t.close(); });
  const { key, ann, topic: olderTopic } = await setup(t, entry);
  const newerTopic = t.topics.create({ title: 'newer failed work for same member' });
  const outsideTopic = t.topics.create({ title: 'outside policy scope topic' });
  const caller = t.members.save({ name: 'Caller', handle: 'callerbatchrace', adapter: 'fixture' });
  const policy = bundle(ann.id, [{ kind: 'switch_credential', retry: true }]).policies[0]!;
  await entry.invoke('recovery.policy_save', {
    policies: [{ ...policy, guard: { ...policy.guard, topicIds: [olderTopic.id, newerTopic.id] } }],
  });

  // First, an unclaimed out-of-scope failure already reports failure to its caller.
  t.a2a.send({
    topicId: outsideTopic.id, from: { kind: 'member', id: caller.id },
    content: '!fail outside policy scope', targets: [ann.id],
  });
  await until(() => t.a2a.turns(outsideTopic.id, { memberId: caller.id })[0]?.status === 'completed', 'outside caller received failure');
  failuresLeft = 2;

  const origInvoke = entry.invoke.bind(entry);
  const reachedSave = Promise.withResolvers<void>();
  const allowSave = Promise.withResolvers<void>();
  const batches: { replyId: string; turnId: string }[][] = [];
  entry.invoke = ((name, args, callerArg) => {
    if (name === 'members.save') {
      reachedSave.resolve();
      return allowSave.promise.then(() => origInvoke(name, args, callerArg));
    }
    if (name === 'member_health.retry') {
      batches.push((args as { attempts: { replyId: string; turnId: string }[] }).attempts);
    }
    return origInvoke(name, args, callerArg);
  }) as typeof entry.invoke;
  ctx.after(() => { allowSave.resolve(); entry.invoke = origInvoke; });

  t.a2a.send({
    topicId: olderTopic.id, from: { kind: 'member', id: caller.id },
    content: '!fail older delegation pending network check', targets: [ann.id], gather: true,
  });
  await until(() => t.a2a.turns(olderTopic.id, { memberId: ann.id })[0]?.status === 'failed', 'older failure recorded');
  await new Promise((resolve) => setTimeout(resolve, 650));
  t.a2a.send({ topicId: newerTopic.id, from: owner, content: '!fail newer delegation before probe returns', targets: [ann.id] });
  await until(() => t.a2a.turns(newerTopic.id, { memberId: ann.id })[0]?.status === 'failed', 'newer failure recorded');
  const newer = t.a2a.turns(newerTopic.id, { memberId: ann.id })[0]!;

  // Release both probe candidates together. The newest attempt is selected for the switch.
  networkProbe.resolve(true);
  await Promise.race([reachedSave.promise, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('automatic switch did not reach members.save')), 1000);
    timer.unref();
  })]);
  assert.equal(t.a2a.turns(olderTopic.id, { memberId: caller.id }).length, 0, 'older attempt held at selection');
  await until(() => t.a2a.turns(olderTopic.id, { memberId: caller.id })[0]?.status === 'completed', 'older failure published after its timeout', 3000);
  assert.match(t.turnInput(t.a2a.turns(olderTopic.id, { memberId: caller.id })[0]!), /Ann：异常中止/);

  allowSave.resolve();
  await until(() => t.members.get(ann.id)?.key === key.id, 'credential saved for newer attempt');
  await until(() => t.a2a.turns(newerTopic.id, { memberId: ann.id }).some((one) => one.status === 'completed'), 'newer attempt finishes after retry');
  assert.deepEqual(
    {
      batches,
      olderAttempts: t.a2a.turns(olderTopic.id, { memberId: ann.id }).length,
      outsideAttempts: t.a2a.turns(outsideTopic.id, { memberId: ann.id }).length,
    },
    {
      batches: [[{ replyId: newer.replyId, turnId: newer.id }]],
      olderAttempts: 1,
      outsideAttempts: 1,
    },
    'batch retry must drop attempts that became terminal during members.save and skip unclaimed out-of-scope failures',
  );
});
