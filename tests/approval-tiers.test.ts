import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Plugin } from '../src/runtime/runtime.ts';
import { object } from '../src/core/ops.ts';
import type { Card } from '../src/sdk/contracts.ts';
import { runSessionMcp, testDirectory, testHost, until } from './helpers.ts';

type T = Awaited<ReturnType<typeof testHost>>;

/** What the demo operations did, and the state a standing permission is bound to. */
const state = { runs: [] as string[], version: 1 };

const demo: Plugin = {
  name: 'tiers-demo',
  start(ctx) {
    const entry = ctx.get('entry');
    const what = object({ what: { type: 'string' } }, ['what']);
    const id = object({ id: { type: 'string' } }, ['id']);
    ctx.effect(entry.group('demo', 'approval tiers'));
    ctx.effect(entry.op({
      name: 'demo.read', about: 'read', http: ['GET', '/api/demo/read'], agent: true,
      tool: { server: 'hostlet', name: 'demo_read' }, run: () => { state.runs.push('read'); return 'read'; },
    }));
    ctx.effect(entry.op({
      name: 'demo.flip', about: 'flip', input: what, http: ['POST', '/api/demo/flip'], agent: 'approve', loosen: 'free',
      // `late` has nothing to bind to until version 2.
      grant: ({ what }) => what === 'nuke' || (what === 'late' && state.version < 2) ? undefined : { key: `${what}|v${state.version}`, label: `flip ${what}` },
      grantKey: /^\w+\|v\d+$/,
      run: ({ what }) => { state.runs.push(`flip ${what}`); return 'flipped'; },
    }));
    ctx.effect(entry.op({
      name: 'demo.lock', about: 'lock', http: ['POST', '/api/demo/lock'], agent: 'approve', loosen: 'owner',
      run: () => { state.runs.push('lock'); return 'locked'; },
    }));
    ctx.effect(entry.op({
      name: 'demo.default_free', about: 'default loosenable approve op',
      input: object({ secret: { type: 'string', secret: true } }),
      http: ['POST', '/api/demo/default-free'], agent: 'approve',
      run: ({ secret }) => { state.runs.push(`default:${secret ?? 'plain'}`); return 'ok'; },
    }));
    ctx.effect(entry.op({
      name: 'demo.gate', about: 'caller-named review gate',
      input: object({ reviewer: { type: 'string', member: true } }, ['reviewer']),
      http: ['POST', '/api/demo/gate'], agent: 'approve',
      subjects: () => [],
      signers: ({ reviewer }) => [reviewer],
      sign: { members: 1 },
      run: () => { state.runs.push('gate'); return 'gated'; },
    }));
    ctx.effect(entry.op({
      name: 'demo.mark', about: 'mark a topic', input: id, http: ['POST', '/api/demo/mark/:id'], agent: 'approve', loosen: 'free',
      topic: 'id', reach: 'own', run: ({ id }) => { state.runs.push(`mark ${id}`); return 'marked'; },
    }));
    ctx.effect(entry.op({
      name: 'demo.human', about: 'person only', http: ['POST', '/api/demo/human'], run: () => 'human',
    }));
  },
};

async function hostlet(t: T, topicId: string, memberId: string) {
  const servers = await runSessionMcp(t.host.runtime, { topicId, member: t.members.get(memberId)! });
  const { url, headers } = servers.find((s) => s.name === 'hostlet')!;
  return async (name: string, args: unknown = {}) => {
    const res = await fetch(url!, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const { result } = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
    return { text: result.content[0]!.text, isError: result.isError === true };
  };
}

async function tiersHost(home = testDirectory('hostlet-tiers-')) {
  state.runs = [];
  state.version = 1;
  const t = await testHost(home, [demo]);
  const ann = t.members.list().find((one) => one.handle === 'ann') ?? t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.list().find((one) => one.title === 't') ?? t.topics.create({ title: 't' });
  const tool = await hostlet(t, topic.id, ann.id);
  const cards = t.host.runtime.get('cards');
  const card = (id: string) => cards.get(id)!.parts[0] as Card;
  const pending = () => cards.pending({ topicId: topic.id });
  const post = (path: string, body?: object) => fetch(`${t.host.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: t.host.url }, body: JSON.stringify(body ?? {}),
  });
  const answer = (id: string, approved: boolean, remember?: boolean) => post(`/api/cards/${id}/answer`, { rev: card(id).rev, approved, remember });
  const invoke = (name: string, args: object = {}) => tool('host_invoke', { name, args, why: 'test' });
  /** The card the last request sent, if it sent one. */
  const asked = (text: string) => pending().find((one) => text.includes(one.id));
  const settle = (id: string) => until(() => !!card(id).outcome, 'the approved step to run');
  const rules = () => (t.config.get('settings', 'approval.rules') ?? []) as { op: string; tier?: string; key?: string; card?: string; at?: string }[];
  const put = (path: string, body: object) => fetch(`${t.host.url}${path}`, {
    method: 'PUT', headers: { 'content-type': 'application/json', origin: t.host.url }, body: JSON.stringify(body),
  });
  const setRules = async (list: object[]) => {
    const res = await put('/api/config', { scope: 'settings', updates: { 'approval.rules': list } });
    assert.equal(res.status, 200, await res.text());
  };
  const notice = () => t.host.runtime.get('notices').list().find((one) => one.key === 'host-api.rules');
  return { ...t, ann, topic, tool, card, pending, answer, invoke, asked, settle, rules, setRules, notice, post };
}

test('allow from now on records a keyed override, later calls run directly, and removing it asks again', async (test) => {
  const t = await tiersHost();
  test.after(() => t.close());
  const first = await t.invoke('demo.flip', { what: 'a' });
  const message = t.asked(first.text)!;
  const card = t.card(message.id);
  assert.equal(card.remember, '以后都允许：flip a');
  assert.deepEqual(card.data, { steps: [{ op: 'demo.flip', args: { what: 'a' }, grant: 'a|v1' }], standing: { key: 'a|v1', label: 'flip a' } });
  assert.equal((await t.answer(message.id, true, true)).status, 200);
  await t.settle(message.id);
  assert.equal(t.card(message.id).outcome?.ok, true);
  assert.equal(t.card(message.id).answer?.remember, true);
  assert.deepEqual(t.rules().map(({ op, tier, key, card }) => ({ op, tier, key, card })), [{ op: 'demo.flip', tier: 'free', key: 'a|v1', card: message.id }]);
  assert.match(t.rules()[0]!.at!, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(state.runs, ['flip a']);

  assert.equal((await t.invoke('demo.flip', { what: 'a' })).text, 'flipped');
  assert.deepEqual(state.runs, ['flip a', 'flip a']);
  // Another object, or the same one in another state, is not covered.
  assert.match((await t.invoke('demo.flip', { what: 'b' })).text, /已提请审批/);
  state.version = 2;
  assert.match((await t.invoke('demo.flip', { what: 'a' })).text, /已提请审批/);
  state.version = 1;

  await t.setRules([]);
  assert.match((await t.invoke('demo.flip', { what: 'a' })).text, /已提请审批/);
  assert.deepEqual(state.runs, ['flip a', 'flip a']);
});

test('what was approved is what runs: a changed grant key is not executed', async (test) => {
  const t = await tiersHost();
  test.after(() => t.close());
  const asked = await t.invoke('demo.flip', { what: 'a' });
  const id = t.asked(asked.text)!.id;
  state.version = 2;
  assert.equal((await t.answer(id, true, true)).status, 200);
  await t.settle(id);
  assert.equal(t.card(id).outcome?.ok, false);
  assert.match(t.card(id).outcome!.text!, /批准的对象已经变了/);
  assert.deepEqual(state.runs, []);
  assert.deepEqual(t.rules(), []);
});

test('only loosenable calls offer allow from now on, and the answer is refused on cards without it', async (test) => {
  const t = await tiersHost();
  test.after(() => t.close());
  const nuke = t.asked((await t.invoke('demo.flip', { what: 'nuke' })).text)!;
  assert.equal(t.card(nuke.id).remember, undefined);
  const lock = t.asked((await t.invoke('demo.lock')).text)!;
  assert.equal(t.card(lock.id).remember, undefined);
  assert.equal((await t.answer(lock.id, true, true)).status, 400);
  const other = t.topics.create({ title: 'other' });
  const outside = t.asked((await t.invoke('demo.mark', { id: other.id })).text)!;
  assert.equal(t.card(outside.id).remember, undefined);
  const own = t.asked((await t.invoke('demo.mark', {})).text)!;
  assert.equal(t.card(own.id).remember, '以后都允许：所有 demo.mark 调用');
});

test('overrides outside what an operation declares do not take effect and are reported once', async (test) => {
  const t = await tiersHost();
  test.after(() => t.close());
  await t.setRules([
    { op: 'demo.lock', tier: 'free' },
    { op: 'demo.flip', tier: 'free' },
    { op: 'demo.human', tier: 'free' },
    { op: 'demo.mark', tier: 'free' },
    { op: 'demo.flip', tier: 'free', key: 'a' },
  ]);
  assert.match((await t.invoke('demo.lock')).text, /已提请审批/);
  assert.match((await t.invoke('demo.flip', { what: 'a' })).text, /已提请审批/);
  assert.match((await t.invoke('demo.human')).text, /不给成员/);
  const text = t.notice()!.text;
  assert.match(text, /4 条不生效/);
  assert.match(text, /demo\.flip（a）：授权对象不完整/);
  assert.match((await t.invoke('demo.flip', { what: 'a' })).text, /已提请审批/);
  assert.match(text, /demo\.lock：这个操作不能放宽/);
  assert.match(text, /demo\.flip：这个操作只能按授权对象放行/);
  assert.match(text, /demo\.human：只能人做的操作不能覆盖/);
  // A valid loosening runs in the member's own topic, and outside its reach still needs approval.
  assert.equal((await t.invoke('demo.mark', {})).text, 'marked');
  const other = t.topics.create({ title: 'other' });
  assert.match((await t.invoke('demo.mark', { id: other.id })).text, /已提请审批/);
  assert.deepEqual(state.runs, [`mark ${t.topic.id}`]);
});

test('tightening applies to host_invoke and direct tools, at once, and also while the approval plugin is away', async (test) => {
  const home = testDirectory('hostlet-tiers-');
  let t = await tiersHost(home);
  assert.equal((await t.tool('demo_read')).text, 'read');
  await t.setRules([{ op: 'demo.read', tier: 'owner' }]);
  assert.match((await t.invoke('demo.read')).text, /已提请审批/);
  assert.match((await t.tool('demo_read', {})).text, /要带 why|已提请审批/);

  // Saved while the approval plugin is stopped: it applies before the save returns, and after a restart.
  await t.setRules([]);
  await t.host.runtime.disable('host-api');
  assert.equal((await t.tool('demo_read', {})).text, 'read');
  await t.setRules([{ op: 'demo.read', tier: 'owner' }]);
  assert.match((await t.tool('demo_read', {})).text, /现在没有地方提请/);
  assert.deepEqual(state.runs, ['read', 'read']);
  t.config.set('settings', 'plugins.disabled', ['host-api']);
  await t.close(true);

  t = await tiersHost(home);
  test.after(() => t.close());
  assert.equal(t.host.runtime.list().find((one) => one.name === 'host-api')?.state, 'stopped');
  assert.match((await t.tool('demo_read', {})).text, /现在没有地方提请/);
  assert.deepEqual(state.runs, []);
});

test('a member may request an approval-exception change, but only the owner settles it', async (test) => {
  const t = await tiersHost();
  test.after(() => t.close());
  const said = await t.invoke('host.config_set', { scope: 'settings', updates: { 'approval.rules': [{ op: 'demo.flip', tier: 'owner' }] } });
  const message = t.asked(said.text);
  assert.ok(message, 'the request becomes a card instead of being refused');
  assert.equal((message.parts[0] as Card).quorum, undefined, 'owner-only settings never open to co-signers');
  assert.deepEqual(t.rules(), [], 'nothing is written before the owner answers');
  assert.equal((await t.answer(message.id, true)).status, 200);
  await t.settle(message.id);
  assert.deepEqual(t.rules().map(({ op, tier }) => ({ op, tier })), [{ op: 'demo.flip', tier: 'owner' }]);
});

test('when keeping allow from now on fails, the step still shows it ran', async (test) => {
  const t = await tiersHost();
  test.after(() => t.close());
  const id = t.asked((await t.invoke('demo.flip', { what: 'a' })).text)!.id;
  // The setting cannot be written now: the operation stopped allowing loosening after the card was sent.
  const entry = t.host.runtime.get('entry');
  const flip = entry.ops().ops.find((one) => one.name === 'demo.flip')!;
  flip.grantKey = /^never$/;
  assert.equal((await t.answer(id, true, true)).status, 200);
  await t.settle(id);
  const outcome = t.card(id).outcome!;
  assert.equal(outcome.ok, true);
  assert.match(outcome.text!, /已执行。以后都允许没有保存/);
  assert.deepEqual(state.runs, ['flip a']);
  assert.deepEqual(t.rules(), []);
});

test('plugin operations bind their standing permission to the installation, action and code', async (test) => {
  const t = await tiersHost();
  test.after(() => t.close());
  const ops = t.host.runtime.get('entry').ops().ops;
  const op = (name: string) => ops.find((one) => one.name === name)!;
  assert.equal(op('host.plugin_uninstall').grant!({ name: 'tiers-demo', purgeData: true }), undefined);
  assert.equal(op('host.plugin_uninstall').grant!({ name: 'signals' }), undefined);
  const enable = op('host.plugin_switch').grant!({ name: 'signals', action: 'enable' });
  const disable = op('host.plugin_switch').grant!({ name: 'signals', action: 'disable' });
  assert.ok(enable && disable);
  assert.match(enable.key, /^signals\|builtin:0:0\|enable\|[0-9a-f]{16}$/);
  assert.equal(disable.key, 'signals|builtin:0:0|disable');
  assert.equal(op('topics.restore').loosen, undefined);
  for (const name of ['host.config_set', 'members.save', 'members.remove', 'keys.save', 'keys.remove']) {
    assert.equal(op(name)?.loosen, 'owner', name);
  }
  for (const name of ['host.plugin_install', 'host.plugin_update', 'mcp.save', 'schedule.create']) {
    assert.equal(op(name)?.loosen, undefined, name);
  }
  assert.equal(existsSync(join(t.home, 'entry-policy.json')), false);
  // Checked again in the plugin change queue, where the change happens: a stale key is not run.
  await assert.rejects(Promise.resolve(op('host.plugin_switch').run({ name: 'signals', action: 'disable' }, { grant: 'signals|builtin:0:0|enable|0000000000000000' })), /批准的对象已经变了/);
  await assert.rejects(Promise.resolve(op('host.plugin_uninstall').run({ name: 'signals' }, { grant: 'signals|builtin:0:0' })), /批准的对象已经变了/);
  assert.equal(t.host.runtime.list().find((one) => one.name === 'signals')?.state, 'started');
});

test('a call approved with nothing to bind to is not run once there is an object', async (test) => {
  const t = await tiersHost();
  test.after(() => t.close());
  const id = t.asked((await t.invoke('demo.flip', { what: 'late' })).text)!.id;
  assert.deepEqual(t.card(id).data, { steps: [{ op: 'demo.flip', args: { what: 'late' }, grant: null }] });
  state.version = 2;
  assert.equal((await t.answer(id, true)).status, 200);
  await t.settle(id);
  assert.match(t.card(id).outcome!.text!, /批准的对象已经变了/);
  assert.deepEqual(state.runs, []);
});

test('loosening waits for the approval plugin; tightening does not', async (test) => {
  const t = await tiersHost();
  test.after(() => t.close());
  const entry = t.host.runtime.get('entry');
  const flip = () => entry.say('demo.flip', { what: 'a' }, { member: t.ann, topicId: t.topic.id, why: 'test' }).then(String, (error: Error) => error.message);
  await t.setRules([{ op: 'demo.flip', tier: 'free', key: 'a|v1' }]);
  assert.equal(await flip(), 'flipped');
  await t.host.runtime.disable('host-api');
  assert.match(await flip(), /现在没有地方提请/);
  await t.host.runtime.enable('host-api');
  assert.equal(await flip(), 'flipped');
  assert.deepEqual(state.runs, ['flip a', 'flip a']);
});

test('allow from now on is not kept while a tightening rule covers the call', async (test) => {
  const t = await tiersHost();
  test.after(() => t.close());
  const id = t.asked((await t.invoke('demo.flip', { what: 'a' })).text)!.id;
  await t.setRules([{ op: 'demo.flip', tier: 'owner' }]);
  assert.equal((await t.answer(id, true, true)).status, 200);
  await t.settle(id);
  const outcome = t.card(id).outcome!;
  assert.equal(outcome.ok, true);
  assert.match(outcome.text!, /以后都允许没有保存：.*现在要求机主批准.*下次仍需批准/);
  assert.deepEqual(t.rules().map(({ op, tier }) => ({ op, tier })), [{ op: 'demo.flip', tier: 'owner' }]);
  assert.deepEqual(state.runs, ['flip a']);
});

test('a key frozen on the card does not match once the operation stops declaring grant', async (test) => {
  const t = await tiersHost();
  test.after(() => t.close());
  const id = t.asked((await t.invoke('demo.flip', { what: 'a' })).text)!.id;
  const flip = t.host.runtime.get('entry').ops().ops.find((one) => one.name === 'demo.flip')!;
  const declared = flip.grant;
  flip.grant = undefined;
  test.after(() => { flip.grant = declared; });
  assert.equal((await t.answer(id, true)).status, 200);
  await t.settle(id);
  assert.match(t.card(id).outcome!.text!, /批准的对象已经变了/);
  assert.deepEqual(state.runs, []);
});

test('an installed plugin: plain uninstall and switching off can be allowed for good, purging and enabling cannot', async (test) => {
  const t = await tiersHost();
  test.after(() => t.close());
  const source = testDirectory('hostlet-tiers-plugin-');
  writeFileSync(join(source, 'plugin.yaml'), 'pluginId: tiers-ext\n');
  writeFileSync(join(source, 'index.mjs'), "export default { name: 'tiers-ext', start() {} };");
  assert.equal((await t.post('/api/plugins/install', { source: { kind: 'local-directory', path: source } })).status, 200);
  const offer = async (name: string, args: object) => t.card(t.asked((await t.invoke(name, args)).text)!.id).remember;
  assert.match((await offer('host.plugin_uninstall', { name: 'tiers-ext' }))!, /以后都允许：卸载插件 tiers-ext（当前安装，保留配置、数据和密钥）/);
  assert.equal(await offer('host.plugin_uninstall', { name: 'tiers-ext', purgeData: true }), undefined);
  assert.match((await offer('host.plugin_switch', { name: 'tiers-ext', action: 'disable' }))!, /以后都允许：停用插件 tiers-ext/);
  assert.equal(await offer('host.plugin_switch', { name: 'tiers-ext', action: 'enable' }), undefined);
  const op = (name: string) => t.host.runtime.get('entry').ops().ops.find((one) => one.name === name)!;
  const purge = op('host.plugin_uninstall').grant!({ name: 'tiers-ext', purgeData: true })!;
  assert.equal(purge.once, true);
  assert.match(purge.key, /^tiers-ext\|local-directory:\d+:\d+\|purge$/);
  assert.equal(op('host.plugin_switch').grant!({ name: 'tiers-ext', action: 'enable' })!.once, true);
  // A standing permission written by hand for purging or enabling does not take effect.
  await t.setRules([{ op: 'host.plugin_uninstall', tier: 'free', key: purge.key }]);
  assert.match(t.notice()!.text, /授权对象不完整/);
});

test('uninstalling with the secrets binds the installation but is never allowed for good', async (test) => {
  const t = await tiersHost();
  test.after(() => t.close());
  const op = t.host.runtime.get('entry').ops().ops.find((one) => one.name === 'host.plugin_uninstall')!;
  // A built-in has no installation to bind; an external one is bound either way, and purging is marked once.
  assert.equal(op.grant!({ name: 'signals', purgeData: true }), undefined);
});

test('approve ops default to loosenable free except owner-locked and signers gates, fill still asks owner, and /api/approvals/ops reports metadata & problems', async (test) => {
  const t = await tiersHost();
  test.after(() => t.close());
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const readOps = async () => {
    const res = await fetch(`${t.host.url}/api/approvals/ops`);
    assert.equal(res.status, 200);
    return (await res.json()) as {
      ops: { name: string; defaultTier: string; maxTier: string; canSign: boolean; hasGrant: boolean; grantKey?: string }[];
      problems: (string | null)[];
    };
  };

  const catalog = await readOps();
  const byName = new Map(catalog.ops.map((one) => [one.name, one]));
  assert.equal(byName.get('demo.default_free')?.defaultTier, 'owner');
  assert.equal(byName.get('demo.default_free')?.maxTier, 'free');
  assert.equal(byName.get('schedule.create')?.maxTier, 'free');
  assert.equal(byName.get('schedule.create')?.hasGrant, false);
  assert.equal(byName.get('mcp.save')?.maxTier, 'free');
  assert.equal(byName.get('host.plugin_install')?.maxTier, 'free');
  assert.equal(byName.get('host.plugin_switch')?.hasGrant, true);
  assert.equal(byName.get('host.config_set')?.maxTier, 'owner');
  assert.equal(byName.get('members.save')?.maxTier, 'owner');
  assert.equal(byName.get('members.remove')?.maxTier, 'owner');
  assert.equal(byName.get('demo.gate')?.defaultTier, 'sign');
  assert.equal(byName.get('demo.gate')?.maxTier, 'sign');
  assert.equal(byName.get('demo.gate')?.canSign, true);
  assert.equal(byName.get('demo.human'), undefined, 'owner-only ops are omitted from /api/approvals/ops');

  // Default approve op can be loosened to free, while locked baselines and signers gates refuse free.
  await t.setRules([
    { op: 'demo.default_free', tier: 'free' },
    { op: 'host.config_set', tier: 'free' },
    { op: 'members.save', tier: 'free' },
    { op: 'members.remove', tier: 'free' },
    { op: 'demo.gate', tier: 'free' },
  ]);
  const after = await readOps();
  assert.deepEqual(after.problems, [null, '这个操作不能放宽', '这个操作不能放宽', '这个操作不能放宽', '这个操作不能放宽']);
  assert.equal((await t.invoke('demo.default_free', {})).text, 'ok');
  assert.deepEqual(state.runs, ['default:plain']);

  // A call carrying `fill` still requires owner approval and never offers "allow from now on".
  const fillAsked = await t.tool('host_invoke', {
    name: 'demo.default_free', args: {}, fill: [{ path: '/secret', required: true }], why: 'need secret',
  });
  const fillCard = t.asked(fillAsked.text)!;
  assert.ok(fillCard);
  assert.equal(t.card(fillCard.id).remember, undefined);

  // Locked baselines and signers gates still ask for approval despite the invalid free rules.
  assert.match((await t.invoke('members.remove', { id: `@${bob.handle}` })).text, /已提请审批/);
  assert.match((await t.invoke('demo.gate', { reviewer: `@${bob.handle}` })).text, /已提请审批/);
});
