import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readPluginPackage } from '../src/core/plugins/plugin-manifest.ts';
import { readJson, writeJson } from '../src/core/util.ts';
import { recoveryPlugin } from '../src/plugins/recovery/index.ts';
import { defaultOutagePolicy } from '../src/plugins/recovery/policy.ts';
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
      topicOptions: () => { throw new Error('unused'); },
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
  ((await entry.invoke('recovery.runs', {})) as { runs: { id: string; kind: string; action?: string; target?: string; outcome?: string; dryRun?: boolean }[] }).runs;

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
    policies: [defaultOutagePolicy(), ...bundle(ann.id, [{ kind: 'switch_credential', retry: true }], true, false).policies],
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
  assert.deepEqual(reloadedPol.policies.map((p) => p.id), ['network-outage-retry', 'legacy-agy']);
});

test('disabling outage policy during an active outage releases ownership to auto-relay without reloading the plugin', async (ctx) => {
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
  const handoffPol = bundle(ann.id, [{ kind: 'handoff', preferMemberIds: [bob.id] }]).policies[0]!;
  await entry.invoke('recovery.policy_save', { policies: [defaultOutagePolicy(), handoffPol] });
  const handoffRuns = async () => (await readRuns(entry)).filter((r) => r.action === 'handoff');

  t.a2a.send({ topicId: topic.id, from: owner, content: '!fail please handle this', targets: [ann.id] });
  await until(() => t.host.runtime.get('notices').list().some((n) => n.key === 'recovery.outage'), 'outage owns the failure');
  assert.deepEqual(await handoffRuns(), [], 'auto-relay yields while outage owns the failure');

  // Disabling the outage policy live releases outage ownership and wakes auto-relay without reloading the plugin.
  await entry.invoke('recovery.policy_save', { policies: [defaultOutagePolicy({ enabled: false }), handoffPol] });
  await until(() => t.messages.page(topic.id).some((m) => m.to.includes(bob.id) && m.from.id === 'recovery'), 'auto-relay hands off immediately after outage release');
  assert.equal((await handoffRuns()).length, 1);
  assert.deepEqual(reloaded, [], 'plugin never reloaded when outage policy toggled off');
});

test('fresh:true quota breaks stale cache, switches credential + retries silently for gather with zero owner inbox red flash', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());

  let poolPercent = 10;
  let quotaCalls = 0;
  let annFailuresLeft = 1;
  const echo = t.instances.adapters().find((one) => one.name === 'echo')!.adapter;
  t.registerAdapter('fresh-v4', {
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
  const caller = t.members.save({ name: 'Caller', handle: 'callerfresh', adapter: 'fresh-v4' });
  const ann = t.members.save({ name: 'Ann', handle: 'annfresh', adapter: 'fresh-v4', options: { model: 'fixture-x' } });
  const topic = t.topics.create({ title: 'lossless v4 recovery' });

  const cached = await entry.invoke('keys.quota', { name: 'fresh-v4', member: ann.id }, {}) as { usedPercent?: number }[];
  assert.equal(cached[0]?.usedPercent, 10);
  const callsAfterWarm = quotaCalls;
  await entry.invoke('recovery.policy_save', bundle(ann.id, [{ kind: 'switch_credential', retry: true }], true, false));

  const noticedHealthKeys: string[] = [];
  const notices = t.host.runtime.get('notices');
  const origAdd = notices.add.bind(notices);
  notices.add = ((input: Parameters<typeof notices.add>[0]) => {
    if (input.key?.startsWith('member-health:')) noticedHealthKeys.push(input.key);
    return origAdd(input);
  }) as typeof notices.add;
  ctx.after(() => { notices.add = origAdd; });

  poolPercent = 100;
  const head = t.a2a.send({ topicId: topic.id, from: owner, content: 'delegate cleanly', targets: [] }).message;
  t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: caller.id }, replyTo: head.id,
    content: '!fail please handle', targets: [ann.id], gather: true,
  });

  await until(() => t.members.get(ann.id)!.key === key2.id, 'policy broke stale cache with fresh:true');
  await until(() => t.a2a.turns(topic.id, { memberId: caller.id }).some((one) => one.status === 'completed'), 'caller receives gather receipt');

  assert.ok(quotaCalls > callsAfterWarm);
  assert.deepEqual(noticedHealthKeys, [], 'no member-health red badge flashed during recovery');
  const callerTurns = t.a2a.turns(topic.id, { memberId: caller.id });
  assert.equal(callerTurns.length, 1);
  assert.match(t.turnInput(callerTurns[0]!), /Ann：已回复/);
  assert.doesNotMatch(t.turnInput(callerTurns[0]!), /异常中止/);
  assert.deepEqual(readJson(join(t.home, 'data', 'recovery', 'recovering.json'), []), []);
});

test('concurrent 429 failures on two topics share one credential switch via singleflight and never piggyback out-of-scope failures', async (ctx) => {
  const probeGate = Promise.withResolvers<boolean>();
  const { t, entry } = await boot({ probe: () => probeGate.promise });
  ctx.after(() => { probeGate.resolve(true); return t.close(); });
  const { key, ann, topic: topic1 } = await setup(t, entry);
  const topic2 = t.topics.create({ title: 'concurrent topic 2' });
  const outsideTopic = t.topics.create({ title: 'outside scope topic' });
  const caller = t.members.save({ name: 'Caller', handle: 'callersingleflight', adapter: 'fixture' });

  const policy = bundle(ann.id, [{ kind: 'switch_credential', retry: true }]).policies[0]!;
  await entry.invoke('recovery.policy_save', {
    policies: [defaultOutagePolicy(), { ...policy, guard: { ...policy.guard, topicIds: [topic1.id, topic2.id] } }],
  });

  // First, an out-of-scope failure happens and immediately reports back to caller.
  failuresLeft = 1;
  t.a2a.send({ topicId: outsideTopic.id, from: { kind: 'member', id: caller.id }, content: '!fail outside', targets: [ann.id] });
  await until(() => t.a2a.turns(outsideTopic.id, { memberId: caller.id }).some((one) => one.status === 'completed'), 'outside caller received failure');

  let saveCount = 0;
  const origInvoke = entry.invoke.bind(entry);
  entry.invoke = ((name, args, callerArg) => {
    if (name === 'members.save') saveCount += 1;
    return origInvoke(name, args, callerArg);
  }) as typeof entry.invoke;
  ctx.after(() => { entry.invoke = origInvoke; });

  // Both in-scope topics fail while outage probe is pending (slow probe + quota has no core timeout cutoff).
  failuresLeft = 2;
  const head1 = t.a2a.send({ topicId: topic1.id, from: owner, content: 'floor 1', targets: [] }).message;
  const head2 = t.a2a.send({ topicId: topic2.id, from: owner, content: 'floor 2', targets: [] }).message;
  t.a2a.send({ topicId: topic1.id, from: { kind: 'member', id: caller.id }, replyTo: head1.id, content: '!fail topic 1', targets: [ann.id], gather: true });
  t.a2a.send({ topicId: topic2.id, from: { kind: 'member', id: caller.id }, replyTo: head2.id, content: '!fail topic 2', targets: [ann.id], gather: true });
  await until(() => t.a2a.turns(topic1.id, { memberId: ann.id })[0]?.status === 'failed', 'topic 1 failed');
  await until(() => t.a2a.turns(topic2.id, { memberId: ann.id })[0]?.status === 'failed', 'topic 2 failed');

  probeGate.resolve(true);
  await until(() => t.members.get(ann.id)?.key === key.id, 'credential rotated');
  await until(() => t.a2a.turns(topic1.id, { memberId: caller.id }).some((one) => one.status === 'completed'), 'topic 1 gather settled');
  await until(() => t.a2a.turns(topic2.id, { memberId: caller.id }).some((one) => one.status === 'completed'), 'topic 2 gather settled');

  assert.equal(saveCount, 1, 'per-member singleflight performs exactly one members.save across concurrent 429s');
  assert.match(t.turnInput(t.a2a.turns(topic1.id, { memberId: caller.id })[0]!), /Ann：已回复/);
  assert.match(t.turnInput(t.a2a.turns(topic2.id, { memberId: caller.id })[0]!), /Ann：已回复/);
  assert.equal(t.a2a.turns(outsideTopic.id, { memberId: ann.id }).length, 1, 'out-of-scope old failure is never piggybacked');
});

test('give-up notifies non-gather caller once, settles gather without double wakeup, records owner notice, and deduplicates fallback on replay', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());

  const caller1 = t.members.save({ name: 'Caller1', handle: 'callergive1', adapter: 'fixture' });
  const caller2 = t.members.save({ name: 'Caller2', handle: 'callergive2', adapter: 'fixture' });
  const ann = t.members.save({ name: 'Ann', handle: 'anngive4', adapter: 'fixture', options: { model: 'fixture-x' } });
  const topic1 = t.topics.create({ title: 'give up non-gather' });
  const topic2 = t.topics.create({ title: 'give up gather' });
  // No backup key registered -> switch_credential fails and gives up.
  await entry.invoke('recovery.policy_save', bundle(ann.id, [{ kind: 'switch_credential', retry: true }, { kind: 'notify' }], true, false));

  // 1) Non-gather caller receives exactly one fallback notice + owner gets member-health red badge.
  failuresLeft = 1;
  t.a2a.send({ topicId: topic1.id, from: { kind: 'member', id: caller1.id }, content: '!fail no backup', targets: [ann.id] });
  await until(() => t.a2a.turns(topic1.id, { memberId: caller1.id }).some((one) => one.status === 'completed'), 'non-gather caller woken by fallback');
  await until(() => t.host.runtime.get('notices').list().some((n) => n.key?.startsWith('member-health:')), 'owner notice shown on give-up');
  const fbMsgs = t.messages.page(topic1.id).filter((m) => m.id.startsWith('msg_recfb_'));
  assert.equal(fbMsgs.length, 1, 'deterministic fallback message written once');
  assert.equal(t.a2a.turns(topic1.id, { memberId: caller1.id }).length, 1);

  // 2) Gather caller receives ONLY the gather receipt (no duplicate fallback message).
  failuresLeft = 1;
  const head2 = t.a2a.send({ topicId: topic2.id, from: owner, content: 'gather giveup', targets: [] }).message;
  t.a2a.send({ topicId: topic2.id, from: { kind: 'member', id: caller2.id }, replyTo: head2.id, content: '!fail gather no backup', targets: [ann.id], gather: true });
  await until(() => t.a2a.turns(topic2.id, { memberId: caller2.id }).some((one) => one.status === 'completed'), 'gather caller woken once');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(t.a2a.turns(topic2.id, { memberId: caller2.id }).length, 1, 'gather caller not double-woken');
  assert.match(t.turnInput(t.a2a.turns(topic2.id, { memberId: caller2.id })[0]!), /Ann：异常中止/);
  assert.equal(t.messages.page(topic2.id).filter((m) => m.id.startsWith('msg_recfb_')).length, 0, 'gather author receives receipt, not duplicate fallback');
});

test('queued auto-retry keeps accountability until started: disabling member while queued delivers fallback once to available caller', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { ann, topic } = await setup(t, entry);
  const caller = t.members.save({ name: 'Caller', handle: 'callerqueueevict', adapter: 'fixture' });
  await entry.invoke('recovery.policy_save', bundle(ann.id, [{ kind: 'retry' }]));

  const origInvoke = entry.invoke.bind(entry);
  const quotaEntered = Promise.withResolvers<void>();
  const allowQuota = Promise.withResolvers<void>();
  entry.invoke = ((name, args, callerArg) => {
    if (name === 'keys.quota' && (args as { member?: string })?.member === ann.id) {
      quotaEntered.resolve();
      return allowQuota.promise.then(() => origInvoke(name, args, callerArg));
    }
    return origInvoke(name, args, callerArg);
  }) as typeof entry.invoke;
  ctx.after(() => { allowQuota.resolve(); entry.invoke = origInvoke; });

  failuresLeft = 1;
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: caller.id }, content: '!fail will queue', targets: [ann.id] });
  await quotaEntered.promise;
  // Start a slow turn on Ann so when allowQuota releases, a2a.retry enters a2a_retries (`queued`).
  t.a2a.send({ topicId: topic.id, from: owner, content: '!slow keep ann busy', targets: [ann.id] });
  await until(() => t.a2a.live(topic.id).some((l) => l.memberId === ann.id), 'ann busy with slow turn');
  allowQuota.resolve();

  await until(() => t.a2a.queuedRetries(topic.id, 'owner').length === 1, 'auto-retry queued while ann is busy');
  const savedQueued = readJson<{ phase: string; replyId: string }[]>(join(t.home, 'data', 'recovery', 'recovering.json'), []);
  assert.equal(savedQueued.length, 1);
  assert.equal(savedQueued[0]!.phase, 'queued', 'recovering.json retains queued retry until it actually starts');
  assert.equal(t.a2a.turns(topic.id, { memberId: caller.id }).length, 0, 'caller still waiting while retry is queued');

  // Pause/disable Ann while Caller remains available -> queued retry evicted -> Caller gets fallback exactly once.
  t.members.save({ id: ann.id, enabled: false });
  await until(() => t.a2a.turns(topic.id, { memberId: caller.id }).some((one) => one.status === 'completed'), 'caller receives fallback after queued retry eviction');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(t.a2a.turns(topic.id, { memberId: caller.id }).length, 1);
  assert.equal(t.messages.page(topic.id).filter((m) => m.id.startsWith('msg_recfb_')).length, 1);
  assert.deepEqual(readJson(join(t.home, 'data', 'recovery', 'recovering.json'), []), []);
});

test('automatic handoff routes non-gather straight to peer, falls back for unseen private inputs, and settles gather in simple mode', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { ann, bob, topic } = await setup(t, entry);
  t.members.save({ id: bob.id, options: { model: 'fixture-y' } });
  const caller = t.members.save({ name: 'Caller', handle: 'callerhandoff4', adapter: 'fixture' });
  await entry.invoke('recovery.policy_save', bundle(ann.id, [{ kind: 'handoff', preferMemberIds: [bob.id] }]));
  // Warm up Bob so he is healthy.
  failuresLeft = 0;
  t.a2a.send({ topicId: topic.id, from: owner, content: 'warmup', targets: [bob.id] });
  await until(() => t.a2a.turns(topic.id, { memberId: bob.id })[0]?.status === 'completed', 'bob warmup');

  // 1) Non-gather handoff routes straight to Bob without waking Caller with failure fallback.
  failuresLeft = 1;
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: caller.id }, content: '!fail handoff me', targets: [ann.id] });
  await until(() => t.a2a.turns(topic.id, { memberId: bob.id }).length >= 2, 'bob received handoff');
  await until(() => t.a2a.turns(topic.id, { memberId: bob.id }).every((one) => one.status === 'completed'), 'bob finished handoff');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(t.a2a.turns(topic.id, { memberId: caller.id }).length, 0, 'non-gather caller is not interrupted when handoff succeeds');
  assert.equal(t.messages.page(topic.id).filter((m) => m.id.startsWith('msg_recfb_')).length, 0);

  // 2) Gather handoff transfers work to Bob AND exits recovering so gather settles without hanging.
  const topic2 = t.topics.create({ title: 'gather handoff floor' });
  failuresLeft = 1;
  const head2 = t.a2a.send({ topicId: topic2.id, from: owner, content: 'gather handoff', targets: [] }).message;
  t.a2a.send({ topicId: topic2.id, from: { kind: 'member', id: caller.id }, replyTo: head2.id, content: '!fail gather handoff', targets: [ann.id], gather: true });
  await until(() => t.a2a.turns(topic2.id, { memberId: bob.id }).some((one) => one.status === 'completed'), 'bob received gather handoff');
  await until(() => t.a2a.turns(topic2.id, { memberId: caller.id }).some((one) => one.status === 'completed'), 'gather settled after handoff');
  assert.match(t.turnInput(t.a2a.turns(topic2.id, { memberId: caller.id })[0]!), /Ann：异常中止/);

  // 3) Private input invisible to Bob: handoff cannot pick Bob, never leaks to Bob, and delivers narrowed fallback ONLY to callerPriv.
  const topic3 = t.topics.create({ title: 'private handoff fallback' });
  const callerPriv = t.members.save({ name: 'CallerPriv', handle: 'callerpriv4', adapter: 'fixture' });
  failuresLeft = 1;
  t.a2a.send({
    topicId: topic3.id, from: { kind: 'member', id: callerPriv.id },
    visibility: ['owner', callerPriv.id, ann.id], content: '!fail private item bob cannot see', targets: [ann.id],
  });
  await until(() => t.a2a.turns(topic3.id, { memberId: callerPriv.id }).some((one) => one.status === 'completed'), 'private caller received fallback for unseen input');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(t.a2a.turns(topic3.id, { memberId: bob.id }).length, 0, 'Bob never woken for private input he cannot see');
  assert.equal(t.a2a.turns(topic3.id, { memberId: callerPriv.id }).length, 1, 'private caller received fallback once');
  const privFb = t.messages.forMember(callerPriv.id).page(topic3.id).find((m) => m.id.startsWith('msg_recfb_'));
  assert.ok(privFb, 'fallback message visible to private caller');
  assert.equal(t.messages.forMember(bob.id).get(privFb.id), undefined, 'fallback message never visible to Bob');
});

test('real network outage exits recovering immediately for gather and fallback; second outage failure is not taken over', async (ctx) => {
  const probeGate = Promise.withResolvers<boolean>();
  const { t, entry } = await boot({ probe: () => probeGate.promise, backoffMs: [60_000] });
  ctx.after(() => { probeGate.resolve(false); return t.close(); });
  const { ann, topic } = await setup(t, entry);
  const keepOutageTopic = t.topics.create({ title: 'keep outage active' });
  const caller = t.members.save({ name: 'Caller', handle: 'callerout4', adapter: 'fixture' });
  await entry.invoke('recovery.policy_save', {
    policies: [defaultOutagePolicy(), ...bundle(ann.id, [{ kind: 'switch_credential', retry: true }]).policies],
  });

  failuresLeft = 2;
  // Owner-triggered failure on keepOutageTopic stays in outage.pending with no floor progress after outage confirms.
  t.a2a.send({ topicId: keepOutageTopic.id, from: owner, content: '!fail keep outage', targets: [ann.id] });
  const head = t.a2a.send({ topicId: topic.id, from: owner, content: 'outage gather', targets: [] }).message;
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: caller.id }, replyTo: head.id, content: '!fail during outage', targets: [ann.id], gather: true });
  await until(() => t.a2a.turns(keepOutageTopic.id, { memberId: ann.id })[0]?.status === 'failed', 'keep outage failed');
  await until(() => t.a2a.turns(topic.id, { memberId: ann.id })[0]?.status === 'failed', 'ann failed');

  probeGate.resolve(false);
  await until(() => t.host.runtime.get('notices').list().some((n) => n.key === 'recovery.outage'), 'outage entered pending');
  await until(() => t.a2a.turns(topic.id, { memberId: caller.id }).some((one) => one.status === 'completed'), 'gather settled immediately on outage');
  assert.match(t.turnInput(t.a2a.turns(topic.id, { memberId: caller.id })[0]!), /Ann：异常中止/);
  assert.deepEqual(readJson(join(t.home, 'data', 'recovery', 'recovering.json'), []), []);

  const outageSnap = await (await fetch(`${t.host.url}/api/recovery`)).json() as { outage: boolean };
  assert.equal(outageSnap.outage, true, 'outage remains active');

  // Second failure while already in confirmed outage bypasses takeOverFailure completely.
  failuresLeft = 1;
  const topic2 = t.topics.create({ title: 'second outage topic' });
  t.a2a.send({ topicId: topic2.id, from: { kind: 'member', id: caller.id }, content: '!fail while outage active', targets: [ann.id] });
  await until(() => t.a2a.turns(topic2.id, { memberId: caller.id }).some((one) => one.status === 'completed'), 'caller woken immediately by core default failure');
  assert.equal(t.messages.page(topic2.id).filter((m) => m.id.startsWith('msg_recfb_')).length, 0, 'core handled default back-delivery directly');
});

test('host restart resumes recovering.json (including plugin-member caller fallback), while plugin reload drains without bounce-back', async (ctx) => {
  // 1) Plugin reload drains in-flight recovering item to caller + failures.json and reloaded instance does NOT auto-retry it.
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { ann, topic } = await setup(t, entry);
  const caller = t.members.save({ name: 'Caller', handle: 'callerreload4', adapter: 'fixture' });
  await entry.invoke('recovery.policy_save', bundle(ann.id, [{ kind: 'retry' }]));

  const origInvoke = entry.invoke.bind(entry);
  const quotaEntered = Promise.withResolvers<void>();
  const holdQuota = Promise.withResolvers<void>();
  entry.invoke = ((name, args, callerArg) => {
    if (name === 'keys.quota' && (args as { member?: string })?.member === ann.id) {
      quotaEntered.resolve();
      return holdQuota.promise.then(() => origInvoke(name, args, callerArg));
    }
    return origInvoke(name, args, callerArg);
  }) as typeof entry.invoke;
  ctx.after(() => { holdQuota.resolve(); entry.invoke = origInvoke; });

  failuresLeft = 1;
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: caller.id }, content: '!fail before reload', targets: [ann.id] });
  await quotaEntered.promise;
  await entry.invoke('host.plugin_reload', { name: 'recovery' });
  holdQuota.resolve();

  await until(() => t.a2a.turns(topic.id, { memberId: caller.id }).some((one) => one.status === 'completed'), 'reload drained fallback to caller');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(t.a2a.turns(topic.id, { memberId: ann.id }).length, 1, 'reloaded recovery never auto-retries drained failure');
  assert.equal(t.host.runtime.get('memberHealth').status(ann.id, 'owner').failures.length, 1, 'failure recorded in failures.json for manual owner action');

  // Manual owner retry still works cleanly after reload!
  const failed = t.a2a.turns(topic.id, { memberId: ann.id })[0]!;
  const manual = await entry.invoke('member_health.retry', { memberId: ann.id, attempts: [{ replyId: failed.replyId, turnId: failed.id }] }) as { started: string[] };
  assert.deepEqual(manual.started, [failed.replyId]);
  await until(() => t.a2a.turns(topic.id, { memberId: ann.id }).some((one) => one.status === 'completed'), 'manual retry completes');

  // 2) Host restart resumes recovering.json after host.started so a plugin-member caller receives fallback once,
  //    and a crash between fallback send and clearing recovering.json deduplicates on next restart via deterministic ID.
  const home2 = testDirectory('recovery-restart-plugin-');
  writePluginSettings(home2, 'recovery', { endpoints: [] });
  const pluginDeliveries: string[] = [];
  let bridgeSender!: { kind: 'member'; id: string };
  const bridgePlugin = {
    name: 'bridge-caller-fixture',
    start(pCtx: Parameters<ReturnType<typeof recoveryPlugin>['start']>[0]) {
      bridgeSender = pCtx.get('members').register(pCtx, {
        name: 'Bridge', handle: 'bridgecaller', icon: 'mail', color: { primary: '#446688' },
        receive: ({ message }) => { pluginDeliveries.push(message.id); },
      }).sender;
    },
  };
  const fixturePlugin = {
    name: 'fixture-adapter-restart',
    start(pCtx: Parameters<ReturnType<typeof recoveryPlugin>['start']>[0]) {
      pCtx.implement('adapter', {
        name: 'fixture',
        adapter: {
          title: 'Fixture', protocols: ['openai'], append: false, open: fixtureOpen, quota: fixtureQuota,
        } as never,
      });
    },
  };
  const h1 = await testHost(home2, [fixturePlugin, bridgePlugin]);
  const e1 = h1.host.runtime.get('entry');
  const ann1 = h1.members.save({ name: 'Ann', handle: 'annbridge', adapter: 'fixture', options: { model: 'fixture-x' } });
  const topicB = h1.topics.create({ title: 'plugin caller restart' });
  await e1.invoke('recovery.policy_save', bundle(ann1.id, [{ kind: 'switch_credential', retry: true }]));

  const origInvoke1 = e1.invoke.bind(e1);
  const quotaHit1 = Promise.withResolvers<void>();
  const neverRelease = new Promise<void>(() => {});
  e1.invoke = ((name, args, callerArg) => {
    if (name === 'keys.quota' && (args as { member?: string })?.member === ann1.id) {
      quotaHit1.resolve();
      return neverRelease;
    }
    return origInvoke1(name, args, callerArg);
  }) as typeof e1.invoke;

  failuresLeft = 1;
  h1.a2a.send({ topicId: topicB.id, from: bridgeSender, content: '!fail plugin caller', targets: [ann1.id] });
  await quotaHit1.promise;
  assert.equal(pluginDeliveries.length, 0, 'plugin caller not woken while recovering');
  const savedBeforeCrash = readJson<unknown[]>(join(home2, 'data', 'recovery', 'recovering.json'), []);
  assert.equal(savedBeforeCrash.length, 1);
  await h1.close(true);

  // Restart host: recovery loads recovering.json in start(), resumes on host.started (after bridgePlugin registered receive),
  // finds no backup key, and delivers fallback ONCE to bridgecaller!
  const h2 = await testHost(home2, [fixturePlugin, bridgePlugin]);
  await until(() => pluginDeliveries.length === 1, 'plugin caller receives fallback once after host.started', 5000);
  assert.ok(pluginDeliveries[0]!.startsWith('msg_recfb_'));
  assert.deepEqual(readJson(join(home2, 'data', 'recovery', 'recovering.json'), []), []);
  await h2.close(true);

  // Simulate crash right AFTER fallback send succeeded and BEFORE recovering.json was cleared:
  // restoring the old recovering.json and restarting must NOT send a duplicate fallback message.
  writeJson(join(home2, 'data', 'recovery', 'recovering.json'), savedBeforeCrash);
  const h3 = await testHost(home2, [fixturePlugin, bridgePlugin]);
  ctx.after(() => h3.close());
  await until(() => readJson<unknown[]>(join(home2, 'data', 'recovery', 'recovering.json'), []).length === 0, 'replayed recovering.json cleared', 5000);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(pluginDeliveries.length, 1, 'deterministic fallback ID deduplicates crash replay');
  assert.equal(h3.messages.page(topicB.id).filter((m) => m.id.startsWith('msg_recfb_')).length, 1);
});

test('failed fallback insert keeps the taken-over attempt durable until restart commits it once', async (ctx) => {
  const { t, entry } = await boot();
  const home = t.home;
  const caller = t.members.save({ name: 'Caller', handle: 'callerjournal', adapter: 'fixture' });
  const ann = t.members.save({ name: 'Ann', handle: 'annjournal', adapter: 'fixture', options: { model: 'fixture-x' } });
  const topic = t.topics.create({ title: 'fallback rollback' });
  await entry.invoke('recovery.policy_save', bundle(ann.id, [{ kind: 'switch_credential', retry: true }]));
  const db = t.host.runtime.get('store').db;
  db.exec(`
    CREATE TEMP TRIGGER abort_recovery_fallback BEFORE INSERT ON messages
    WHEN NEW.id GLOB 'msg_recfb_*'
    BEGIN SELECT RAISE(ABORT, 'test fallback write failed'); END;
  `);
  failuresLeft = 1;
  t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: caller.id },
    content: '!fail no alternative key', targets: [ann.id],
  });
  await until(() => t.host.runtime.get('notices').list().some((n) => n.key?.startsWith('member-health:')), 'give-up reached the owner notice');
  const failed = t.a2a.turns(topic.id, { memberId: ann.id })[0]!;
  assert.equal(failed.status, 'failed');
  assert.deepEqual(t.messages.stored(failed.replyId)?.to, [], 'default delivery was taken over');
  assert.equal(t.messages.page(topic.id).filter((m) => m.id.startsWith('msg_recfb_')).length, 0, 'fallback did not commit');
  assert.equal(t.a2a.turns(topic.id, { memberId: caller.id }).length, 0);
  const journal = readJson<{ replyId: string; turnId: string; phase: string }[]>(join(home, 'data', 'recovery', 'recovering.json'), []);
  assert.ok(journal.some((one) => one.replyId === failed.replyId && one.turnId === failed.id && one.phase === 'fallback'), 'the unfinished delivery must remain durably recoverable');
  await t.close(true);

  // Restart host without the failing trigger: persisted phase:'fallback' delivers msg_recfb_* once without re-running recovery.
  const fixturePlugin = {
    name: 'fixture-adapter-fallback-resume',
    start(pCtx: Parameters<ReturnType<typeof recoveryPlugin>['start']>[0]) {
      pCtx.implement('adapter', {
        name: 'fixture',
        adapter: { title: 'Fixture', protocols: ['openai'], append: false, open: fixtureOpen, quota: fixtureQuota } as never,
      });
    },
  };
  const t2 = await testHost(home, [fixturePlugin]);
  ctx.after(() => t2.close());
  await until(() => t2.a2a.turns(topic.id, { memberId: caller.id }).some((one) => one.status === 'completed'), 'caller woken once after restart commits pending fallback', 5000);
  assert.equal(t2.messages.page(topic.id).filter((m) => m.id.startsWith('msg_recfb_')).length, 1);
  assert.equal(t2.a2a.turns(topic.id, { memberId: ann.id }).length, 1, 'restart delivered pending fallback without auto-retrying ann');
  assert.deepEqual(readJson(join(home, 'data', 'recovery', 'recovering.json'), []), []);
});

test('policy change during quota check still returns a taken-over failure to its caller', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { ann, topic } = await setup(t, entry);
  const caller = t.members.save({ name: 'Caller', handle: 'callerpolicyrace', adapter: 'fixture' });
  await entry.invoke('recovery.policy_save', bundle(ann.id, [{ kind: 'retry' }]));
  const origInvoke = entry.invoke.bind(entry);
  const quotaEntered = Promise.withResolvers<void>();
  const releaseQuota = Promise.withResolvers<void>();
  entry.invoke = ((name, args, callerArg) => {
    if (name === 'keys.quota' && (args as { member?: string })?.member === ann.id) {
      quotaEntered.resolve();
      return releaseQuota.promise.then(() => origInvoke(name, args, callerArg));
    }
    return origInvoke(name, args, callerArg);
  }) as typeof entry.invoke;
  ctx.after(() => { releaseQuota.resolve(); entry.invoke = origInvoke; });
  const journalPath = join(t.home, 'data', 'recovery', 'recovering.json');
  t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: caller.id },
    content: '!fail during policy update', targets: [ann.id],
  });
  await quotaEntered.promise;
  const failed = t.a2a.turns(topic.id, { memberId: ann.id })[0]!;
  assert.ok(readJson<{ turnId: string }[]>(journalPath, []).some((one) => one.turnId === failed.id));
  assert.deepEqual(t.messages.stored(failed.replyId)?.to, []);
  await origInvoke('recovery.policy_save', bundle(ann.id, [{ kind: 'retry' }], false));
  releaseQuota.resolve();
  await until(() => readJson<unknown[]>(journalPath, []).length === 0, 'taken-over failure reaches terminal state');
  const fallbacks = t.messages.page(topic.id).filter((m) => m.id.startsWith('msg_recfb_'));
  assert.deepEqual(fallbacks.map((m) => m.to), [[caller.id]], 'still-current failure falls back after disabling its policy');
  await until(() => t.a2a.turns(topic.id, { memberId: caller.id }).some((one) => one.status === 'completed'), 'caller receives fallback');
});

test('concurrent recovery respects each policy credential allowlist when reusing a switch', async (ctx) => {
  const probe = Promise.withResolvers<boolean>();
  const { t, entry } = await boot({ probe: () => probe.promise });
  ctx.after(() => { probe.resolve(true); return t.close(); });
  const { key: firstKey, ann, topic: firstTopic } = await setup(t, entry);
  const secondKey = await entry.invoke('keys.save', { name: 'Second test key', protocol: 'openai', apiKey: 'fixture-second' }) as { id: string };
  const secondTopic = t.topics.create({ title: 'other credential policy' });
  const caller = t.members.save({ name: 'Caller', handle: 'callerallowlist', adapter: 'fixture' });
  const policyA = bundle(ann.id, [{ kind: 'switch_credential', retry: true, keyIds: [firstKey.id] }]).policies[0]!;
  const policyB = bundle(ann.id, [{ kind: 'switch_credential', retry: true, keyIds: [secondKey.id] }]).policies[0]!;
  await entry.invoke('recovery.policy_save', {
    policies: [
      defaultOutagePolicy(),
      { ...policyA, guard: { ...policyA.guard, topicIds: [firstTopic.id] } },
      { ...policyB, id: 'p2', guard: { ...policyB.guard, topicIds: [secondTopic.id] } },
    ],
  });
  const allowed = new Map([[firstTopic.id, firstKey.id], [secondTopic.id, secondKey.id]]);
  const mismatches: { topicId: string; actual?: string; allowed?: string }[] = [];
  const retry = t.a2a.retry.bind(t.a2a);
  t.a2a.retry = (topicId, replyId, turnId) => {
    const actual = t.members.get(ann.id)?.key;
    if (actual !== allowed.get(topicId)) mismatches.push({ topicId, actual, allowed: allowed.get(topicId) });
    return retry(topicId, replyId, turnId);
  };
  ctx.after(() => { t.a2a.retry = retry; });
  failuresLeft = 2;
  for (const topic of [firstTopic, secondTopic]) {
    t.a2a.send({
      topicId: topic.id, from: { kind: 'member', id: caller.id },
      content: '!fail under topic credential policy', targets: [ann.id], gather: true,
    });
  }
  for (const topic of [firstTopic, secondTopic]) {
    await until(() => t.a2a.turns(topic.id, { memberId: ann.id })[0]?.status === 'failed', 'failure reached shared probe');
  }
  probe.resolve(true);
  for (const topic of [firstTopic, secondTopic]) {
    await until(() => t.a2a.turns(topic.id, { memberId: caller.id })[0]?.status === 'completed', 'strategy reaches terminal state');
  }
  assert.deepEqual(mismatches, [], 'recoveries must not reuse a credential outside their own policy allowlist');
});

test('restart replay finalizes the journal when fallback committed before acknowledgement', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { ann, topic } = await setup(t, entry);
  const caller = t.members.save({ name: 'Caller', handle: 'callerackedfallback', adapter: 'fixture' });
  await entry.invoke('recovery.policy_save', bundle(ann.id, [{ kind: 'retry' }]));
  const origInvoke = entry.invoke.bind(entry);
  const quotaEntered = Promise.withResolvers<void>();
  const initialQuota = Promise.withResolvers<unknown>();
  let firstQuota = true;
  entry.invoke = ((name, args, callerArg) => {
    if (name === 'keys.quota' && firstQuota) {
      firstQuota = false;
      quotaEntered.resolve();
      return initialQuota.promise;
    }
    return origInvoke(name, args, callerArg);
  }) as typeof entry.invoke;
  ctx.after(() => { initialQuota.resolve([]); entry.invoke = origInvoke; });
  const journalFile = join(t.home, 'data', 'recovery', 'recovering.json');
  t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: caller.id },
    content: '!fail before fallback journal acknowledgement', targets: [ann.id],
  });
  await quotaEntered.promise;
  const failed = t.a2a.turns(topic.id, { memberId: ann.id })[0]!;
  const beforeFallback = readJson<{ replyId: string; turnId: string; phase: string }[]>(journalFile, []);
  assert.deepEqual(beforeFallback.map(({ replyId, turnId, phase }) => ({ replyId, turnId, phase })),
    [{ replyId: failed.replyId, turnId: failed.id, phase: 'recovering' }]);
  initialQuota.resolve([{ label: 'A', usedPercent: 10, models: ['fixture-x'] }]);
  await until(() => t.a2a.turns(topic.id, { memberId: caller.id })[0]?.status === 'completed', 'caller received the fallback');
  assert.equal(t.messages.page(topic.id).filter(({ id }) => id.startsWith('msg_recfb_')).length, 1);
  assert.equal(t.a2a.turns(topic.id, { memberId: ann.id }).length, 1);
  assert.deepEqual(readJson(journalFile, []), []);

  // Recreate the crash image: the fallback is durable, but the plugin's original recovering entry has not been cleared.
  // Reload uses the same ledger-resume path as a process restart. The second quota lookup sees a full pool.
  writeJson(journalFile, beforeFallback);
  await origInvoke('host.plugin_reload', { name: 'recovery' });
  await until(() => readJson<unknown[]>(journalFile, []).length === 0, 'replayed journal finished');
  assert.equal(t.messages.page(topic.id).filter(({ id }) => id.startsWith('msg_recfb_')).length, 1);
  assert.equal(t.a2a.turns(topic.id, { memberId: ann.id }).length, 1, 'fallback already published, so this failure must not start a later automatic attempt');
});

test('restart replay respects a durable queued retry before its journal phase was acknowledged', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { ann, topic } = await setup(t, entry);
  const caller = t.members.save({ name: 'Caller', handle: 'callerqueuedcrash', adapter: 'fixture' });
  await entry.invoke('recovery.policy_save', bundle(ann.id, [{ kind: 'retry' }]));
  const origInvoke = entry.invoke.bind(entry);
  const quotaEntered = Promise.withResolvers<void>();
  const releaseQuota = Promise.withResolvers<void>();
  entry.invoke = ((name, args, callerArg) => {
    if (name === 'keys.quota') {
      quotaEntered.resolve();
      return releaseQuota.promise.then(() => origInvoke(name, args, callerArg));
    }
    return origInvoke(name, args, callerArg);
  }) as typeof entry.invoke;
  ctx.after(() => { releaseQuota.resolve(); entry.invoke = origInvoke; });
  const journalFile = join(t.home, 'data', 'recovery', 'recovering.json');
  const journal = () => readJson<{ replyId: string; phase: string }[]>(journalFile, []);
  t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: caller.id },
    content: '!fail before queued journal acknowledgement', targets: [ann.id],
  });
  await quotaEntered.promise;
  const failed = t.a2a.turns(topic.id, { memberId: ann.id })[0]!;
  const beforeQueue = journal();
  assert.deepEqual(beforeQueue.map(({ replyId, phase }) => ({ replyId, phase })), [{ replyId: failed.replyId, phase: 'recovering' }]);
  t.a2a.hold(true);
  releaseQuota.resolve();
  await until(() => journal()[0]?.phase === 'queued', 'accepted retry acknowledged by plugin');
  assert.equal(t.a2a.queuedRetries(topic.id, 'owner').length, 1);

  // Recreate the crash image: core committed the retry row immediately before the plugin wrote queued.
  writeJson(journalFile, beforeQueue);
  await origInvoke('host.plugin_reload', { name: 'recovery' });
  const fallback = () => t.messages.page(topic.id).filter(({ id }) => id.startsWith('msg_recfb_'));
  await until(() => journal()[0]?.phase === 'queued' || fallback().length > 0, 'queued journal has been reconciled after reload', 3_000);
  assert.equal(t.a2a.queuedRetries(topic.id, 'owner').length, 1, 'core retry is still accepted and waiting');
  assert.equal(fallback().length, 0, 'accepted retry must not send a premature failure report');
  assert.deepEqual(journal().map(({ replyId, phase }) => ({ replyId, phase })), [{ replyId: failed.replyId, phase: 'queued' }]);
});

test('restart replay finalizes the journal when automatic handoff committed before acknowledgement', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { ann, bob, topic } = await setup(t, entry);
  t.members.save({ id: bob.id, options: { model: 'fixture-y' } });
  const caller = t.members.save({ name: 'Caller', handle: 'callerhandoffcrash', adapter: 'fixture' });
  await entry.invoke('recovery.policy_save', bundle(ann.id, [{ kind: 'handoff', preferMemberIds: [bob.id] }]));
  failuresLeft = 0;
  t.a2a.send({ topicId: topic.id, from: owner, content: 'warmup', targets: [bob.id] });
  await until(() => t.a2a.turns(topic.id, { memberId: bob.id })[0]?.status === 'completed', 'bob warmup');

  const origInvoke = entry.invoke.bind(entry);
  const quotaEntered = Promise.withResolvers<void>();
  const releaseQuota = Promise.withResolvers<void>();
  entry.invoke = ((name, args, callerArg) => {
    if (name === 'keys.quota' && (args as { member?: string })?.member === ann.id) {
      quotaEntered.resolve();
      return releaseQuota.promise.then(() => origInvoke(name, args, callerArg));
    }
    return origInvoke(name, args, callerArg);
  }) as typeof entry.invoke;
  ctx.after(() => { releaseQuota.resolve(); entry.invoke = origInvoke; });

  const journalFile = join(t.home, 'data', 'recovery', 'recovering.json');
  failuresLeft = 1;
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: caller.id }, content: '!fail before handoff ack', targets: [ann.id] });
  await quotaEntered.promise;
  const beforeHandoff = readJson<{ replyId: string; turnId: string; phase: string }[]>(journalFile, []);
  assert.equal(beforeHandoff.length, 1);
  releaseQuota.resolve();
  await until(() => t.a2a.turns(topic.id, { memberId: bob.id }).length >= 2 && t.a2a.turns(topic.id, { memberId: bob.id }).every((one) => one.status === 'completed'), 'bob finished handoff');
  await until(() => readJson<unknown[]>(journalFile, []).length === 0, 'handoff cleared journal');
  assert.equal(t.messages.page(topic.id).filter(({ id }) => id.startsWith('msg_recho_')).length, 1);

  // Recreate crash right after automatic handoff committed and before recovering.json cleared.
  writeJson(journalFile, beforeHandoff);
  await origInvoke('host.plugin_reload', { name: 'recovery' });
  await until(() => readJson<unknown[]>(journalFile, []).length === 0, 'replayed handoff journal cleared');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(t.messages.page(topic.id).filter(({ id }) => id.startsWith('msg_recho_')).length, 1, 'no duplicate handoff message');
  assert.equal(t.messages.page(topic.id).filter(({ id }) => id.startsWith('msg_recfb_')).length, 0, 'no spurious fallback to caller');
  assert.equal(t.a2a.turns(topic.id, { memberId: bob.id }).length, 2, 'bob not woken twice');
  assert.equal(t.a2a.turns(topic.id, { memberId: caller.id }).length, 0, 'caller not interrupted');
});

test('handoff replay settles a committed transfer after the original member is paused', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { ann, bob, topic } = await setup(t, entry);
  t.members.save({ id: bob.id, options: { model: 'fixture-y' } });
  const caller = t.members.save({ name: 'Caller', handle: 'callerpausedhandoff', adapter: 'fixture' });
  await entry.invoke('recovery.policy_save', bundle(ann.id, [{ kind: 'handoff', preferMemberIds: [bob.id] }]));
  failuresLeft = 0;
  t.a2a.send({ topicId: topic.id, from: owner, content: 'warmup', targets: [bob.id] });
  await until(() => t.a2a.turns(topic.id, { memberId: bob.id })[0]?.status === 'completed', 'handoff target available');

  const origInvoke = entry.invoke.bind(entry);
  const quotaEntered = Promise.withResolvers<void>();
  const releaseQuota = Promise.withResolvers<void>();
  entry.invoke = ((name, args, callerArg) => {
    if (name === 'keys.quota' && (args as { member?: string })?.member === ann.id) {
      quotaEntered.resolve();
      return releaseQuota.promise.then(() => origInvoke(name, args, callerArg));
    }
    return origInvoke(name, args, callerArg);
  }) as typeof entry.invoke;
  ctx.after(() => { releaseQuota.resolve(); entry.invoke = origInvoke; });

  failuresLeft = 1;
  const source = t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: caller.id },
    content: '!fail before handoff debt cleared', targets: [ann.id],
  }).message;
  await quotaEntered.promise;
  const failed = t.a2a.turns(topic.id, { memberId: ann.id })[0]!;
  const journalFile = join(t.home, 'data', 'recovery', 'recovering.json');
  const beforeHandoff = readJson<{ replyId: string; turnId: string; phase: string }[]>(journalFile, []);
  assert.deepEqual(beforeHandoff.map(({ replyId, turnId, phase }) => ({ replyId, turnId, phase })),
    [{ replyId: failed.replyId, turnId: failed.id, phase: 'recovering' }]);
  const stillOwed = () => t.a2a.pending({ topicId: topic.id, memberId: ann.id }).some(({ messageId }) => messageId === source.id);
  assert.equal(stillOwed(), true);
  releaseQuota.resolve();
  await until(() => t.a2a.turns(topic.id, { memberId: bob.id }).filter((turn) => turn.status === 'completed').length === 2, 'target received committed handoff');
  const handoffs = () => t.messages.page(topic.id).filter(({ id }) => id.startsWith('msg_recho_'));
  assert.equal(handoffs().length, 1);
  assert.ok(handoffs()[0]!.content.includes(source.id), 'the committed handoff includes this input');
  assert.equal(stillOwed(), false, 'normal handoff clears the input');
  assert.deepEqual(readJson(journalFile, []), []);

  // Model interruption after the handoff message was committed, before settling any original inputs.
  // The original member was then paused before the next recovery instance reconciled the journal.
  t.members.save({ id: ann.id, enabled: false });
  t.host.runtime.get('store').db.prepare('UPDATE a2a_addressed SET read_at = NULL WHERE topic_id = ? AND member_id = ? AND message_id = ?')
    .run(topic.id, ann.id, source.id);
  assert.equal(stillOwed(), true);
  writeJson(journalFile, beforeHandoff);
  await origInvoke('host.plugin_reload', { name: 'recovery' });
  await until(() => readJson<unknown[]>(journalFile, []).length === 0, 'replayed committed handoff cleared journal');
  assert.equal(handoffs().length, 1, 'handoff remains single-delivery');
  assert.equal(stillOwed(), false, 'the already transferred input must also be settled for the paused original member');
});

test('handoff targetMemberIds strictly limits candidates in selected order and refuses unlisted healthy members', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { ann, bob, topic } = await setup(t, entry);
  const carol = t.members.save({ name: 'Carol', handle: 'caroltarget', adapter: 'fixture', options: { model: 'fixture-y' } });
  const dave = t.members.save({ name: 'Dave', handle: 'davetarget', adapter: 'fixture', options: { model: 'fixture-y' } });
  const caller = t.members.save({ name: 'Caller', handle: 'callertarget', adapter: 'fixture' });
  t.members.save({ id: bob.id, options: { model: 'fixture-y' } });
  failuresLeft = 0;
  for (const m of [bob, carol, dave]) {
    t.a2a.send({ topicId: topic.id, from: owner, content: 'warmup', targets: [m.id] });
    await until(() => t.a2a.turns(topic.id, { memberId: m.id })[0]?.status === 'completed', m.name + ' warmup');
  }

  // Strictly restrict handoff targets to [dave, carol] (in that order), excluding Bob even though Bob is healthy.
  await entry.invoke('recovery.policy_save', bundle(ann.id, [{ kind: 'handoff', targetMemberIds: [dave.id, carol.id] }]));

  // 1) Both Dave and Carol healthy -> picks Dave first (respecting user order, even though carol.id < dave.id alphabetically).
  failuresLeft = 1;
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: caller.id }, content: '!fail target #1', targets: [ann.id] });
  await until(() => t.a2a.turns(topic.id, { memberId: dave.id }).length === 2, 'Dave received first handoff');
  await until(() => t.a2a.turns(topic.id, { memberId: dave.id }).every((one) => one.status === 'completed'), 'Dave finished');
  assert.equal(t.a2a.turns(topic.id, { memberId: bob.id }).length, 1, 'unlisted Bob was never picked');
  assert.equal(t.a2a.turns(topic.id, { memberId: carol.id }).length, 1);

  // 2) Disable Dave -> picks Carol second.
  t.members.save({ id: dave.id, enabled: false });
  failuresLeft = 1;
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: caller.id }, content: '!fail target #2', targets: [ann.id] });
  await until(() => t.a2a.turns(topic.id, { memberId: carol.id }).length === 2, 'Carol received second handoff');
  await until(() => t.a2a.turns(topic.id, { memberId: carol.id }).every((one) => one.status === 'completed'), 'Carol finished');
  assert.equal(t.a2a.turns(topic.id, { memberId: bob.id }).length, 1, 'unlisted Bob still never picked');

  // 3) Disable Carol too -> Bob is STILL healthy, but targetMemberIds strictly excludes Bob so recovery gives up to caller!
  t.members.save({ id: carol.id, enabled: false });
  failuresLeft = 1;
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: caller.id }, content: '!fail target #3', targets: [ann.id] });
  await until(() => t.a2a.turns(topic.id, { memberId: caller.id }).some((one) => one.status === 'completed'), 'caller received fallback when no allowed target is healthy');
  assert.equal(t.a2a.turns(topic.id, { memberId: bob.id }).length, 1, 'unlisted healthy Bob never receives handoff');
});

test('unified outage policy respects topic scope, dryRun suggestions, and custom networkUnreachable handoff ordering', async (ctx) => {
  const { t, entry } = await boot({ probe: async () => false, backoffMs: [60_000] });
  ctx.after(() => t.close());
  const { ann, bob, topic: topicA } = await setup(t, entry);
  const topicB = t.topics.create({ title: 'outage excluded topic' });
  const topicC = t.topics.create({ title: 'offline local handoff topic' });
  t.members.save({ id: bob.id, options: { model: 'fixture-y' } });
  failuresLeft = 0;
  t.a2a.send({ topicId: topicC.id, from: owner, content: 'warmup local', targets: [bob.id] });
  await until(() => t.a2a.turns(topicC.id, { memberId: bob.id })[0]?.status === 'completed', 'bob warmup');

  // Policy 1: in topicC, networkUnreachable hands off directly to Bob (e.g. local model) instead of waiting.
  // Policy 2: in topicA only, networkUnreachable waits and retries after recovery.
  // topicB matches neither -> never queued in outage.
  await entry.invoke('recovery.policy_save', {
    policies: [
      {
        id: 'offline-local-handoff', enabled: true, dryRun: false,
        when: { path: 'issue.networkUnreachable', equals: true },
        actions: [{ kind: 'handoff', targetMemberIds: [bob.id] }],
        guard: { topicIds: [topicC.id], maxAttemptsPerReply: 1, cooldownSeconds: 60 },
      },
      {
        ...defaultOutagePolicy(),
        guard: { topicIds: [topicA.id], maxAttemptsPerReply: 1, cooldownSeconds: 60 },
      },
    ],
  });

  // 1) topicC fails while offline -> Policy 1 matches first and hands off to Bob without entering outage pending.
  failuresLeft = 1;
  t.a2a.send({ topicId: topicC.id, from: owner, content: '!fail offline local', targets: [ann.id] });
  await until(() => t.a2a.turns(topicC.id, { memberId: bob.id }).filter((one) => one.status === 'completed').length === 2, 'Bob completed offline handoff in topicC');
  const snapAfterC = await (await fetch(`${t.host.url}/api/recovery`)).json() as { outage: boolean; items: unknown[] };
  assert.equal(snapAfterC.outage, false);
  assert.deepEqual(snapAfterC.items, []);

  // 2) topicB fails while offline -> out of scope of both policies -> never enters outage pending.
  failuresLeft = 1;
  t.a2a.send({ topicId: topicB.id, from: owner, content: '!fail out of scope', targets: [ann.id] });
  await until(() => t.a2a.turns(topicB.id, { memberId: ann.id })[0]?.status === 'failed', 'topicB failed');
  await new Promise((r) => setTimeout(r, 80));
  const snapAfterB = await (await fetch(`${t.host.url}/api/recovery`)).json() as { outage: boolean; items: unknown[] };
  assert.equal(snapAfterB.outage, false);
  assert.deepEqual(snapAfterB.items, []);

  // 3) topicA fails while offline -> Policy 2 queues it in outage pending.
  failuresLeft = 1;
  t.a2a.send({ topicId: topicA.id, from: owner, content: '!fail in scope outage', targets: [ann.id] });
  await until(() => t.host.runtime.get('notices').list().some((n) => n.key === 'recovery.outage'), 'topicA entered outage');

  // 3b) While already in confirmed outage, another offline failure in topicC STILL hands off to Bob via Policy 1 without queueing in outage.
  failuresLeft = 1;
  t.a2a.send({ topicId: topicC.id, from: owner, content: '!fail offline during outage', targets: [ann.id] });
  await until(() => t.a2a.turns(topicC.id, { memberId: bob.id }).filter((one) => one.status === 'completed').length === 3, 'Bob completed offline handoff in topicC during active outage');
  const snapDuringOutage = await (await fetch(`${t.host.url}/api/recovery`)).json() as { outage: boolean; items: Array<{ topicId: string }> };
  assert.equal(snapDuringOutage.outage, true);
  assert.deepEqual(snapDuringOutage.items.map((item) => item.topicId), [topicA.id]);

  // 4) Switching outage policy to dryRun drops pending and logs a dryrun suggestion on next offline failure without queueing.
  await entry.invoke('recovery.policy_save', {
    policies: [{ ...defaultOutagePolicy(), dryRun: true }],
  });
  assert.equal(t.host.runtime.get('notices').list().some((n) => n.key === 'recovery.outage'), false);
  failuresLeft = 1;
  t.a2a.send({ topicId: topicB.id, from: owner, content: '!fail dryrun outage', targets: [ann.id] });
  const deadline = Date.now() + 10_000;
  let recordedDry = false;
  while (Date.now() < deadline) {
    if ((await readRuns(entry)).some((r) => r.kind === 'dryrun' && r.action === 'wait_network_retry')) {
      recordedDry = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(recordedDry, true, 'dryrun wait_network_retry recorded');
  const snapAfterDry = await (await fetch(`${t.host.url}/api/recovery`)).json() as { outage: boolean; items: unknown[] };
  assert.equal(snapAfterDry.outage, false);
  assert.deepEqual(snapAfterDry.items, []);
});

test('online-only policy (networkUnreachable === false) probes before deciding and never retries when offline', async (ctx) => {
  let probes = 0;
  let reachable = false;
  const { t, entry } = await boot({
    probe: async () => {
      probes += 1;
      return reachable;
    },
    backoffMs: [60_000],
  });
  ctx.after(() => t.close());
  const { ann, topic } = await setup(t, entry);
  const excludedTopic = t.topics.create({ title: 'outside online-only scope' });

  await entry.invoke('recovery.policy_save', {
    policies: [{
      id: 'online-only-retry', enabled: true, dryRun: false,
      when: { path: 'issue.networkUnreachable', equals: false },
      actions: [{ kind: 'retry' }],
      guard: { topicIds: [topic.id], maxAttemptsPerReply: 1, cooldownSeconds: 60 },
    }],
  });

  // 1) Offline failure inside scope MUST probe once and NEVER retry.
  failuresLeft = 1;
  t.a2a.send({ topicId: topic.id, from: owner, content: '!fail offline online-only', targets: [ann.id] });
  await until(() => probes === 1, 'connectivity probed for network-dependent online-only policy');
  await until(() => t.host.runtime.get('memberHealth').status(ann.id, 'owner').failures.length > 0, 'failure settled on member health');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(probes, 1);
  assert.equal(t.a2a.turns(topic.id, { memberId: ann.id }).length, 1, 'no retry while network is unreachable');

  // 2) Failure outside policy scope does NOT waste a probe.
  failuresLeft = 1;
  t.a2a.send({ topicId: excludedTopic.id, from: owner, content: '!fail out of scope', targets: [ann.id] });
  await until(() => t.a2a.turns(excludedTopic.id, { memberId: ann.id })[0]?.status === 'failed', 'excluded topic failed');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(probes, 1, 'out-of-scope failure does not trigger connectivity probe');

  // 3) Once network is reachable, a fresh in-scope failure probes and DOES retry online.
  reachable = true;
  failuresLeft = 1;
  t.a2a.send({ topicId: topic.id, from: owner, content: '!fail online retry works', targets: [ann.id] });
  await until(() => t.a2a.turns(topic.id, { memberId: ann.id }).filter((one) => one.status === 'completed').length === 1, 'online failure retried and completed');
  assert.equal(probes, 2);
});

test('replacing an active outage wait policy with an online-only handoff preserves confirmed offline state', async (ctx) => {
  const { t, entry } = await boot({ probe: async () => false, backoffMs: [60_000] });
  ctx.after(() => t.close());
  const { ann, bob, topic } = await setup(t, entry);
  t.members.save({ id: bob.id, options: { model: 'fixture-y' } });
  failuresLeft = 0;
  t.a2a.send({ topicId: topic.id, from: owner, content: 'warmup bob', targets: [bob.id] });
  await until(() => t.a2a.turns(topic.id, { memberId: bob.id })[0]?.status === 'completed', 'bob warmup');

  // Ann fails while offline -> enters outage pending under default network-outage-retry.
  failuresLeft = 1;
  t.a2a.send({ topicId: topic.id, from: owner, content: '!fail waiting in outage', targets: [ann.id] });
  await until(() => t.host.runtime.get('notices').list().some((n) => n.key === 'recovery.outage'), 'entered outage');

  // Replace the wait policy with an online-only handoff while still offline -> pending item is released as offline (NOT online).
  await entry.invoke('recovery.policy_save', {
    policies: [{
      id: 'online-only-handoff', enabled: true, dryRun: false,
      when: { path: 'issue.networkUnreachable', equals: false },
      actions: [{ kind: 'handoff', targetMemberIds: [bob.id] }],
      guard: { topicIds: [topic.id], maxAttemptsPerReply: 1, cooldownSeconds: 60 },
    }],
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(t.a2a.turns(topic.id, { memberId: bob.id }).length, 1, 'online-only handoff never fires for confirmed-offline pending reply');
  assert.equal((await readRuns(entry)).filter((r) => r.action === 'handoff').length, 0);
});

test('offline failure with an earlier quota rule uses one shared decision to reach outage wait or handoff', async (ctx) => {
  let reachable = false;
  const { t, entry } = await boot({ probe: async () => reachable, backoffMs: [60_000] });
  ctx.after(() => t.close());
  const { ann, bob, topic } = await setup(t, entry);
  // Ann uses fixture-x (quotaFull === true in fixtureQuota); Bob uses fixture-y (quotaFull === false).
  t.members.save({ id: ann.id, options: { model: 'fixture-x' } });
  t.members.save({ id: bob.id, options: { model: 'fixture-y' } });
  const topicB = t.topics.create({ title: 'offline quota-not-full handoff' });
  failuresLeft = 0;
  t.a2a.send({ topicId: topic.id, from: owner, content: 'warmup bob', targets: [bob.id] });
  await until(() => t.a2a.turns(topic.id, { memberId: bob.id })[0]?.status === 'completed', 'bob warmup');

  // Policy 1: hand off only when quota is NOT full (`not(quotaFull === true)`).
  // Policy 2: default network outage wait & retry.
  await entry.invoke('recovery.policy_save', {
    policies: [
      {
        id: 'not-full-handoff', enabled: true, dryRun: false,
        when: { not: { path: 'issue.quotaFull', equals: true } },
        actions: [{ kind: 'handoff', targetMemberIds: [bob.id] }],
        guard: { topicIds: [topic.id, topicB.id], maxAttemptsPerReply: 1, cooldownSeconds: 60 },
      },
      defaultOutagePolicy({ enabled: true, maxAttemptsPerReply: 1 }),
    ],
  });

  // 1) Ann fails while offline AND quotaFull === true -> Policy 1 does NOT match, falls through to Policy 2
  //    and enters outage pending cleanly on the very first failure (0 handoffs, 1 pending item).
  failuresLeft = 1;
  t.a2a.send({ topicId: topic.id, from: owner, content: '!fail offline quota full', targets: [ann.id] });
  await until(() => t.host.runtime.get('notices').list().some((n) => n.key === 'recovery.outage'), 'Ann entered outage wait after quota rule evaluated false');
  const snap = await (await fetch(`${t.host.url}/api/recovery`)).json() as { outage: boolean; items: Array<{ replyId: string }> };
  const annReplyId = t.a2a.turns(topic.id, { memberId: ann.id })[0]!.replyId;
  assert.equal(snap.outage, true);
  assert.deepEqual(snap.items.map((one) => one.replyId), [annReplyId]);
  assert.equal((await readRuns(entry)).filter((r) => r.action === 'handoff').length, 0);

  // 2) Once connectivity returns, the queued outage item retries automatically and completes.
  reachable = true;
  await fetch(`${t.host.url}/api/recovery/probe`, { method: 'POST' });
  await until(() => t.a2a.turns(topic.id, { memberId: ann.id }).some((one) => one.status === 'completed'), 'Ann retried and completed after recovery');

  // 3) Conversely, when Ann uses fixture-y (quotaFull === false) and fails while offline, Policy 1 matches first and hands off to Bob.
  t.members.save({ id: ann.id, options: { model: 'fixture-y' } });
  reachable = false;
  failuresLeft = 1;
  t.a2a.send({ topicId: topicB.id, from: owner, content: '!fail offline quota available', targets: [ann.id] });
  await until(() => t.a2a.turns(topicB.id, { memberId: bob.id }).some((one) => one.status === 'completed'), 'Bob took handoff when quota was not full');
  const snap2 = await (await fetch(`${t.host.url}/api/recovery`)).json() as { outage: boolean; items: unknown[] };
  assert.equal(snap2.outage, false);
  assert.deepEqual(snap2.items, []);
});

test('cancelling an outage wait while automatic retry dispatch awaits quota prevents the retry', async (ctx) => {
  let reachable = false;
  let quotaGate: PromiseWithResolvers<void> | undefined;
  let quotaEntered: PromiseWithResolvers<void> | undefined;
  const { t, entry } = await boot({ probe: async () => reachable, backoffMs: [60_000] });
  ctx.after(() => t.close());
  const echo = t.instances.adapters().find((one) => one.name === 'echo')!.adapter;
  t.registerAdapter('gated-quota', {
    ...echo,
    title: 'Gated quota fixture',
    protocols: ['openai'],
    append: false,
    open: fixtureOpen,
    quota: async () => {
      if (quotaGate) {
        quotaEntered?.resolve();
        await quotaGate.promise;
      }
      return [{ label: 'A', usedPercent: 100, models: ['fixture-x'] }];
    },
  } as never);
  const ann = t.members.save({ name: 'Ann', handle: 'anngated', adapter: 'gated-quota', options: { model: 'fixture-x' } });
  const bob = t.members.save({ name: 'Bob', handle: 'bobgated', adapter: 'fixture', options: { model: 'fixture-y' } });
  const topic = t.topics.create({ title: 'cancel during retryAll quota' });

  await entry.invoke('recovery.policy_save', {
    policies: [
      {
        id: 'not-full-handoff', enabled: true, dryRun: false,
        when: { not: { path: 'issue.quotaFull', equals: true } },
        actions: [{ kind: 'handoff', targetMemberIds: [bob.id] }],
        guard: { topicIds: [topic.id], maxAttemptsPerReply: 1, cooldownSeconds: 60 },
      },
      defaultOutagePolicy({ enabled: true, maxAttemptsPerReply: 1 }),
    ],
  });

  // 1) Offline failure enters outage pending cleanly.
  failuresLeft = 1;
  t.a2a.send({ topicId: topic.id, from: owner, content: '!fail wait then cancel', targets: [ann.id] });
  await until(() => t.host.runtime.get('notices').list().some((n) => n.key === 'recovery.outage'), 'entered outage');
  assert.equal(t.a2a.turns(topic.id, { memberId: ann.id }).length, 1);

  // 2) Network recovers -> retryAll suspends inside quota check -> owner clicks cancel -> unblock quota.
  quotaGate = Promise.withResolvers<void>();
  quotaEntered = Promise.withResolvers<void>();
  reachable = true;
  await fetch(`${t.host.url}/api/recovery/probe`, { method: 'POST' });
  await quotaEntered.promise;
  const canceled = await (await fetch(`${t.host.url}/api/recovery/cancel`, { method: 'POST' })).json() as { outage: boolean; items: unknown[] };
  assert.equal(canceled.outage, false);
  assert.deepEqual(canceled.items, []);
  quotaGate.resolve();
  await new Promise((r) => setTimeout(r, 120));

  assert.equal(t.a2a.turns(topic.id, { memberId: ann.id }).length, 1, 'cancelled wait must not dispatch an automatic retry after quota resolves');
  assert.equal((await readRuns(entry)).filter((r) => r.kind === 'wait_network_retry').length, 0);
});

test('overlapping policy saves do not drop pending outage items when superseded reconciliation aborts', async (ctx) => {
  let quotaGate: PromiseWithResolvers<void> | undefined;
  let quotaEntered: PromiseWithResolvers<void> | undefined;
  let quotaCalls = 0;
  const { t, entry } = await boot({ probe: async () => false, backoffMs: [60_000] });
  ctx.after(() => t.close());
  const echo = t.instances.adapters().find((one) => one.name === 'echo')!.adapter;
  t.registerAdapter('gated-reconcile', {
    ...echo,
    title: 'Gated reconcile fixture',
    protocols: ['openai'],
    append: false,
    open: fixtureOpen,
    quota: async () => {
      quotaCalls += 1;
      if (quotaGate && quotaCalls === 1) {
        quotaEntered?.resolve();
        await quotaGate.promise;
      }
      return [{ label: 'A', usedPercent: 100, models: ['fixture-x'] }];
    },
  } as never);
  const ann = t.members.save({ name: 'Ann', handle: 'annrec', adapter: 'gated-reconcile', options: { model: 'fixture-x' } });
  const bob = t.members.save({ name: 'Bob', handle: 'bobrec', adapter: 'fixture', options: { model: 'fixture-y' } });
  const topic1 = t.topics.create({ title: 'reconcile wait 1' });
  const topic2 = t.topics.create({ title: 'reconcile wait 2' });

  // Both topic1 and topic2 enter outage pending under default outage policy.
  failuresLeft = 2;
  t.a2a.send({ topicId: topic1.id, from: owner, content: '!fail first wait', targets: [ann.id] });
  await until(() => t.host.runtime.get('notices').list().some((n) => n.key === 'recovery.outage'), 'topic1 entered outage');
  t.a2a.send({ topicId: topic2.id, from: owner, content: '!fail second wait', targets: [ann.id] });
  await until(() => t.a2a.turns(topic2.id, { memberId: ann.id })[0]?.status === 'failed', 'topic2 failed');
  const before = await (await fetch(`${t.host.url}/api/recovery`)).json() as { items: Array<{ topicId: string }> };
  assert.equal(before.items.length, 2);

  // Save 1 would drop topic1 (wait scoped only to topic2) and pauses on topic2's quota check.
  quotaGate = Promise.withResolvers<void>();
  quotaEntered = Promise.withResolvers<void>();
  const save1 = entry.invoke('recovery.policy_save', {
    policies: [
      {
        id: 'topic2-quota-handoff', enabled: true, dryRun: false,
        when: { not: { path: 'issue.quotaFull', equals: true } },
        actions: [{ kind: 'handoff', targetMemberIds: [bob.id] }],
        guard: { topicIds: [topic2.id], maxAttemptsPerReply: 1, cooldownSeconds: 60 },
      },
      { ...defaultOutagePolicy(), guard: { topicIds: [topic2.id], maxAttemptsPerReply: 1, cooldownSeconds: 60 } },
    ],
  });
  await quotaEntered.promise;

  // Save 2 supersedes Save 1 and restores global default outage policy -> MUST keep BOTH topic1 and topic2 in pending!
  await entry.invoke('recovery.policy_save', { policies: [defaultOutagePolicy()] });
  quotaGate.resolve();
  await save1;

  const after = await (await fetch(`${t.host.url}/api/recovery`)).json() as { outage: boolean; items: Array<{ topicId: string }> };
  assert.equal(after.outage, true);
  assert.deepEqual(after.items.map((one) => one.topicId).sort(), [topic1.id, topic2.id].sort(), 'latest save keeps both pending outage items intact');
});

test('host restart while an offline passive policy awaits quota preserves the candidate and resumes outage wait', async (ctx) => {
  const home = testDirectory('recovery-restart-deciding-');
  writeJson(join(home, 'settings.json'), { 'plugins.disabled': ['recovery'] });
  writePluginSettings(home, 'recovery', { endpoints: ['http://127.0.0.1:9/injected'] });

  let quotaGate: PromiseWithResolvers<void> | undefined = Promise.withResolvers<void>();
  let quotaEntered = Promise.withResolvers<void>();
  let probesBefore = 0;
  const loadRecovery = async (t: T, probeFn: () => Promise<boolean>) => {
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
      topicOptions: () => { throw new Error('unused'); },
      topic: () => { throw new Error('unused'); },
      reload: () => {},
    }, { probe: probeFn, backoffMs: [60_000] }));
  };
  const registerGated = (t: T) => {
    const echo = t.instances.adapters().find((one) => one.name === 'echo')!.adapter;
    t.registerAdapter('restart-gated', {
      ...echo,
      title: 'Restart gated quota',
      protocols: ['openai'],
      append: false,
      open: fixtureOpen,
      quota: async () => {
        if (quotaGate) {
          quotaEntered.resolve();
          await quotaGate.promise;
        }
        return [{ label: 'A', usedPercent: 100, models: ['fixture-x'] }];
      },
    } as never);
  };

  // 1) Boot host 1: passive `not(quotaFull === true) -> notify` placed ahead of default outage wait.
  const t1 = await testHost(home);
  registerGated(t1);
  await loadRecovery(t1, async () => { probesBefore += 1; return false; });
  const ann = t1.members.save({ name: 'Ann', handle: 'annrest', adapter: 'restart-gated', options: { model: 'fixture-x' } });
  const topic = t1.topics.create({ title: 'restart during passive quota decision' });
  await t1.host.runtime.get('entry').invoke('recovery.policy_save', {
    policies: [
      {
        id: 'not-full-notify', enabled: true, dryRun: false,
        when: { not: { path: 'issue.quotaFull', equals: true } },
        actions: [{ kind: 'notify' }],
        guard: { topicIds: [topic.id], maxAttemptsPerReply: 1, cooldownSeconds: 60 },
      },
      defaultOutagePolicy({ enabled: true, maxAttemptsPerReply: 1 }),
    ],
  });

  // Trigger offline failure -> probe returns false -> passive evaluator suspends on quota check.
  failuresLeft = 1;
  t1.a2a.send({ topicId: topic.id, from: owner, content: '!fail before restart', targets: [ann.id] });
  await quotaEntered.promise;
  assert.equal(probesBefore, 1);
  const replyId = t1.a2a.turns(topic.id, { memberId: ann.id })[0]!.replyId;

  // Candidate MUST remain persisted on disk while decision is still in flight; cleanly stop host 1 (keep dir).
  const savedBeforeStop = readJson<{ candidates?: Array<{ replyId: string }> }>(join(home, 'data', 'recovery', 'pending.json'), {});
  assert.deepEqual((savedBeforeStop.candidates ?? []).map((one) => one.replyId), [replyId], 'pending.json preserves deciding candidate');
  await t1.close(true);
  quotaGate.resolve();

  // 2) Restart host 2 on the same home dir with unblocked quota -> MUST re-probe, decide, and enqueue into outage pending!
  quotaGate = undefined;
  let probesAfter = 0;
  let reachableAfter = false;
  const t2 = await testHost(home);
  ctx.after(() => t2.close());
  registerGated(t2);
  await loadRecovery(t2, async () => { probesAfter += 1; return reachableAfter; });

  await until(() => t2.host.runtime.get('notices').list().some((n) => n.key === 'recovery.outage'), 'restarted host resumed candidate into outage wait');
  assert.ok(probesAfter >= 1, 'restarted host probed the persisted candidate');
  const snap = await (await fetch(`${t2.host.url}/api/recovery`)).json() as { outage: boolean; items: Array<{ replyId: string }> };
  assert.equal(snap.outage, true);
  assert.deepEqual(snap.items.map((one) => one.replyId), [replyId]);

  // 3) Once connectivity returns after restart, the recovered item automatically retries and completes.
  reachableAfter = true;
  await fetch(`${t2.host.url}/api/recovery/probe`, { method: 'POST' });
  await until(() => t2.a2a.turns(topic.id, { memberId: ann.id }).some((one) => one.status === 'completed'), 'restarted outage wait retried and completed');
});

test('relay notices default to source:recovery with message open links, and opening/clearing them leaves the member-health actionable notice intact', async (ctx) => {
  const { t, entry } = await boot();
  ctx.after(() => t.close());
  const { ann, topic } = await setup(t, entry);
  t.members.save({ id: ann.id, options: { model: 'fixture-x' } });

  // Policy with notify action: passive failure posts recovery-relay:<replyId>, while failures.ts owns member-health:<ann.id>.
  await entry.invoke('recovery.policy_save', bundle(ann.id, [{ kind: 'notify' }], true, false, '策略 A'));
  failuresLeft = 1;
  const turn1 = await sendFailing(t, { ann, topic });
  const notices = t.host.runtime.get('notices');
  await until(() => notices.list().some((n) => n.key === `recovery-relay:${turn1.replyId}`), 'relay notify notice posted');
  const relay1 = notices.list().find((n) => n.key === `recovery-relay:${turn1.replyId}`)!;
  assert.deepEqual(relay1.group, {
    key: 'source:recovery',
    title: '异常恢复',
    titleI18n: { key: 'host.notice.sources.recovery' },
  });
  assert.equal(relay1.open, `chat-${topic.id}/${turn1.replyId}`);
  const health1 = notices.list().find((n) => n.key === `member-health:${turn1.replyId}`);
  assert.ok(health1 && health1.actions?.length, 'member-health actionable notice exists alongside relay explanation');

  // Opening the relay notice clears only the informational relay notice; the member-health actionable notice stays.
  const clearRelay = await fetch(`${t.host.url}/api/notices/${relay1.id}?at=${relay1.at}`, { method: 'DELETE' });
  assert.equal(clearRelay.status, 200);
  assert.equal(notices.list().some((n) => n.id === relay1.id), false);
  assert.equal(notices.list().some((n) => n.id === health1!.id), true, 'member-health actionable notice survives after opening relay notice');

  // Agent-to-agent failure enters takeOverFailure -> recoverItem: policy 1 retries once (count=1),
  // then the failed retry hits maxAttemptsPerReply=1 while policy 2 keeps takeOver active, emitting recovery-relay-limit:<replyId>.
  const echo = t.instances.adapters().find((one) => one.name === 'echo')!.adapter;
  t.registerAdapter('alwaysfail', {
    ...echo,
    title: 'AlwaysFail client',
    protocols: ['openai'],
    append: false,
    options: async () => [{ key: 'model', kind: 'string', label: 'Model', options: [{ value: 'fixture-x', label: 'Fixture X' }] }],
    open: (instCtx: InstanceContext): Instance => ({
      async start() { return 'session-af-' + Math.random().toString(36).slice(2); },
      send(input) {
        setTimeout(() => {
          instCtx.emit({ type: 'turn_end', turn: input.turnId, outcome: 'failed', error: 'always fails' });
        }, 10);
      },
      async interrupt() {},
      answer() {},
      async stop() {},
    }),
    quota: fixtureQuota,
  } as never);
  const doomed = t.members.save({ name: 'Doomed', handle: 'doomedlimit', adapter: 'alwaysfail', options: { model: 'fixture-x' } });
  const caller = t.members.save({ name: 'Caller', handle: 'callerlimit', adapter: 'fixture' });
  await entry.invoke('recovery.policy_save', {
    policies: [
      {
        id: 'p-limit', enabled: true, dryRun: false,
        when: { path: 'issue.quotaFull', equals: true },
        actions: [{ kind: 'retry' }],
        guard: { memberIds: [doomed.id], maxAttemptsPerReply: 1, cooldownSeconds: 1 },
      },
      {
        id: 'p-fallback', enabled: true, dryRun: false,
        when: { path: 'issue.quotaFull', equals: true },
        actions: [{ kind: 'retry' }],
        guard: { memberIds: [doomed.id], maxAttemptsPerReply: 2, cooldownSeconds: 1 },
      },
    ],
  });
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: caller.id }, content: 'retry limit check', targets: [doomed.id] });
  await until(() => notices.list().some((n) => n.key?.startsWith('recovery-relay-limit:')), 'relay limit notice posted');
  const limitNotice = notices.list().find((n) => n.key?.startsWith('recovery-relay-limit:'))!;
  const limitReplyId = limitNotice.key!.slice('recovery-relay-limit:'.length);
  assert.deepEqual(limitNotice.group, {
    key: 'source:recovery',
    title: '异常恢复',
    titleI18n: { key: 'host.notice.sources.recovery' },
  });
  assert.equal(limitNotice.open, `chat-${topic.id}/${limitReplyId}`);
  await until(() => notices.list().some((n) => n.key === `member-health:${limitReplyId}`), 'member-health notice posted after retry limit');
});
