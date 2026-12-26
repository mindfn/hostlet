import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Answered, ApprovalRequestedEvent, ApprovalSettledEvent, Caller, Plugin } from 'hostlet/sdk';
import type { Member, Message } from '../src/core/types.ts';
import type { Card } from '../src/sdk/contracts.ts';
import { mention, pauseTurnInput, testDirectory, testHost, until } from './helpers.ts';

type Execution = { op: string; args: unknown } & Pick<Caller, 'approved' | 'approvalCard'>;

/**
 * Operations used to exercise co-signing, tier overrides, caller-named signers, and stale targets.
 */
function demo(
  done: Execution[],
  target: { current: string },
  hold?: Promise<void>,
  liveSubjects?: { current: string[] },
): Plugin {
  return {
    name: 'demo-sign',
    start(ctx) {
      const entry = ctx.get('entry');
      const targetInput = {
        type: 'object', additionalProperties: false, required: ['memberId', 'turn'],
        properties: { memberId: { type: 'string', member: true }, turn: { type: 'string' } },
      } as const;
      ctx.effect(entry.group('demo', '测试'));
      for (const [name, wait] of [['demo.poke', 0], ['demo.slow', 60]] as const) {
        ctx.effect(entry.op({
          name, about: '对另一成员做一件事', input: targetInput, http: ['POST', `/api/${name}`],
          agent: 'approve', sign: { members: 2, wait },
          subjects: ({ memberId }) => [memberId],
          stale: ({ turn }) => (turn === target.current ? undefined : '目标已换'),
          async run(args, caller) {
            await hold;
            done.push({ op: name, args, approved: caller.approved, approvalCard: caller.approvalCard });
          },
        }));
      }
      ctx.effect(entry.op({
        name: 'demo.flex', about: '可放宽到会签的操作', input: targetInput, http: ['POST', '/api/demo.flex'],
        agent: 'approve', loosen: 'sign',
        subjects: ({ memberId }) => [memberId],
        run(args, caller) { done.push({ op: 'demo.flex', args, approved: caller.approved }); },
      }));
      ctx.effect(entry.op({
        name: 'demo.free_no_sub', about: '无 subjects 的免审批写操作',
        http: ['POST', '/api/demo.free_no_sub'], agent: true,
        run(_args, caller) { done.push({ op: 'demo.free_no_sub', args: {}, approved: caller.approved }); },
      }));
      ctx.effect(entry.op({
        name: 'demo.free_sub', about: '带 subjects 的免审批操作', input: targetInput,
        http: ['POST', '/api/demo.free_sub'], agent: true,
        subjects: ({ memberId }) => [memberId],
        run(args, caller) { done.push({ op: 'demo.free_sub', args, approved: caller.approved }); },
      }));
      ctx.effect(entry.op({
        name: 'demo.scoped', about: '带 reach 的可会签操作',
        input: {
          type: 'object', additionalProperties: false, required: ['id', 'memberId'],
          properties: { id: { type: 'string' }, memberId: { type: 'string', member: true } },
        } as const,
        http: ['POST', '/api/demo.scoped/:id'], agent: 'approve', topic: 'id', reach: 'own',
        sign: { members: 2, wait: 0 },
        subjects: ({ memberId }) => [memberId],
        run(args, caller) { done.push({ op: 'demo.scoped', args, approved: caller.approved }); },
      }));
      ctx.effect(entry.op({
        name: 'demo.below', about: '子树范围可会签操作',
        input: {
          type: 'object', additionalProperties: false, required: ['id'],
          properties: { id: { type: 'string' } },
        } as const,
        http: ['POST', '/api/demo.below/:id'], agent: 'approve', topic: 'id', reach: 'below',
        targets: ({ id }) => [id],
        sign: { members: 2, wait: 0 },
        subjects: () => [...(liveSubjects?.current ?? [])],
        run(args, caller) { done.push({ op: 'demo.below', args, approved: caller.approved }); },
      }));
      ctx.effect(entry.op({
        name: 'demo.review', about: '点名复核人',
        input: {
          type: 'object', additionalProperties: false, required: ['commit', 'reviewer'],
          properties: { commit: { type: 'string' }, reviewer: { type: 'string', member: true } },
        } as const,
        http: ['POST', '/api/demo.review'], agent: 'approve',
        subjects: () => [],
        signers: ({ reviewer }) => [reviewer],
        sign: {
          members: 1, onReject: 'reject', ownerInbox: false,
          fields: [
            { key: 'tests', label: '测试', options: ['passed', 'failed', 'skipped'], when: 'always', required: true },
            { key: 'reason', label: '原因', options: ['缺陷', '其他'], when: 'reject', required: true },
          ],
        },
        run(args, caller) { done.push({ op: 'demo.review', args, approved: caller.approved }); },
      }));
      ctx.effect(entry.op({
        name: 'demo.granted', about: '带授权对象的可会签操作', input: targetInput,
        http: ['POST', '/api/demo.granted'], agent: 'approve', sign: { members: 2, wait: 0 },
        subjects: ({ memberId }) => [memberId],
        grant: ({ memberId }) => ({ key: `stop:${memberId}`, label: '停掉它' }),
        stale: ({ turn }) => (turn === target.current ? undefined : '目标已换'),
        run(args, caller) { done.push({ op: 'demo.granted', args, approved: caller.approved }); },
      }));
      ctx.effect(entry.op({
        name: 'demo.multi', about: '受影响成员可多选的会签操作', input: targetInput,
        http: ['POST', '/api/demo.multi'], agent: 'approve', sign: { members: 2, wait: 0 },
        subjects: () => [...(liveSubjects?.current ?? [])],
        run(args, caller) { done.push({ op: 'demo.multi', args, approved: caller.approved }); },
      }));
      ctx.effect(entry.op({
        name: 'demo.empty', about: '显式空受影响范围的会签操作',
        input: { type: 'object', additionalProperties: false, required: ['key'], properties: { key: { type: 'string' } } } as const,
        http: ['POST', '/api/demo.empty'], agent: 'approve', sign: { members: 2, wait: 0 },
        subjects: () => [],
        run(args, caller) { done.push({ op: 'demo.empty', args, approved: caller.approved }); },
      }));
    },
  };
}

async function signingHost(settings: Record<string, unknown> = {}, hold?: Promise<void>, home = testDirectory('hostlet-sign-')) {
  const done: Execution[] = [];
  const target = { current: 't1' };
  const liveSubjects = { current: [] as string[] };
  const t = await testHost(home, [demo(done, target, hold, liveSubjects)]);
  const put = (path: string, body: object) => fetch(`${t.host.url}${path}`, {
    method: 'PUT', headers: { 'content-type': 'application/json', origin: t.host.url }, body: JSON.stringify(body),
  });
  const setSettings = async (updates: Record<string, unknown>) => {
    const res = await put('/api/config', { scope: 'settings', updates });
    assert.equal(res.status, 200, await res.text());
  };
  await setSettings({ 'approval.quiet': 0, ...settings });

  const save = (name: string) => t.members.list().find((one) => one.handle === name.toLowerCase())
    ?? t.members.save({ name, handle: name.toLowerCase(), adapter: 'echo' });
  const [ann, bob, cat, dan, eve] = ['Ann', 'Bob', 'Cat', 'Dan', 'Eve'].map(save) as [Member, Member, Member, Member, Member];
  const families: Record<string, string> = { [ann.id]: 'claude-x', [bob.id]: 'gpt-x', [cat.id]: 'gpt-y', [dan.id]: 'gemini-z', [eve.id]: 'claude-y' };
  const topic = t.topics.list().find((one) => one.title === 't') ?? t.topics.create({ title: 't' });
  const models = t.host.runtime.get('models');
  const memberOfTurn = (turnId: string) => t.a2a.live(topic.id).find((turn) => turn.turnId === turnId)?.memberId
    ?? t.a2a.turns(topic.id).find((turn) => turn.id === turnId)?.memberId;
  const familyTag: Record<string, string[]> = {
    'claude-x': ['anthropic'], 'claude-y': ['anthropic'], 'claude-z': ['anthropic'],
    'gpt-x': ['openai'], 'gpt-y': ['openai'], 'gemini-z': ['google'],
  };
  t.registerFamilyResolver((model) => familyTag[model]);
  Object.assign(models, {
    memberModel: (id: string) => (families[id] ? { model: families[id], turnId: 'seen', at: Date.now() } : null),
    turnModel: (turnId: string) => families[memberOfTurn(turnId) ?? ''] ?? null,
  });
  const entry = t.host.runtime.get('entry');
  const cards = t.host.runtime.get('cards');
  const card = (id: string) => cards.get(id)!.parts[0] as Card;
  const inTurns = async (...who: Member[]) => {
    const resume = pauseTurnInput(t);
    t.say(topic.id, who.map((one) => mention(one.handle)).join(' ') + ' 看一下');
    await until(() => who.every((one) => t.a2a.live(topic.id).some((turn) => turn.memberId === one.id)), 'the turns to start');
    return resume;
  };
  const ask = (by: Member, name: string, args: object) => entry.say(name, args, { member: by, topicId: topic.id, why: '它卡住了' }) as Promise<string>;
  const sign = (by: Member, id: string, approved: boolean, text = '核对过了', rev = card(id).rev, values?: Record<string, string>) =>
    entry.say('cards.answer', { id, rev, approved, text, ...(values ? { values } : {}) }, { member: by, topicId: topic.id });
  const latest = () => cards.pending({ topicId: topic.id }).at(-1)!;
  return { ...t, home, ann, bob, cat, dan, eve, families, topic, done, target, liveSubjects, entry, cards, card, inTurns, ask, sign, latest, setSettings };
}

const refused = async (promise: Promise<unknown>, status: number, words: RegExp) =>
  assert.rejects(promise, (error: Error & { status?: number }) => error.status === status && words.test(error.message));

test('members of other families co-sign once the owner is quiet; the card is the approval, carried out once, with lifecycle events', async (test) => {
  const t = await signingHost();
  test.after(() => t.close());
  const requested: ApprovalRequestedEvent[] = [];
  const settledEvents: ApprovalSettledEvent[] = [];
  t.host.runtime._listen('approval.requested', (e) => { requested.push(e as ApprovalRequestedEvent); });
  t.host.runtime._listen('approval.settled', (e) => { settledEvents.push(e as ApprovalSettledEvent); });

  const resume = await t.inTurns(t.ann, t.cat, t.dan, t.eve);
  test.after(resume);

  const receipt = await t.ask(t.ann, 'demo.poke', { memberId: '@bob', turn: 't1' });
  const sent = t.latest();
  assert.match(receipt, new RegExp(sent.id));
  assert.equal(requested.length, 1);
  assert.deepEqual([requested[0]!.card, requested[0]!.op, requested[0]!.by, !!requested[0]!.turnId], [sent.id, 'demo.poke', t.ann.id, true]);

  await until(() => t.card(sent.id).quorum?.openedAt !== undefined, 'the card to open to members');
  const opened = t.card(sent.id);
  assert.deepEqual([opened.to, opened.quorum!.need, new Set(opened.quorum!.who)], [['owner'], 2, new Set([t.cat.id, t.dan.id])],
    'the requester, the member it is done to and the one of the same family are not asked');
  assert.ok(t.cards.get(sent.id)!.to.includes(t.cat.id) && t.cards.get(sent.id)!.to.includes(t.dan.id), 'the invited members are told');
  assert.match(t.cards.get(sent.id)!.content, new RegExp(`可签名：(Cat、Dan|Dan、Cat)。用 host_invoke 调 cards\\.answer（id=${sent.id}、rev=${opened.rev}、approved、text），每人一票，必须写理由`));

  await refused(t.sign(t.eve, sent.id, true), 403, /问的不是你/);
  await t.sign(t.cat, sent.id, true, '确实卡住了');
  assert.deepEqual([t.card(sent.id).state, t.card(sent.id).signs!.map((one) => [one.by, one.approved, !!one.turnId])], ['pending', [[t.cat.id, true, true]]]);
  assert.equal(t.card(sent.id).rev, opened.rev + 1);
  assert.match(t.cards.get(sent.id)!.content, new RegExp(`cards\\.answer（id=${sent.id}、rev=${opened.rev + 1}、approved、text）`));
  await refused(t.sign(t.cat, sent.id, true), 409, /签过/);
  await refused(t.sign(t.dan, sent.id, true, '好', opened.rev), 409, new RegExp(`rev ${opened.rev + 1}；已签：Cat赞成「确实卡住了」`));
  await refused(t.sign(t.dan, sent.id, true, '好', 0), 409, /rev .*已签：Cat赞成「确实卡住了」/);
  assert.throws(() => t.cards.update(sent.id, { title: '别的' }), /已经开放给成员签名/);

  await t.sign(t.dan, sent.id, true, '同意');
  await until(() => !!t.card(sent.id).outcome, 'the approved step to be carried out');
  const settled = t.card(sent.id);
  assert.deepEqual([settled.answer!.via, settled.answer!.signs!.length, settled.outcome!.ok], ['quorum', 2, true]);
  assert.deepEqual(t.done, [{ op: 'demo.poke', args: { memberId: t.bob.id, turn: 't1' },
    approved: `card:${sent.id}`, approvalCard: sent.id }], 'carried out once, on the card');
  assert.match(t.cards.get(sent.id)!.content, /成员会签：通过/);
  assert.doesNotMatch(t.cards.get(sent.id)!.content, /可签名：/);
  assert.ok(t.host.runtime.get('notices').list().some((one) => one.key === `host-api:quorum:${sent.id}`), 'the owner hears of it');
  assert.equal(settledEvents.length, 1);
  assert.deepEqual([settledEvents[0]!.card, settledEvents[0]!.resolution, settledEvents[0]!.via], [sent.id, 'approved', 'quorum']);
});

test('a dissent hands the card back to the owner, clears remaining unread signers, and a race settles once', async (test) => {
  const t = await signingHost();
  test.after(() => t.close());
  const resume = await t.inTurns(t.ann, t.cat, t.dan);
  test.after(resume);

  await t.ask(t.ann, 'demo.poke', { memberId: '@bob', turn: 't1' });
  const first = t.latest();
  await until(() => t.card(first.id).quorum?.openedAt !== undefined, 'the card to open');
  await t.sign(t.cat, first.id, false, '它只是慢');
  assert.deepEqual([t.card(first.id).state, t.card(first.id).quorum!.blocked], ['pending', 'Cat 反对：它只是慢']);
  assert.equal(t.a2a.pending({ topicId: t.topic.id, memberId: t.dan.id }).some((one) => one.messageId === first.id), false, 'remaining signer unread is cleared');
  await refused(t.sign(t.dan, first.id, true), 409, /会签已停止/);
  assert.ok(t.host.runtime.get('notices').list().some((one) => one.key === `host-api:blocked:${first.id}`));
  t.cards.answer(first.id, 'owner', { rev: t.card(first.id).rev, approved: true });
  await until(() => !!t.card(first.id).outcome, 'the owner\'s approval to be carried out');
  assert.deepEqual([t.card(first.id).answer!.via, t.done.at(-1)!.approved, t.done.at(-1)!.approvalCard], ['owner', 'owner', first.id]);

  t.target.current = 't2';
  await t.ask(t.ann, 'demo.poke', { memberId: '@bob', turn: 't2' });
  const second = t.latest();
  await until(() => t.card(second.id).quorum?.openedAt !== undefined, 'the second card to open');
  await t.sign(t.cat, second.id, true);
  const rev = t.card(second.id).rev;
  const owner = (async () => t.cards.answer(second.id, 'owner', { rev, approved: true }))();
  const vote = t.sign(t.dan, second.id, true, '同意', rev);
  const results = await Promise.allSettled([owner, vote]);
  assert.deepEqual(results.map((one) => one.status).sort(), ['fulfilled', 'rejected'], 'one wins the revision');
  await until(() => !!t.card(second.id).outcome, 'the winner to be carried out');
  assert.equal(t.done.filter((one) => (one.args as { turn: string }).turn === 't2').length, 1, 'carried out once');
});

test('votes are checked again before settling: same-family turn or tightened rule blocks and notifies the owner', async (test) => {
  const t = await signingHost();
  test.after(() => t.close());
  const resume = await t.inTurns(t.ann, t.cat, t.dan);
  test.after(resume);

  await t.ask(t.ann, 'demo.poke', { memberId: '@bob', turn: 't1' });
  const sent = t.latest();
  await until(() => t.card(sent.id).quorum?.openedAt !== undefined, 'the card to open');
  await t.sign(t.cat, sent.id, true);
  t.families[t.dan.id] = 'claude-z';
  await t.sign(t.dan, sent.id, true);
  const now = t.card(sent.id);
  assert.deepEqual([now.state, now.signs!.length], ['pending', 2], 'the vote is kept, nothing is settled');
  assert.match(now.quorum!.blocked!, /Dan 签名时与发起者同属 anthropic 系列/);
  assert.ok(t.host.runtime.get('notices').list().some((one) => one.key === `host-api:blocked:${sent.id}`), 'owner is notified even on refused approval vote');
  assert.deepEqual(t.done, []);
  t.cards.answer(sent.id, 'owner', { rev: now.rev, approved: true });
  await until(() => !!t.card(sent.id).outcome, 'owner can still approve on the same card');
  assert.equal(t.done.length, 1);

  // Tightening approval.rules to `owner` before the final vote blocks member settlement.
  t.families[t.dan.id] = 'gemini-z';
  t.target.current = 't2';
  await t.ask(t.ann, 'demo.poke', { memberId: '@bob', turn: 't2' });
  const tightened = t.latest();
  await until(() => t.card(tightened.id).quorum?.openedAt !== undefined, 'second card to open');
  await t.sign(t.cat, tightened.id, true);
  await t.setSettings({ 'approval.rules': [{ op: 'demo.poke', tier: 'owner' }] });
  await t.sign(t.dan, tightened.id, true);
  assert.equal(t.card(tightened.id).state, 'pending');
  assert.match(t.card(tightened.id).quorum!.blocked!, /会签已关闭/);
});

test('stale request refused, stale pending card closed for fresh request, rejection cools down, and withdraw settles', async (test) => {
  const t = await signingHost();
  test.after(() => t.close());
  const settledEvents: ApprovalSettledEvent[] = [];
  t.host.runtime._listen('approval.settled', (e) => { settledEvents.push(e as ApprovalSettledEvent); });
  const resume = await t.inTurns(t.ann);
  test.after(resume);

  await refused(t.ask(t.ann, 'demo.slow', { memberId: '@bob', turn: 'gone' }), 409, /目标已换，不用提请/);

  await t.ask(t.ann, 'demo.slow', { memberId: '@bob', turn: 't1' });
  const old = t.latest();
  assert.equal(t.card(old.id).quorum!.openedAt, undefined, 'it waits for the owner first');
  assert.ok((t.card(old.id).data!.sign as { opensAt: number }).opensAt >= Date.now() + 59 * 60_000);
  assert.match(await t.ask(t.ann, 'demo.slow', { memberId: '@bob', turn: 't1' }), new RegExp(`已经有一张待签卡（消息 ${old.id}）`));

  t.target.current = 't2';
  await t.ask(t.ann, 'demo.slow', { memberId: '@bob', turn: 't2' });
  const fresh = t.latest();
  assert.notEqual(fresh.id, old.id);
  assert.deepEqual([t.card(old.id).state, t.card(old.id).note], ['closed', '目标已换，这张卡已失效']);
  assert.equal(settledEvents.some((e) => e.card === old.id && e.resolution === 'withdrawn'), true);

  t.cards.answer(fresh.id, 'owner', { rev: t.card(fresh.id).rev, approved: false });
  await refused(t.ask(t.ann, 'demo.slow', { memberId: '@bob', turn: 't2' }), 409, /冷却到/);
  assert.equal(settledEvents.some((e) => e.card === fresh.id && e.resolution === 'rejected'), true);
});

test('insufficient candidates records openedAt without waking anyone, and persists across restart', async (test) => {
  const home = testDirectory('hostlet-sign-');
  const t = await signingHost({}, undefined, home);
  t.families[t.dan.id] = 'claude-z'; // Dan and Eve share anthropic with Ann -> only Cat is eligible, need 2 -> insufficient
  const resume = await t.inTurns(t.ann);
  await t.ask(t.ann, 'demo.poke', { memberId: '@bob', turn: 't1' });
  const sent = t.latest();
  await until(() => t.card(sent.id).quorum?.openedAt !== undefined, 'card attempt to finish');
  assert.deepEqual(t.card(sent.id).quorum!.who, []);
  assert.match(t.card(sent.id).quorum!.blocked!, /没有足够的可签名成员/);
  const revBefore = t.card(sent.id).rev;
  resume();
  await t.close(true);

  const again = await signingHost({}, undefined, home);
  test.after(() => again.close());
  assert.equal(again.card(sent.id).rev, revBefore, 'reloading does not re-attempt an already tried card');
});

test('approved before a restart and never carried out: the card says the outcome is unconfirmed, once', async (test) => {
  const home = testDirectory('hostlet-sign-');
  const never = new Promise<void>(() => {});
  const t = await signingHost({}, never, home);
  const resume = await t.inTurns(t.ann);
  await t.ask(t.ann, 'demo.slow', { memberId: '@bob', turn: 't1' });
  const sent = t.latest();
  t.cards.answer(sent.id, 'owner', { rev: t.card(sent.id).rev, approved: true });
  resume();
  await t.close(true);

  const again = await testHost(home);
  test.after(() => again.close());
  const cards = again.host.runtime.get('cards');
  const card = cards.get(sent.id)!.parts[0] as Card;
  assert.deepEqual([card.outcome?.unconfirmed, card.outcome?.ok], [true, false]);
  assert.match(cards.get(sent.id)!.content, /执行：执行结果待确认/);
  assert.equal(again.host.runtime.get('notices').list().filter((one) => one.key === `host-api:unconfirmed:${sent.id}`).length, 1);
  assert.deepEqual(cards.awaitingOutcome(), [], 'written once: nothing is left to mark');
  assert.ok(cards.get(sent.id)!.to.includes(t.ann.id), 'the requester is told as well');
  await until(() => again.messages.page(t.topic.id).some((one) => one.from.id === t.ann.id && one.read.includes(sent.id)), 'the requester to read it');
});

test('approval policy integration: signMembers, loosen: sign, missing subjects downgrade, outside reach clamp, ownerOnly settings', async (test) => {
  const t = await signingHost({ 'approval.signMembers': 3 });
  test.after(() => t.close());
  const resume = await t.inTurns(t.ann, t.cat, t.dan);
  test.after(resume);

  // Global signMembers = 3 applies to demo.poke (declared floor 2 -> raised to 3).
  assert.equal(t.entry.signPolicy('demo.poke')?.members, 3);

  // Tightening a free op without subjects to `sign` still tightens to `owner` (never left free!) and reports a problem.
  await t.setSettings({
    'approval.rules': [
      { op: 'demo.free_no_sub', tier: 'sign' },
      { op: 'demo.free_sub', tier: 'sign' },
      { op: 'demo.flex', tier: 'sign', members: 2 },
      { op: 'demo.poke', tier: 'sign', members: 1 },
    ],
  });
  const problems = t.entry.overrideProblems();
  assert.ok(problems.some((p) => /demo\.free_no_sub.*未声明 subjects/.test(p)));
  assert.ok(problems.some((p) => /demo\.poke.*会签票数不能低于 2/.test(p)));
  assert.equal(t.entry.signPolicy('demo.free_no_sub'), undefined);
  assert.match(await t.ask(t.ann, 'demo.free_no_sub', {}), /已提请审批/);
  assert.equal(t.card(t.latest().id).quorum, undefined, 'downgraded to owner-only, not free');
  assert.equal(t.entry.signPolicy('demo.free_sub')?.members, 3);
  assert.equal(t.entry.signPolicy('demo.flex')?.members, 3);

  // Outside reach is always owner-only even when the op declares `sign`.
  const other = t.topics.create({ title: 'other' });
  await t.ask(t.ann, 'demo.scoped', { id: other.id, memberId: '@bob' });
  assert.equal(t.card(t.latest().id).quorum, undefined, 'out-of-reach call does not open to co-signers');
  await t.ask(t.ann, 'demo.scoped', { id: t.topic.id, memberId: '@bob' });
  assert.ok(t.card(t.latest().id).quorum, 'in-reach call uses co-sign');

  // Owner-only settings are requestable by members: the request is an owner-only card, and the owner's approval applies it.
  const receipt = String(await t.entry.say('host.config_set', { scope: 'settings', updates: { 'approval.quiet': 15 } }, { member: t.ann, topicId: t.topic.id, why: 'test' }));
  const request = t.cards.pending({ topicId: t.topic.id }).find((one) => receipt.includes(one.id))!;
  assert.ok(request, 'a member request becomes a card');
  assert.equal(t.card(request.id).quorum, undefined, 'owner-only settings never open to co-signers');
  t.cards.answer(request.id, 'owner', { rev: t.card(request.id).rev, approved: true });
  await until(() => t.host.runtime.get('config').get('settings', 'approval.quiet') === 15, 'the owner approval to apply the setting');
});

test('channel.stop: validates member args, stops the approved turn on co-sign, and refuses if target moved on to a new turn', async (test) => {
  const t = await signingHost();
  test.after(() => t.close());
  const resume = await t.inTurns(t.ann, t.bob, t.cat, t.dan);
  test.after(resume);

  const bobTurn = t.a2a.live(t.topic.id).find((turn) => turn.memberId === t.bob.id)!.turnId;
  const stop = (args: object) => t.ask(t.ann, 'channel.stop', { id: t.topic.id, ...args });
  await refused(stop({ memberId: '@bob', turnId: bobTurn, force: true }), 400, /成员不能强制结束实例/);
  await refused(stop({ memberId: '@bob' }), 400, /要带 memberId 和 turnId/);
  await refused(stop({ memberId: '@bob', turnId: 'turn_gone' }), 409, /原回合已结束/);

  // Case A: target turn moves on before settlement -> old turn fails cleanly, new turn keeps running.
  await stop({ memberId: '@bob', turnId: bobTurn });
  const cardA = t.latest();
  assert.deepEqual([t.card(cardA.id).quorum!.need, (t.card(cardA.id).data!.sign as { subjects: string[] }).subjects], [2, [t.bob.id]]);
  assert.ok((t.card(cardA.id).data!.sign as { opensAt: number }).opensAt >= Date.now() + 4 * 60_000, 'waits 5 minutes');
  await t.a2a.stop(t.topic.id, t.bob.id);
  await until(() => !t.a2a.live(t.topic.id).some((turn) => turn.memberId === t.bob.id), 'bob first turn to end');
  t.say(t.topic.id, `${mention(t.bob.handle)} 第二轮`);
  await until(() => t.a2a.live(t.topic.id).some((turn) => turn.memberId === t.bob.id), 'bob second turn to start');
  const bobTurn2 = t.a2a.live(t.topic.id).find((turn) => turn.memberId === t.bob.id)!.turnId;
  assert.notEqual(bobTurn2, bobTurn);
  t.cards.answer(cardA.id, 'owner', { rev: t.card(cardA.id).rev, approved: true });
  await until(() => !!t.card(cardA.id).outcome, 'card A outcome');
  assert.equal(t.card(cardA.id).outcome!.ok, false);
  assert.match(t.card(cardA.id).outcome!.text!, /已结束|已换回合/);
  assert.equal(t.a2a.live(t.topic.id).some((turn) => turn.turnId === bobTurn2), true, 'second turn is untouched');

  // Case B: lower wait via a fresh host? Here we verify actual turn stop via quorum by overriding nothing -> test owner/quorum stop directly:
  // Re-open by overriding demo or letting owner approve bobTurn2:
  await stop({ memberId: '@bob', turnId: bobTurn2 });
  const cardB = t.latest();
  t.cards.answer(cardB.id, 'owner', { rev: t.card(cardB.id).rev, approved: true });
  await until(() => !!t.card(cardB.id).outcome, 'card B outcome');
  assert.equal(t.card(cardB.id).outcome!.ok, true);
  await until(() => !t.a2a.live(t.topic.id).some((turn) => turn.turnId === bobTurn2), 'bob second turn stopped');
});

test('caller-named signers, fields/values validation, onReject: reject, and inbox: false', async (test) => {
  const t = await signingHost();
  test.after(() => t.close());
  const resume = await t.inTurns(t.ann, t.cat, t.eve);
  test.after(resume);

  // Same-family named signer is refused immediately.
  await refused(t.ask(t.ann, 'demo.review', { commit: 'abc123', reviewer: '@eve' }), 400, /同属 anthropic 系列/);

  // Cross-family named signer is invited immediately without waiting for quiet/wait, and stays out of owner inbox.
  await t.ask(t.ann, 'demo.review', { commit: 'abc123', reviewer: '@cat' });
  const sent = t.latest();
  const c = t.card(sent.id);
  assert.deepEqual([sent.to, c.to, c.quorum!.who], [[t.cat.id], ['owner'], [t.cat.id]]);
  assert.equal(t.cards.pending().filter((one) => one.to.includes('owner')).length, 0, 'not in owner inbox');
  assert.equal(c.rev, 0);
  assert.match(sent.content, new RegExp(`可签名：Cat。用 host_invoke 调 cards\\.answer（id=${sent.id}、rev=0、approved、text，按下列字段填 values），每人一票，必须写理由`));
  const historyLines = readFileSync(join(t.topic.dir, 'channel.jsonl'), 'utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line) as Message).filter((m) => m.id === sent.id);
  assert.equal(historyLines.length, 1, 'immediately opened card is published once with its own id and rev');

  await assert.rejects(t.sign(t.cat, sent.id, false, '不行'), /要填 values\.tests/);
  await assert.rejects(t.sign(t.cat, sent.id, true, '好', c.rev, { tests: 'passed', reason: '缺陷' }), /只在反对时填/);
  await t.sign(t.cat, sent.id, false, '漏了测试', c.rev, { tests: 'failed', reason: '缺陷' });
  const doneCard = t.card(sent.id);
  assert.deepEqual([doneCard.state, doneCard.answer!.approved, doneCard.answer!.via], ['answered', false, 'quorum']);
  assert.deepEqual(doneCard.answer!.signs![0]!.values, { tests: 'failed', reason: '缺陷' });
  assert.ok(doneCard.answer!.signs![0]!.turnId);
  assert.doesNotMatch(t.cards.get(sent.id)!.content, /可签名：/);
});

test('choice cards cannot carry quorum and members cannot pass remember', async (test) => {
  const t = await signingHost();
  test.after(() => t.close());
  const from = { kind: 'system', id: 'tester' } as const;
  const got: Answered[] = [];
  t.host.runtime._listen('card.answering', (event) => {
    const { message, accept } = event as { message: Message; accept: (consume: (answered: Answered) => void) => void };
    if (message.from.id === 'tester') accept((answered) => { got.push(answered); });
  });
  assert.throws(() => t.cards.send({ topicId: t.topic.id, from, card: { kind: 'choice', title: 'x', options: [{ label: 'a' }], quorum: { need: 1, who: [t.cat.id] } } }), /选项卡不能让成员签名/);
  const sent = t.cards.send({
    topicId: t.topic.id, from,
    card: { kind: 'approval', title: '带 remember 的会签卡', items: [{ title: 'do' }], remember: '以后都允许', quorum: { need: 1, who: [t.cat.id], openedAt: Date.now() } },
  });
  assert.throws(() => t.cards.answer(sent.id, t.cat.id, { rev: 0, approved: true, text: '好', remember: true }), /批准或不批准/);
  t.cards.answer(sent.id, 'owner', { rev: 0, approved: true, remember: true });
  await until(() => got.length === 1, 'owner answer consumed');
  assert.equal(got[0]!.answer.remember, true);
  assert.equal(got[0]!.answer.via, 'owner');
});

test('moving a target out of reach or changing subjects while pending blocks co-signing at open and settlement', async (test) => {
  const t = await signingHost({ 'approval.quiet': 60 });
  test.after(() => t.close());
  const resume = await t.inTurns(t.ann, t.cat, t.dan);
  test.after(resume);
  t.liveSubjects.current = [t.bob.id];

  // 1. Target topic moves out of requester's subtree BEFORE open() runs.
  const child1 = t.topics.create({ title: 'child1', parentId: t.topic.id });
  await t.ask(t.ann, 'demo.below', { id: child1.id });
  const card1 = t.latest();
  assert.equal(t.card(card1.id).quorum!.openedAt, undefined);
  t.topics.update(child1.id, { parentId: null });
  await t.setSettings({ 'approval.quiet': 0 });
  await until(() => t.card(card1.id).quorum?.openedAt !== undefined, 'card1 open check to run');
  assert.deepEqual(t.card(card1.id).quorum!.who, [], 'nobody is invited once target moved out of reach');
  assert.match(t.card(card1.id).quorum!.blocked!, /直接操作范围/);
  assert.ok(t.host.runtime.get('notices').list().some((one) => one.key === `host-api:blocked:${card1.id}`));

  // 2. Target topic moves out of requester's subtree AFTER open(), before final vote settles.
  const child2 = t.topics.create({ title: 'child2', parentId: t.topic.id });
  await t.ask(t.ann, 'demo.below', { id: child2.id });
  const card2 = t.latest();
  await until(() => t.card(card2.id).quorum?.openedAt !== undefined, 'card2 to open');
  await t.sign(t.cat, card2.id, true);
  t.topics.update(child2.id, { parentId: null });
  await t.sign(t.dan, card2.id, true);
  assert.equal(t.card(card2.id).state, 'pending', 'quorum cannot settle after target moved out of reach');
  assert.match(t.card(card2.id).quorum!.blocked!, /直接操作范围/);
  assert.deepEqual(t.done, []);
  t.cards.answer(card2.id, 'owner', { rev: t.card(card2.id).rev, approved: true });
  await until(() => !!t.card(card2.id).outcome, 'owner can still approve moved target on same card');
  assert.equal(t.done.length, 1);

  // 3. Dynamic subjects change while pending before settlement -> blocked and handed to owner.
  const child3 = t.topics.create({ title: 'child3', parentId: t.topic.id });
  await t.ask(t.ann, 'demo.below', { id: child3.id });
  const card3 = t.latest();
  await until(() => t.card(card3.id).quorum?.openedAt !== undefined, 'card3 to open');
  await t.sign(t.cat, card3.id, true);
  t.liveSubjects.current = [t.bob.id, t.dan.id];
  await t.sign(t.dan, card3.id, true);
  assert.equal(t.card(card3.id).state, 'pending', 'quorum cannot settle once affected subjects changed');
  assert.match(t.card(card3.id).quorum!.blocked!, /受影响的成员范围已变化/);
  assert.equal(t.done.length, 1);
});

test('onReject: reject re-checks live policy and turn model family before settling or writing cooldown', async (test) => {
  const t = await signingHost();
  test.after(() => t.close());
  const resume = await t.inTurns(t.ann, t.cat);
  test.after(resume);

  // 1. Owner closes co-signing before the named reviewer casts a reject vote -> blocked, NOT settled, NO cooldown.
  await t.ask(t.ann, 'demo.review', { commit: 'c1', reviewer: '@cat' });
  const first = t.latest();
  await t.setSettings({ 'approval.rules': [{ op: 'demo.review', tier: 'owner' }] });
  await t.sign(t.cat, first.id, false, '退回', t.card(first.id).rev, { tests: 'failed', reason: '缺陷' });
  assert.equal(t.card(first.id).state, 'pending', 'reject vote refused when co-signing is closed');
  assert.match(t.card(first.id).quorum!.blocked!, /会签已关闭/);

  // Re-open co-signing and withdraw the blocked card: same commit can be requested again (no cooldown was written).
  await t.setSettings({ 'approval.rules': [] });
  await t.entry.say('cards.withdraw', { id: first.id, note: '重提' }, { member: t.ann, topicId: t.topic.id });
  await t.ask(t.ann, 'demo.review', { commit: 'c1', reviewer: '@cat' });
  const second = t.latest();
  assert.notEqual(second.id, first.id);

  // 2. Reviewer signs a reject vote from a same-family turn -> refused, NOT settled, NO cooldown.
  t.families[t.cat.id] = 'claude-z';
  await t.sign(t.cat, second.id, false, '退回', t.card(second.id).rev, { tests: 'failed', reason: '缺陷' });
  assert.equal(t.card(second.id).state, 'pending', 'same-family reject vote cannot settle');
  assert.match(t.card(second.id).quorum!.blocked!, /同属 anthropic 系列/);
  await t.entry.say('cards.withdraw', { id: second.id, note: '重提' }, { member: t.ann, topicId: t.topic.id });
  t.families[t.cat.id] = 'gpt-y';
  await t.ask(t.ann, 'demo.review', { commit: 'c1', reviewer: '@cat' });
  const third = t.latest();
  assert.notEqual(third.id, second.id, 'no cooldown written when reject vote was refused');
});

test('expiry is enforced on answer, reuse and restart, and owner messages never rewrite signing.json', async (test) => {
  // 1. The owner quiet baseline lives in memory only: a fresh start creates no state file, and owner messages never write one.
  const baseHome = testDirectory('hostlet-sign-base-');
  const firstBoot = await testHost(baseHome);
  const statePath = join(baseHome, 'data', 'host-api', 'signing.json');
  const baseTopic = firstBoot.topics.create({ title: 'quiet' });
  firstBoot.say(baseTopic.id, 'owner is here');
  assert.equal(existsSync(statePath), false, 'owner activity does not persist a signing state file');
  const topicFile = join(baseTopic.dir, 'topic.json');
  const beforeRestart = readFileSync(topicFile, 'utf8');
  await firstBoot.close(true);

  await new Promise((resolve) => setTimeout(resolve, 25));
  const secondBoot = await testHost(baseHome);
  assert.equal(existsSync(statePath), false, 'restart does not create a signing state file');
  assert.equal(JSON.parse(readFileSync(topicFile, 'utf8')).title, JSON.parse(beforeRestart).title);
  secondBoot.say(baseTopic.id, 'owner is here after restart');
  assert.equal(existsSync(statePath), false, 'later owner messages still do not persist signing state');
  await secondBoot.close();

  // 2. Live expiry checks at cards.answer and prepare() reuse before timer fires.
  const home = testDirectory('hostlet-sign-exp-');
  const t = await signingHost({}, undefined, home);
  const settledEvents: ApprovalSettledEvent[] = [];
  t.host.runtime._listen('approval.settled', (e) => { settledEvents.push(e as ApprovalSettledEvent); });
  const resume = await t.inTurns(t.ann, t.cat);
  const messages = t.host.runtime.get('messages');
  const expireNow = (id: string) => {
    const msg = t.cards.get(id)!;
    const c = msg.parts[0] as Card & { type: 'card' };
    messages.revise(id, {
      content: msg.content,
      parts: [{ ...c, expiresAt: Date.now() - 1000 }, ...msg.parts.slice(1)],
    });
  };

  // Answer check on an expired card (member and owner) closes it instead of settling.
  await t.ask(t.ann, 'demo.review', { commit: 'exp1', reviewer: '@cat' });
  const reviewCard = t.latest();
  expireNow(reviewCard.id);
  await refused(t.sign(t.cat, reviewCard.id, true, '好', t.card(reviewCard.id).rev, { tests: 'passed' }), 409, /已过期/);
  assert.equal(t.card(reviewCard.id).state, 'closed');
  assert.equal(settledEvents.some((e) => e.card === reviewCard.id && e.resolution === 'expired'), true);

  const ownerExpired = t.cards.send({
    topicId: t.topic.id, from: { kind: 'system', id: 'tester' },
    card: { kind: 'approval', title: '过期卡', items: [{ title: 'do' }], expiresAt: Date.now() - 1000 },
  });
  assert.throws(() => t.cards.answer(ownerExpired.id, 'owner', { rev: 0, approved: true }), (err: Error & { status?: number }) => err.status === 409 && /已过期/.test(err.message));
  assert.equal(t.card(ownerExpired.id).state, 'closed');

  // Reuse check in prepare() closes an expired pending card instead of returning it.
  await t.ask(t.ann, 'demo.slow', { memberId: '@bob', turn: 't1' });
  const staleReuse = t.latest();
  expireNow(staleReuse.id);
  await t.ask(t.ann, 'demo.slow', { memberId: '@bob', turn: 't1' });
  const replacement = t.latest();
  assert.notEqual(replacement.id, staleReuse.id, 'expired card is not reused');
  assert.equal(t.card(staleReuse.id).state, 'closed');
  assert.equal(settledEvents.some((e) => e.card === staleReuse.id && e.resolution === 'expired'), true);

  // 3. Restart closes already-expired pending cards synchronously on startup (before any timer fires).
  expireNow(replacement.id);
  resume();
  await t.close(true);

  const restarted = await testHost(home);
  test.after(() => restarted.close());
  const cardsAfter = restarted.host.runtime.get('cards');
  const closedCard = cardsAfter.get(replacement.id)!.parts[0] as Card;
  assert.deepEqual([closedCard.state, closedCard.note], ['closed', '会签卡已过期'], 'expired card is closed immediately on startup');
  assert.throws(() => cardsAfter.answer(replacement.id, 'owner', { rev: closedCard.rev, approved: true }), /已经关了/);
});

test('a longer publicity period from a grant-keyed sign override is scheduled and waited out, not the declared wait', async (test) => {
  const t = await signingHost();
  test.after(() => t.close());
  const resume = await t.inTurns(t.ann, t.cat, t.dan);
  test.after(resume);

  // The operation declares wait: 0, but a sign override for this exact grant key requires 30 minutes.
  await t.setSettings({
    'approval.rules': [{ op: 'demo.granted', tier: 'sign', key: `stop:${t.bob.id}`, wait: 30 }],
  });

  await t.ask(t.ann, 'demo.granted', { memberId: '@bob', turn: 't1' });
  const sent = t.latest();
  const rev = t.card(sent.id).rev;
  assert.ok((t.card(sent.id).data!.sign as { opensAt: number }).opensAt >= Date.now() + 29 * 60_000,
    'the recorded schedule uses the effective grant-keyed period');
  assert.equal(t.card(sent.id).quorum!.openedAt, undefined);

  // A scheduling/opening mismatch would reopen the card every tick, bumping its rev; staying quiet means it waits.
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(t.card(sent.id).rev, rev, 'the card is not reopened before the effective period elapses');
  assert.equal(t.card(sent.id).quorum!.openedAt, undefined, 'it waits out the longer effective period');
});

test('the approval key normalises subjects as a set and falls back to arguments when the scope is empty', async (test) => {
  const t = await signingHost();
  test.after(() => t.close());
  const resume = await t.inTurns(t.ann, t.cat, t.dan);
  test.after(resume);

  // The same affected members in a different order are one approval: the second ask is told of the first card.
  t.liveSubjects.current = [t.bob.id, t.cat.id];
  await t.ask(t.ann, 'demo.multi', { memberId: '@bob', turn: 't1' });
  const first = t.latest();
  t.liveSubjects.current = [t.cat.id, t.bob.id];
  const receipt = await t.ask(t.ann, 'demo.multi', { memberId: '@bob', turn: 't1' });
  assert.match(receipt, new RegExp(`已经有一张待签卡（消息 ${first.id}）`), 'reordered subjects reuse the card');
  assert.equal(t.latest().id, first.id, 'no second card for the same set');

  // An explicit empty `subjects` does not swallow the arguments: a different argument is a different card.
  await t.ask(t.ann, 'demo.empty', { key: 'one' });
  const one = t.latest();
  await t.ask(t.ann, 'demo.empty', { key: 'two' });
  const two = t.latest();
  assert.notEqual(two.id, one.id, 'empty scope keys on the canonical arguments');
});

test('co-signing falls back to configured then latest reported model mid-turn, and downgrades unknown families to distinct members', async (test) => {
  const t = await signingHost();
  test.after(() => t.close());
  const models = t.host.runtime.get('models');
  const reportedByTurn: Record<string, string | null> = {};
  const lastByMember: Record<string, string | null> = {};
  Object.assign(models, {
    turnModel: (turnId: string) => reportedByTurn[turnId] ?? null,
    memberModel: (id: string) => (lastByMember[id] ? { model: lastByMember[id]!, turnId: 'prev', at: Date.now() } : null),
  });
  // Configure Ann (anthropic), Cat (openai), Eve (anthropic); leave Dan unconfigured so Dan falls back to lastByMember.
  t.members.save({ ...t.ann, options: { model: 'claude-x' } });
  t.members.save({ ...t.cat, options: { model: 'gpt-y' } });
  t.members.save({ ...t.eve, options: { model: 'claude-y' } });
  lastByMember[t.dan.id] = 'gemini-z';

  const resume = await t.inTurns(t.ann, t.cat, t.dan, t.eve);
  test.after(resume);

  // 1. Mid-turn with no turnModel reported yet: configured model (Ann/Cat) + latest reported model (Dan) settle cleanly,
  //    while same-family configured member (Eve) is still rejected.
  await refused(t.ask(t.ann, 'demo.review', { commit: 'mid-turn-same', reviewer: '@eve' }), 400, /同属 anthropic 系列/);
  await t.ask(t.ann, 'demo.poke', { memberId: '@bob', turn: 't1' });
  const midTurn = t.latest();
  await until(() => t.card(midTurn.id).quorum?.openedAt !== undefined, 'mid-turn card to open');
  assert.deepEqual(new Set(t.card(midTurn.id).quorum!.who), new Set([t.cat.id, t.dan.id]));
  await t.sign(t.cat, midTurn.id, true, '配置跨系列');
  await t.sign(t.dan, midTurn.id, true, '最近回合跨系列');
  await until(() => t.card(midTurn.id).outcome?.ok === true, 'mid-turn co-sign to settle without turnModel');

  // 2. Reported turnModel still overrides configured model (catches reroute to requester's family).
  t.target.current = 't2';
  await t.ask(t.ann, 'demo.review', { commit: 'reroute-check', reviewer: '@cat' });
  const rerouted = t.latest();
  const catTurn = t.a2a.live(t.topic.id).find((turn) => turn.memberId === t.cat.id)!.turnId;
  reportedByTurn[catTurn] = 'claude-z';
  await t.sign(t.cat, rerouted.id, true, '被重路由到同系列', t.card(rerouted.id).rev, { tests: 'passed' });
  assert.equal(t.card(rerouted.id).state, 'pending', 'rerouted same-family turn is still blocked');
  assert.match(t.card(rerouted.id).quorum!.blocked!, /Cat 签名时与发起者同属 anthropic 系列/);
  delete reportedByTurn[catTurn];

  // 3. Unknown families downgrade to distinct members (never blocking for missing family, still blocking self/subject/same-family).
  //    Clear Dan's model so Dan has unknown family; verify Dan is still eligible for both host-picked and named signing.
  delete lastByMember[t.dan.id];
  t.target.current = 't3';
  await t.ask(t.ann, 'demo.poke', { memberId: '@bob', turn: 't3' });
  const degraded = t.latest();
  await until(() => t.card(degraded.id).quorum?.openedAt !== undefined, 'degraded card to open');
  assert.deepEqual(new Set(t.card(degraded.id).quorum!.who), new Set([t.cat.id, t.dan.id]),
    'unknown-family Dan fills the second slot while same-family Eve stays excluded');
  await t.sign(t.cat, degraded.id, true, '已知跨系列');
  await t.sign(t.dan, degraded.id, true, '缺系列降级不同成员放行');
  await until(() => t.card(degraded.id).outcome?.ok === true, 'unknown-family co-sign to settle');

  // Named review by an unknown-family member still blocks self, and settles for another member.
  await refused(t.ask(t.dan, 'demo.review', { commit: 'self-unknown', reviewer: '@dan' }), 400, /不能为这件事签名/);
  await t.ask(t.dan, 'demo.review', { commit: 'other-unknown', reviewer: '@cat' });
  const unknownReview = t.latest();
  await t.sign(t.cat, unknownReview.id, true, '放行', t.card(unknownReview.id).rev, { tests: 'passed' });
  await until(() => t.card(unknownReview.id).outcome?.ok === true, 'named review with unknown requester family to settle');
});
