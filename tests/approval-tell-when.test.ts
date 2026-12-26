import assert from 'node:assert/strict';
import { test } from 'node:test';
import { object } from '../src/core/ops.ts';
import type { ApprovalResult, Op } from 'hostlet/sdk';
import type { Card } from '../src/sdk/contracts.ts';
import type { Ctx, Plugin } from '../src/runtime/runtime.ts';
import { runSessionMcp, testDirectory, testHost, until } from './helpers.ts';

const oneOff = ['failed', 'rejected'] as const;

/** `demo.send` declares what the test gives it, `demo.quiet` never tells, `demo.save` says nothing about it. */
async function tellHost(tellWhen: Op['tellWhen'] = oneOff, hold?: Promise<void>) {
  let demoCtx!: Ctx;
  const ran: string[] = [];
  const op = (name: string, extra: Partial<Op> = {}): Op => ({
    name, about: name, input: object({ fail: { type: 'boolean' } }), http: ['POST', `/api/${name}`], agent: 'approve', ...extra,
    async run({ fail }: { fail?: boolean }) {
      await hold;
      if (fail) throw new Error('对方不在线');
      ran.push(name);
    },
  });
  let withdraw: () => unknown = () => {};
  const declare = (when: Op['tellWhen']) => { withdraw(); withdraw = demoCtx.get('entry').op(op('demo.send', { tellWhen: when })); };
  const demo: Plugin = {
    name: 'demo-tell',
    start(ctx) {
      demoCtx = ctx;
      ctx.effect(ctx.get('entry').group('demo', 'demo'));
      declare(tellWhen);
      ctx.effect(ctx.get('entry').op(op('demo.quiet', { tellWhen: [] })));
      ctx.effect(ctx.get('entry').op(op('demo.save')));
    },
  };
  const t = await testHost(testDirectory('hostlet-tell-'), [demo]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const cards = t.host.runtime.get('cards');
  const { url, headers } = (await runSessionMcp(t.host.runtime, { topicId: topic.id, member: ann })).find((one) => one.name === 'hostlet')!;
  const call = async (name: string, args: object) => {
    const res = await fetch(url!, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    return ((await res.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text;
  };
  const card = (id: string) => cards.get(id)!.parts[0] as Card;
  /** Ask, answer, and say whether the card went back to Ann once it was over. */
  const ask = async (input: object) => {
    const receipt = await call('host_invoke', { why: '试一下', ...input });
    return { receipt, id: cards.pending({ topicId: topic.id }).at(-1)!.id };
  };
  const told = async (id: string, said: { approved: boolean; text?: string; picked?: string[] }) => {
    cards.answer(id, 'owner', { rev: card(id).rev, ...said });
    if (said.approved) await until(() => !!card(id).outcome, 'the approved steps to run');
    await new Promise((resolve) => setImmediate(resolve));
    return cards.get(id)!.to.includes(ann.id);
  };
  const run = async (input: object, said: { approved: boolean; text?: string; picked?: string[] }) => told((await ask(input)).id, said);
  return { ...t, ann, topic, cards, card, call, ask, told, run, ran, declare, op, entry: t.host.runtime.get('entry') };
}

test('an operation names the approval results that wake the requester; what the owner wrote always does', async (ctx) => {
  const t = await tellHost();
  ctx.after(() => t.close());

  const { id } = await t.ask({ name: 'demo.send' });
  assert.equal(await t.told(id, { approved: true }), false, 'sent: nothing is left for the requester');
  assert.deepEqual([t.card(id).outcome, t.card(id).items![0]!.result, t.ran], [{ ok: true, text: '已执行' }, { ok: true }, ['demo.send']], 'the result is on the card');
  assert.deepEqual([t.a2a.turns(t.topic.id), t.a2a.unread(t.topic.id)], [[], []], 'and no turn was spent on it');

  assert.equal(await t.run({ name: 'demo.send', args: { fail: true } }, { approved: true }), true, 'failed');
  assert.equal(await t.run({ name: 'demo.send' }, { approved: false }), true, 'rejected');
  assert.equal(await t.run({ name: 'demo.send' }, { approved: true, text: '发完再问一下时间' }), true, 'the owner wrote something');

  assert.equal(await t.run({ name: 'demo.save' }, { approved: true }), true, 'undeclared: told as before');
  assert.equal(await t.run({ name: 'demo.quiet' }, { approved: true }), false);
  assert.equal(await t.run({ name: 'demo.quiet', args: { fail: true } }, { approved: true }), false);
  assert.equal(await t.run({ name: 'demo.quiet' }, { approved: false }), false, 'an empty list is not the same as none');
  assert.equal(await t.run({ name: 'demo.quiet' }, { approved: false, text: '先别发' }), true);
});

test('the steps of the option picked decide, one that wants the result is enough, and an option without steps is told', async (ctx) => {
  const t = await tellHost();
  ctx.after(() => t.close());
  const send = { name: 'demo.send' }, save = { name: 'demo.save' };
  const offer = { title: '怎么处理', options: [{ label: '发出', steps: [send, send] }, { label: '发出并保存', steps: [send, save] }, { label: '先不动', steps: [] }] };
  const { receipt } = await t.ask(offer);
  assert.match(receipt, /「发出」批准并执行成功时不会叫醒你/);
  assert.equal(await t.run(offer, { approved: true, picked: ['1'] }), false);
  assert.equal(await t.run(offer, { approved: true, picked: ['2'] }), true);
  assert.equal(await t.run(offer, { approved: true, picked: ['3'] }), true, 'nothing was sent, so silence would mislead');
  assert.equal(await t.run({ ...offer, options: [{ label: '发出', steps: [send, { ...send, args: { fail: true } }] }] }, { approved: true, picked: ['1'] }), true);

  const quiet = { title: '怎么处理', options: [{ label: '甲', steps: [{ name: 'demo.quiet' }] }, { label: '乙', steps: [send] }] };
  assert.equal(await t.run(quiet, { approved: false }), true, 'a rejection concerns every step on the card');
});

test('the requester is told beforehand, and a declaration that changes meanwhile does not break that', async (ctx) => {
  const t = await tellHost();
  ctx.after(() => t.close());
  const { receipt, id } = await t.ask({ name: 'demo.send' });
  assert.match(receipt, new RegExp(`消息 ${id}.*批准并执行成功时不会叫醒你.*其他情况会把审批卡结果交回给你.*plan_set`));
  assert.match((await t.ask({ name: 'demo.save' })).receipt, /无论批准还是不批准，都会把审批卡结果交回给你。可以接着做别的/);
  assert.match(await t.call('host_api_info', { name: 'demo.send' }), /经审批执行时，批准并执行成功时不会叫醒你/);
  assert.doesNotMatch(await t.call('host_api_info', { name: 'demo.save' }), /不会叫醒你/);

  const waiting = (await t.ask({ name: 'demo.send' })).id;
  t.declare(undefined);
  assert.equal(await t.told(waiting, { approved: true }), false, 'sent before the change: as its receipt said');
  const later = (await t.ask({ name: 'demo.send' })).id;
  t.declare(oneOff);
  assert.equal(await t.told(later, { approved: true }), true);

  for (const wrong of [['success'], 'failed', '', null]) {
    assert.throws(() => t.entry.op(t.op('demo.wrong', { tellWhen: wrong as unknown as ApprovalResult[] })), /tellWhen is a list of succeeded, failed, rejected: demo\.wrong/);
  }
});

test('reloading the approval plugin while an approved step runs leaves telling the requester to its real outcome', async (ctx) => {
  const hold = Promise.withResolvers<void>();
  const t = await tellHost(oneOff, hold.promise);
  ctx.after(() => t.close());
  const { id } = await t.ask({ name: 'demo.save' });
  t.cards.answer(id, 'owner', { rev: t.card(id).rev, approved: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await t.host.runtime.reload('host-api');
  assert.deepEqual([t.card(id).outcome, t.cards.get(id)!.to.includes(t.ann.id)], [undefined, false], 'still running: nothing to say yet');
  assert.ok(!t.host.runtime.get('notices').list().some((one) => one.key === `host-api:unconfirmed:${id}`), 'nor to the owner');
  hold.resolve();
  await until(() => t.cards.get(id)!.to.includes(t.ann.id), 'the requester to be told');
  assert.deepEqual(t.card(id).outcome, { ok: true, text: '已执行' });
});
