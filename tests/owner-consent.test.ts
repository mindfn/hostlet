import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Plugin } from '../src/runtime/runtime.ts';
import { object } from '../src/core/ops.ts';
import type { Card } from '../src/core/types.ts';
import { testHost, until } from './helpers.ts';

type T = Awaited<ReturnType<typeof testHost>>;

const state = { runs: [] as string[], version: 1 };

const demo: Plugin = {
  name: 'consent-demo',
  needs: ['entry'],
  start(ctx) {
    const entry = ctx.get('entry');
    const what = object({ what: { type: 'string' } }, ['what']);
    ctx.effect(entry.group('demo', 'owner consent'));
    ctx.effect(entry.op({
      name: 'demo.flip', about: 'flip', input: what, http: ['POST', '/api/demo/flip'], agent: 'approve',
      bind: ({ what }) => `${what}|v${state.version}`,
      run: ({ what }) => { state.runs.push(`flip ${what}`); return 'flipped'; },
    }));
    ctx.effect(entry.op({
      name: 'demo.secret', about: 'needs a secret', input: object({ key: { type: 'string', secret: true } }),
      http: ['POST', '/api/demo/secret'], agent: 'approve', run: () => { state.runs.push('secret'); return 'ok'; },
    }));
    ctx.effect(entry.op({
      name: 'demo.rules', about: 'changes who approves', http: ['POST', '/api/demo/rules'], agent: 'approve',
      consent: () => '审批规则只能由机主在卡上确认',
      run: () => { state.runs.push('rules'); return 'ok'; },
    }));
  },
};

const channels: Record<string, import('../src/core/members.ts').PluginMember> = {};
const connector: Plugin = {
  name: 'owner-im',
  needs: ['members', 'a2a'],
  start(ctx) {
    const members = ctx.get('members');
    channels.mine = members.register(ctx, { namespace: 'mine', name: '我的私聊', handle: 'mine-im', ownerChannel: true });
    channels.group = members.register(ctx, { namespace: 'group', name: '群聊', handle: 'group-im' });
  },
};

async function consentHost() {
  state.runs = [];
  state.version = 1;
  const t = await testHost(undefined, [demo, connector]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const toolFor = async (memberId: string) => {
    const servers = (await t.host.runtime.serial('session.mcp', { topicId: topic.id, member: t.members.get(memberId)! })).flat();
    const { url, headers } = servers.find((s) => s.name === 'hostlet')!;
    return async (name: string, args: unknown = {}) => {
      const res = await fetch(url!, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
      const { result } = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
      return { text: result.content[0]!.text, isError: result.isError === true };
    };
  };
  const tool = await toolFor(ann.id);
  const bobTool = await toolFor(bob.id);
  const cards = t.host.runtime.get('cards');
  const card = (id: string) => cards.get(id)!.parts[0] as Card;
  const invoke = (name: string, args: object = {}, who = tool) => who('host_invoke', { name, args, why: 'test' });
  const asked = (text: string) => cards.pending({ topicId: topic.id }).find((one) => text.includes(one.id))!;
  /** The owner says something in the console, replying to a message, without waking anyone. */
  const say = async (content: string, place: { replyTo?: string; thread?: string; cardRev?: number } = {}) => {
    const res = await fetch(`${t.host.url}/api/topics/${topic.id}/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: t.host.url },
      body: JSON.stringify({ content, targets: [], ...place }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return (JSON.parse(text) as { message: { id: string } }).message.id;
  };
  const consent = (id: string, who = tool) => invoke('host.approval_consent', { consent: id }, who);
  return { ...t, ann, bob, topic, tool, bobTool, card, invoke, asked, say, consent };
}

test('the owner replying yes to an approval card settles it on their words, and the step runs', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const id = t.asked((await t.invoke('demo.flip', { what: 'a' })).text).id;
  const words = await t.say('可以', { replyTo: id, cardRev: t.card(id).rev });
  const said = await t.consent(words);
  assert.equal(said.isError, false, said.text);
  await until(() => !!t.card(id).outcome, 'the step to run');
  const answer = t.card(id).answer!;
  assert.deepEqual({ by: answer.by, via: answer.via, evidence: answer.evidence, relayedBy: answer.relayedBy, approved: answer.approved },
    { by: 'owner', via: 'consent', evidence: words, relayedBy: t.ann.id, approved: true });
  assert.equal(t.card(id).outcome?.ok, true);
  assert.deepEqual(state.runs, ['flip a']);
  assert.match((await t.consent(words)).text, /已按这句原话结算过/);
  assert.ok(t.host.runtime.get('notices').list().some((one) => one.key === `approval.consent:${id}`));
  assert.deepEqual(state.runs, ['flip a']);
});

test('only the owner\'s own reply to that card, at the version they saw, by its requester, counts', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const id = t.asked((await t.invoke('demo.flip', { what: 'a' })).text).id;
  const other = t.asked((await t.invoke('demo.flip', { what: 'b' })).text).id;
  // Words about something else (another card) do not settle this one.
  const elsewhere = await t.say('好', { replyTo: other, cardRev: t.card(other).rev });
  assert.match((await t.consent(elsewhere)).text, new RegExp(other));
  assert.equal(t.card(id).state, 'pending');
  await until(() => !!t.card(other).outcome, 'the other card to run');
  state.runs = [];
  // A member's own message is not the owner's words.
  assert.match((await t.consent(id)).text, /不是宿主核实过的机主原话/);
  // No version seen: the reply does not count for the card.
  const blind = await t.say('好', { replyTo: id });
  assert.match((await t.consent(blind)).text, /当前版本/);
  // Another member cannot relay the owner's yes to Ann's card.
  const words = await t.say('好', { replyTo: id, cardRev: t.card(id).rev });
  assert.match((await t.consent(words, t.bobTool)).text, /提请成员/);
  // The object changed since the card was sent.
  state.version = 2;
  assert.match((await t.consent(words)).text, /对象已经变了/);
  assert.equal(t.card(id).state, 'pending');
  assert.deepEqual(state.runs, []);
});

test('words past the consent window are refused', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  t.config.set('settings', 'approval.consentWindow', 1);
  const id = t.asked((await t.invoke('demo.flip', { what: 'a' })).text).id;
  const words = await t.say('好', { replyTo: id, cardRev: t.card(id).rev });
  const realNow = Date.now;
  Date.now = () => realNow() + 2 * 60_000;
  try {
    assert.match((await t.consent(words)).text, /超过 1 分钟时效/);
  } finally {
    Date.now = realNow;
  }
  assert.equal(t.card(id).state, 'pending');
});

test('cards that need a fill, or that change who approves, cannot be settled on words', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const secret = t.asked((await t.tool('host_invoke', { name: 'demo.secret', args: {}, fill: [{ path: '/key', required: true }], why: 'test' })).text).id;
  const w1 = await t.say('好', { replyTo: secret, cardRev: t.card(secret).rev });
  assert.match((await t.consent(w1)).text, /补填/);
  const rules = t.asked((await t.invoke('demo.rules')).text).id;
  const w2 = await t.say('好', { replyTo: rules, cardRev: t.card(rules).rev });
  assert.match((await t.consent(w2)).text, /审批规则只能由机主在卡上确认/);
  // host.config_set on owner-only approval settings declares the same.
  const config = t.host.runtime.get('entry').ops().ops.find((one) => one.name === 'host.config_set')!;
  assert.match(config.consent!({ scope: 'settings', updates: { 'approval.rules': [] } } as never)!, /approval\.rules/);
  assert.equal(config.consent!({ scope: 'settings', updates: { 'a2a.recent': 5 } } as never), undefined);
  assert.deepEqual(state.runs, []);
});

test('a proposal lists several steps on one card; the owner answers it once, and only the requester\'s delegated turn may skip the card', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const proposed = await t.tool('host_invoke', { name: 'host.approval_propose', args: { items: [{ name: 'demo.flip', args: { what: 'a' } }, { name: 'demo.flip', args: { what: 'b' } }], why: '一起改' }, why: 'list' });
  assert.equal(proposed.isError, false, proposed.text);
  const id = t.asked(proposed.text).id;
  assert.equal(t.card(id).items!.length, 2);
  // Words said before, not handed to this turn, cannot carry a new proposal.
  const before = await t.say('把 a 也翻一下');
  const skipped = await t.tool('host_invoke', { name: 'host.approval_propose', args: { items: [{ name: 'demo.flip', args: { what: 'c' } }], why: 'x', consent: before }, why: 'list' });
  assert.match(skipped.text, /不是交给你这一轮的/);
  const words = await t.say('都可以', { replyTo: id, cardRev: t.card(id).rev });
  assert.equal((await t.consent(words)).isError, false);
  await until(() => !!t.card(id).outcome, 'both steps to run');
  assert.deepEqual(state.runs, ['flip a', 'flip b']);
});

test('members.save binds the member as it was when the change was approved', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const op = t.host.runtime.get('entry').ops().ops.find((one) => one.name === 'members.save')!;
  const before = op.bind!({ id: t.bob.id } as never);
  assert.match(before!, /^member:/);
  t.members.save({ id: t.bob.id, options: { model: 'other' } });
  assert.notEqual(op.bind!({ id: t.bob.id } as never), before);
  assert.equal(op.bind!({ name: 'New', adapter: 'echo' } as never), undefined);
});

test('a channel declared as the owner\'s own may mark the owner\'s words; others cannot, and members never', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const id = t.asked((await t.invoke('demo.flip', { what: 'a' })).text).id;
  assert.throws(() => channels.group!.send({ topicId: t.topic.id, content: '好', replyTo: id, targets: [], owner: true }), /机主本人渠道/);
  const plain = channels.mine!.send({ topicId: t.topic.id, content: '好', replyTo: id, targets: [] }).message.id;
  assert.match((await t.consent(plain)).text, /不是宿主核实过的机主原话/);
  const words = channels.mine!.send({ topicId: t.topic.id, content: '可以，调吧', replyTo: id, targets: [], owner: true }).message.id;
  const said = await t.consent(words);
  assert.equal(said.isError, false, said.text);
  await until(() => !!t.card(id).outcome, 'the step to run');
  assert.equal(t.card(id).answer?.evidence, words);
  assert.deepEqual(state.runs, ['flip a']);
  // The console path is a person-only operation: members cannot call it at all.
  assert.equal(t.host.runtime.get('entry').ops().ops.find((one) => one.name === 'channel.send')?.agent, undefined);
});
