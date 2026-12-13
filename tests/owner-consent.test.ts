import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Plugin } from '../src/runtime/runtime.ts';
import { object } from '../src/core/ops.ts';
import type { Card } from '../src/core/types.ts';
import { testHost, until } from './helpers.ts';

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
      name: 'demo.label', about: 'label this topic', input: object({ topicId: { type: 'string' }, label: { type: 'string' } }, ['topicId', 'label']),
      http: ['POST', '/api/demo/label'], agent: 'approve', topic: 'topicId',
      bind: ({ topicId, label }) => JSON.stringify([topicId, label]),
      run: ({ label }) => { state.runs.push(`label ${label}`); return label; },
    }));
    ctx.effect(entry.op({
      name: 'demo.fail', about: 'fails', input: what, http: ['POST', '/api/demo/fail'], agent: 'approve',
      bind: ({ what }) => what, run: () => { throw new Error('demo failed'); },
    }));
    ctx.effect(entry.op({
      name: 'demo.loose', about: 'no snapshot', input: what, http: ['POST', '/api/demo/loose'], agent: 'approve',
      run: () => { state.runs.push('loose'); return 'ok'; },
    }));
    ctx.effect(entry.op({
      name: 'demo.secret', about: 'needs a secret', input: object({ key: { type: 'string', secret: true } }),
      http: ['POST', '/api/demo/secret'], agent: 'approve', bind: () => 'secret', run: () => { state.runs.push('secret'); return 'ok'; },
    }));
    ctx.effect(entry.op({
      name: 'demo.rules', about: 'changes who approves', http: ['POST', '/api/demo/rules'], agent: 'approve', bind: () => 'rules',
      consent: () => '审批规则只能由机主在卡上确认',
      run: () => { state.runs.push('rules'); return 'ok'; },
    }));
  },
};

const channels: Record<string, import('../src/core/members.ts').PluginMember> = {};
const im: Plugin = {
  name: 'owner-im',
  needs: ['members', 'a2a'],
  start(ctx) {
    const members = ctx.get('members');
    channels.mine = members.register(ctx, { namespace: 'mine', name: '我的私聊', handle: 'mine-im', ownerAlias: true, receive: () => {} });
    channels.group = members.register(ctx, { namespace: 'group', name: '群聊', handle: 'group-im' });
  },
};

async function consentHost(home?: string) {
  state.runs = [];
  state.version = 1;
  const t = await testHost(home, [demo, im]);
  const ann = t.members.list().find((one) => one.handle === 'ann') ?? t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.list().find((one) => one.handle === 'bob') ?? t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.list().find((one) => one.title === 't') ?? t.topics.create({ title: 't' });
  const entry = t.host.runtime.get('entry');
  const cards = t.host.runtime.get('cards');
  const card = (id: string) => cards.get(id)!.parts[0] as Card;
  const as = (member: typeof ann) => ({ member, topicId: topic.id, why: 'test' });
  /** Run an operation as a member; refusals come back as their message. */
  const call = async (name: string, args: object, member = ann) => {
    try {
      return String(await entry.say(name, args, as(member)));
    } catch (error) {
      return `ERR ${(error as Error).message}`;
    }
  };
  const ask = async (name: string, args: object, member = ann) => {
    const reply = await call(name, args, member);
    const found = cards.pending({ topicId: topic.id }).find((one) => reply.includes(one.id));
    assert.ok(found, reply);
    return found.id;
  };
  /** The owner says something in the console, replying to a message. */
  const say = async (content: string, place: { replyTo?: string; quote?: string; targets?: string[] } = {}) => {
    const res = await fetch(`${t.host.url}/api/topics/${topic.id}/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: t.host.url },
      body: JSON.stringify({ content, targets: [], ...place }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return (JSON.parse(text) as { message: { id: string; to: string[] } }).message;
  };
  /** A member relays the owner's words: a reply to a card answers it (`cards.answer` with `on`); a reply to a list settles it. */
  const consent = (id: string, member = ann, extra: object = {}) => {
    const target = t.host.runtime.get('messages').get(id)?.replyTo;
    if (target && cards.get(target)) return call('cards.answer', { id: target, rev: card(target).rev, approved: true, on: id, ...extra }, member);
    return call('host.approval_propose', { consent: id, why: '机主原话' }, member);
  };
  const outcome = async (id: string) => { await until(() => !!card(id).outcome, `outcome of ${id}`); return card(id).outcome!; };
  return { ...t, ann, bob, topic, entry, cards, card, call, ask, say, consent, outcome };
}

test('the owner replying yes to an approval card settles it on their words, and the step runs once', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const id = await t.ask('demo.flip', { what: 'a' });
  const words = (await t.say('可以', { replyTo: id })).id;
  assert.match(await t.consent(words), /已按机主原话批准/);
  assert.equal((await t.outcome(id)).ok, true);
  const answer = t.card(id).answer!;
  assert.deepEqual({ by: answer.by, via: answer.via, evidence: answer.evidence, relayedBy: answer.relayedBy, approved: answer.approved },
    { by: 'owner', via: 'consent', evidence: words, relayedBy: t.ann.id, approved: true });
  assert.deepEqual(state.runs, ['flip a']);
  assert.match(await t.consent(words), /已经答过了/);
  assert.deepEqual(state.runs, ['flip a']);
});

test('a reply to a card asked on a member\'s behalf goes to that member', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const id = await t.ask('demo.flip', { what: 'a' });
  const res = await fetch(`${t.host.url}/api/topics/${t.topic.id}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: t.host.url },
    body: JSON.stringify({ content: '可以', replyTo: id }),
  });
  const { message } = (await res.json()) as { message: { to: string[] } };
  assert.deepEqual(message.to, [t.ann.id]);
});

test('an operation on the current topic, with the topic filled by the host, settles on the owner\'s words', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const id = await t.ask('demo.label', { label: 'reviewed' });
  const words = (await t.say('好', { replyTo: id })).id;
  assert.match(await t.consent(words), /已按机主原话批准/);
  assert.equal((await t.outcome(id)).ok, true);
  assert.deepEqual(state.runs, ['label reviewed']);
});

test('only a message by the owner, replying directly to the card, answers it; the snapshot is checked as for a click', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const id = await t.ask('demo.flip', { what: 'a' });
  const answer = (on: string) => t.call('cards.answer', { id, rev: t.card(id).rev, approved: true, on });
  assert.match(await answer(id), /不是直接回复这张卡/);
  const own = t.a2a.send({ topicId: t.topic.id, from: { kind: 'member', id: t.ann.id }, content: '好', replyTo: id, targets: [] }).message;
  assert.match(await answer(own.id), /不是这张卡的收件人说的/);
  // A main-line quote, or words merely put in the card's floor, are not a reply to it.
  assert.match(await answer((await t.say('好', { quote: id })).id), /不是直接回复这张卡/);
  const sibling = await t.say('补充', { replyTo: id });
  assert.match(await answer((await t.say('好', { replyTo: sibling.id })).id), /不是直接回复这张卡/);
  assert.equal(t.card(id).state, 'pending');
  // The object changed: answered as the owner, then not run, exactly as after a click.
  const words = (await t.say('好', { replyTo: id })).id;
  state.version = 2;
  assert.match(await answer(words), /已按机主原话批准/);
  const result = await t.outcome(id);
  assert.equal(result.ok, false);
  assert.deepEqual(state.runs, []);
});

test('cards that need a fill or change who approves stay for the owner\'s click', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const tryCard = async (id: string) => t.consent((await t.say('好', { replyTo: id })).id);
  const secretReply = String(await t.entry.say('demo.secret', {}, { member: t.ann, topicId: t.topic.id, why: 'test' }, { fill: [{ path: '/key', required: true }] }));
  const secret = t.cards.pending({ topicId: t.topic.id }).find((one) => secretReply.includes(one.id))!.id;
  assert.match(await tryCard(secret), /补填/);
  assert.match(await tryCard(await t.ask('demo.rules', {})), /审批规则只能由机主在卡上确认/);
  const config = t.entry.ops().ops.find((one) => one.name === 'host.config_set')!;
  assert.match(config.consent!({ scope: 'settings', updates: { 'approval.rules': [] } } as never)!, /approval\.rules/);
  assert.equal(config.consent!({ scope: 'settings', updates: { 'a2a.inputBudget': 5 } } as never), undefined);
  assert.deepEqual(state.runs, []);
});

test('the owner is told it was approved on their words, not that it ran, and a failure stays on the card', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const id = await t.ask('demo.fail', { what: 'x' });
  await t.consent((await t.say('好', { replyTo: id })).id);
  const result = await t.outcome(id);
  assert.equal(result.ok, false);
  assert.match(result.text!, /demo failed/);
  const notice = t.host.runtime.get('notices').list().find((one) => one.key === `approval.consent:${id}`)!;
  assert.match(notice.text, /已按你的原话批准/);
  assert.doesNotMatch(notice.text, /执行了|撤回|回滚/);
  assert.equal(notice.open, `chat-${t.topic.id}/${id}`);
});

test('the owner\'s "no" replying to a card declines it on their words, and nothing runs', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const id = await t.ask('demo.flip', { what: 'a' });
  const words = (await t.say('不行', { replyTo: id })).id;
  assert.match(await t.consent(words, t.ann, { approved: false }), /已按机主原话拒绝/);
  const answer = t.card(id).answer!;
  assert.deepEqual({ approved: answer.approved, via: answer.via, evidence: answer.evidence }, { approved: false, via: 'consent', evidence: words });
  assert.equal(t.card(id).state, 'answered');
  await delay(200);
  assert.deepEqual(state.runs, []);
  assert.match(t.host.runtime.get('notices').list().find((one) => one.key === `approval.consent:${id}`)!.text, /已按你的原话拒绝/);
  // Exclusions hold for a no as well: an operation that wants the owner's own click.
  const rules = await t.ask('demo.rules', {});
  assert.match(await t.consent((await t.say('不行', { replyTo: rules })).id, t.ann, { approved: false }), /审批规则只能由机主在卡上确认/);
});

test('the owner picking the second plan of a card in words runs that plan', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const servers = (await t.host.runtime.serial('session.mcp', { topicId: t.topic.id, member: t.ann })).flat();
  const { url, headers } = servers.find((one) => one.name === 'hostlet')!;
  const res = await fetch(url!, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'host_invoke', arguments: { title: '翻哪个', why: '二选一', options: [
      { label: '翻 a', steps: [{ name: 'demo.flip', args: { what: 'a' } }] },
      { label: '翻 b', steps: [{ name: 'demo.flip', args: { what: 'b' } }] },
    ] } },
  }) });
  const text = ((await res.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text;
  const id = t.cards.pending({ topicId: t.topic.id }).find((one) => text.includes(one.id))!.id;
  const words = (await t.say('第二个', { replyTo: id })).id;
  assert.match(await t.consent(words), /选择一个方案/);
  assert.equal(t.card(id).state, 'pending');
  assert.match(await t.consent(words, t.ann, { picked: ['2'] }), /已按机主原话批准/);
  assert.equal((await t.outcome(id)).ok, true);
  assert.deepEqual(t.card(id).answer?.picked, ['2']);
  assert.deepEqual(state.runs, ['flip b']);
});

test('an option card is answered on its recipient\'s reply, relayed by a member; others\' words do not answer it', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const sent = t.cards.send({ topicId: t.topic.id, from: { kind: 'member', id: t.ann.id }, card: { kind: 'choice', title: '用哪个', options: [{ id: 'a', label: '甲' }, { id: 'b', label: '乙' }] } });
  const answer = (on: string, member = t.ann) => t.call('cards.answer', { id: sent.id, rev: 0, picked: ['b'], on }, member);
  // Bob's own words replying to it are not the recipient's.
  const bobs = t.a2a.send({ topicId: t.topic.id, from: { kind: 'member', id: t.bob.id }, content: '乙', replyTo: sent.id, targets: [] }).message;
  assert.match(await answer(bobs.id), /不是这张卡的收件人说的/);
  const words = (await t.say('乙吧', { replyTo: sent.id })).id;
  assert.match(await answer(words, t.bob), /已按机主原话作答/);
  const answered = t.card(sent.id);
  assert.deepEqual({ by: answered.answer!.by, picked: answered.answer!.picked, via: answered.answer!.via, relayedBy: answered.answer!.relayedBy },
    { by: 'owner', picked: ['b'], via: 'consent', relayedBy: t.bob.id });
  assert.match(t.cards.get(sent.id)!.content, /已按原话选了「乙」/);
  assert.match(await answer(words), /已经答过了/);
});

test('a click and the owner\'s words on the same card run it once', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const id = await t.ask('demo.flip', { what: 'a' });
  const words = (await t.say('好', { replyTo: id })).id;
  const click = await fetch(`${t.host.url}/api/cards/${id}/answer`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: t.host.url },
    body: JSON.stringify({ rev: t.card(id).rev, approved: true }),
  });
  assert.equal(click.status, 200);
  assert.match(await t.consent(words), /已经答过了/);
  await t.outcome(id);
  assert.deepEqual(state.runs, ['flip a']);
});

test('members.save binds the member as it was: an unchanged member is updated, a changed one is left alone', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const id = await t.ask('members.save', { id: '@bob', options: { effort: 'high' } });
  await t.consent((await t.say('好', { replyTo: id })).id);
  assert.equal((await t.outcome(id)).ok, true);
  assert.equal((t.members.get(t.bob.id)!.options as { effort?: string }).effort, 'high');
  const changed = await t.ask('members.save', { id: '@bob', options: { effort: 'medium' } });
  t.members.save({ id: t.bob.id, options: { effort: 'newer' } });
  await t.consent((await t.say('好', { replyTo: changed })).id);
  assert.equal((await t.outcome(changed)).ok, false);
  assert.equal((t.members.get(t.bob.id)!.options as { effort?: string }).effort, 'newer');
});

const chat = (t: DemoHost, content: string, replyTo?: string, from = channels.mine!) =>
  from.send({ topicId: t.topic.id, content, targets: [], ...(replyTo ? { replyTo } : {}) }).message.id;

test('a plugin member not declared as the owner\'s own chat settles nothing, even replying to the card', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const id = await t.ask('demo.flip', { what: 'a' });
  assert.match(await t.consent(chat(t, '好', id, channels.group!)), /不是这张卡的收件人说的/);
  assert.equal(t.card(id).state, 'pending');
  assert.deepEqual(state.runs, []);
});

test('the owner\'s own chat answers only what it replies to: a card or a list once; an ordinary message or no reply, nothing', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const card = await t.ask('demo.flip', { what: 'x' });
  const answer = (on: string) => t.call('cards.answer', { id: card, rev: t.card(card).rev, approved: true, on });
  // No reply: answers nothing.
  assert.match(await answer(chat(t, '好')), /不是直接回复这张卡/);
  // Replying to an ordinary message (the latest pushed): settles no card.
  const note = await t.say('普通消息', { targets: [channels.mine!.id] });
  assert.match(await answer(chat(t, '可以', note.id)), /不是直接回复这张卡/);
  assert.equal(t.card(card).state, 'pending');
  // Replying to the card: settles it once.
  const words = chat(t, '可以', card);
  assert.match(await t.consent(words), /已按机主原话批准/);
  await t.outcome(card);
  assert.equal(t.card(card).answer?.evidence, words);
  assert.match(await t.consent(words), /已经答过了/);
  // A list replied to settles one card per item.
  const proposed = await t.call('host.approval_propose', { items: [{ name: 'demo.flip', args: { what: 'a' } }], why: '一项' });
  const list = proposed.match(/msg_[a-z0-9]+/)![0];
  const settled = await t.consent(chat(t, '好', list));
  assert.match(settled, /已按原话批准/);
  await t.outcome(settled.match(/msg_[a-z0-9]+/)![0]);
  assert.deepEqual(state.runs, ['flip x', 'flip a']);
});
test('said first, proposed after: only the member the words were delivered to, one card per item, continued after an interruption and a restart', async (suite) => {
  let t = await consentHost();
  const home = t.home;
  const items = [{ name: 'demo.flip', args: { what: 'c' } }, { name: 'demo.flip', args: { what: 'd' } }];
  const propose = (consent: string, list = items) => t.call('host.approval_propose', { items: list, why: '按原话', consent });
  // Said in the topic but not delivered to Ann: refused.
  const unsent = await t.say('把 a 翻一下');
  assert.match(await propose(unsent.id), /不是投递给你/);
  // Delivered to Ann's running turn.
  const words = await t.say('把 c 和 d 都翻一下\n!slow 4000', { targets: [t.ann.id] });
  await until(() => t.a2a.live(t.topic.id).some((turn) => turn.memberId === t.ann.id && turn.dispatchedAt), 'Ann to be working on it');
  assert.match(await t.call('host.approval_propose', { items, why: 'x', consent: words.id }, t.bob), /不是投递给你/);
  // Interrupted right after the second card is sent, before it is written down.
  const cards = t.host.runtime.get('cards');
  const send = cards.send;
  let sent = 0;
  cards.send = ((input: Parameters<typeof send>[0]) => {
    const message = send(input);
    if (++sent === 2) { cards.send = send; throw new Error('interrupted'); }
    return message;
  }) as typeof send;
  assert.match(await propose(words.id), /interrupted/);
  assert.equal(t.cards.pending({ topicId: t.topic.id }).length, 1, 'the first card was settled, the second waits');
  await until(() => state.runs.length === 1, 'the first step to run');
  // A restart: the turn is gone; the same words and list continue in a later call.
  await t.close(true);
  t = await consentHost(home);
  suite.after(() => t.close());
  state.runs = ['flip c'];
  const again = await propose(words.id);
  assert.match(again, /保留原决定.*已按原话批准/);
  const ids = again.match(/msg_[a-z0-9]+/g)!;
  assert.equal(ids.length, 2);
  await t.outcome(ids[1]!);
  assert.deepEqual(state.runs, ['flip c', 'flip d']);
  assert.match(await propose(words.id, [items[0]!]), /另一份清单/);
  assert.match(await propose(words.id), /保留原决定.*保留原决定/);
  assert.deepEqual(state.runs, ['flip c', 'flip d']);
});

test('a scheduled step that needs approval is approved with the task, runs as approved at its time, and stops when its object changed', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const when = { kind: 'once', at: Date.now() + 3_600_000 };
  assert.match(await t.call('schedule.create', { when, op: 'demo.loose', args: { what: 'x' } }), /没有可核对的对象快照/);
  const id = await t.ask('schedule.create', { when, op: 'demo.flip', args: { what: 'a' }, about: '翻 a' });
  const impact = t.card(id).items![0]!.fields!.find((one) => one.label === '影响')!.value;
  assert.match(impact, /需要机主批准的下游操作/);
  assert.match(impact, /到点执行/);
  // The owner approves the task in words, replying to its card.
  const words = (await t.say('可以', { replyTo: id })).id;
  assert.match(await t.consent(words), /已按机主原话批准/);
  assert.equal((await t.outcome(id)).ok, true);
  const tasks = (await (await fetch(`${t.host.url}/api/schedule/tasks`)).json()) as { id: string; approval?: { by: string; card?: string; grants: (string | null)[] } }[];
  const task = tasks.find((one) => one.approval)!;
  assert.deepEqual(task.approval, { by: 'owner', card: id, grants: ['a|v1'] });
  const run = () => fetch(`${t.host.url}/api/schedule/tasks/${task.id}/run`, { method: 'POST', headers: { origin: t.host.url } });
  assert.equal((await run()).status, 200);
  await until(() => state.runs.length === 1, 'the approved step to run');
  assert.deepEqual(state.runs, ['flip a']);
  assert.equal(t.cards.pending({ topicId: t.topic.id }).length, 0, 'no new card is asked at run time');
  // The object changed: the step does not run, and the run says why.
  state.version = 2;
  await run();
  await new Promise((resolve) => setTimeout(resolve, 500));
  const after = (await (await fetch(`${t.host.url}/api/schedule/tasks`)).json()) as { id: string; last?: { error?: string } }[];
  assert.match(after.find((one) => one.id === task.id)!.last?.error ?? '', /批准的对象已经变了/);
  assert.deepEqual(state.runs, ['flip a']);
});

test('changing what a pre-approved task runs retires the approval', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const when = { kind: 'once', at: Date.now() + 3_600_000 };
  const id = await t.ask('schedule.create', { when, op: 'demo.flip', args: { what: 'a' } });
  const answer = await fetch(`${t.host.url}/api/cards/${id}/answer`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: t.host.url }, body: JSON.stringify({ rev: 0, approved: true }),
  });
  assert.equal(answer.status, 200);
  await t.outcome(id);
  const list = async () => (await (await fetch(`${t.host.url}/api/schedule/tasks`)).json()) as { id: string; approval?: unknown }[];
  const task = (await list()).find((one) => one.approval)!;
  const patch = await fetch(`${t.host.url}/api/schedule/tasks/${task.id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json', origin: t.host.url }, body: JSON.stringify({ args: { what: 'b' } }),
  });
  assert.equal(patch.status, 200, await patch.text());
  assert.equal((await list()).find((one) => one.id === task.id)!.approval, undefined);
});

// Review acceptance (Dex, review of 3f73cc3): backlog, delivery, frozen lists, resume, downstream snapshot, revoke, run receipts.
type DemoHost = Awaited<ReturnType<typeof consentHost>>;
const tasks = async (t:DemoHost) => (await (await fetch(t.host.url+'/api/schedule/tasks')).json()) as any[];
const request = (t:DemoHost, ms=3600000) => t.ask('schedule.create', { when:{ kind:'once',at:Date.now()+ms },op:'demo.flip',args:{what:'a'} });
async function accept(t:DemoHost, id:string){
  const result = await t.consent((await t.say('可以',{replyTo:id})).id);
  assert.match(result,/已按机主原话批准/);
  assert.equal((await t.outcome(id)).ok,true);
  const task=(await tasks(t)).find(task=>task.approval?.card===id);
  assert.deepEqual(task.approval.grants,['a|v1']);
  return task;
}
test('a direct reply has no time limit: it settles the card hours later',async suite=>{
  const t=await consentHost(); suite.after(()=>t.close());
  const id=await t.ask('demo.flip',{what:'a'});
  const words=chat(t,'可以',id);
  const now=Date.now;
  try {
    Date.now=()=>now()+6*3600000;
    assert.match(await t.consent(words),/已按机主原话批准/);
  } finally {Date.now=now}
  assert.equal((await t.outcome(id)).ok,true);
});
test('proposal: one frozen list can be replied to before per-item cards are made',async suite=>{
  const t=await consentHost(); suite.after(()=>t.close());
  const items=['a','b'].map(what=>({name:'demo.flip',args:{what}}));
  const result=await t.call('host.approval_propose',{items,why:'列出两项演示'});
  const ids=t.cards.pending({topicId:t.topic.id}).map(one=>one.id);
  assert.doesNotMatch(result,/^ERR/);
  assert.equal(ids.length,0);
});
test('proposal: a click while interrupted leaves only one receipt and one run',async suite=>{
  const t=await consentHost(); suite.after(()=>t.close());
  const items=['a','b'].map(what=>({name:'demo.flip',args:{what}}));
  const words=await t.say('翻 a 和 b\n!slow 4000',{targets:[t.ann.id]});
  await until(()=>t.a2a.live(t.topic.id).some(turn=>turn.memberId===t.ann.id && turn.dispatchedAt),'working');
  const propose=()=>t.call('host.approval_propose',{items,why:'翻两项',consent:words.id});
  const send=t.cards.send;
  let n=0;
  t.cards.send=((input:Parameters<typeof send>[0])=>{
    const sent=send(input);
    if(++n===2){t.cards.send=send;throw new Error('interrupted');}
    return sent;
  }) as typeof send;
  assert.match(await propose(),/interrupted/);
  const second=t.cards.pending({topicId:t.topic.id})[0]!.id;
  const answer=await fetch(t.host.url+'/api/cards/'+second+'/answer',{method:'POST',headers:{'content-type':'application/json',origin:t.host.url},body:JSON.stringify({rev:0,approved:true})});
  assert.equal(answer.status,200);
  assert.equal((await t.outcome(second)).ok,true);
  await until(()=>state.runs.length===2,'both items run');
  const result=await propose();
  const ids=result.match(/msg_[a-z0-9]+/g)??[];
  if(ids.length>1)await t.outcome(ids[1]!);
  assert.deepEqual(state.runs,['flip a','flip b']);
  assert.ok(result.includes(second));
});
test('schedule: keep the downstream version shown when the card was sent',async suite=>{
  const t=await consentHost(); suite.after(()=>t.close());
  const id=await request(t);
  state.version=2;
  const result=await t.consent((await t.say('可以',{replyTo:id})).id);
  if(t.card(id).state==='answered')await t.outcome(id);
  const grants=(await tasks(t)).find(task=>task.approval?.card===id)?.approval.grants;
  assert.equal(grants,undefined);
});
test('schedule: disabling a task revokes its downstream approval',async suite=>{
  const t=await consentHost(); suite.after(()=>t.close());
  const task=await accept(t,await request(t));
  const response=await fetch(t.host.url+'/api/schedule/tasks/'+task.id,{method:'PATCH',headers:{'content-type':'application/json',origin:t.host.url},body:JSON.stringify({enabled:false})});
  assert.equal(response.status,200,await response.text());
  const edited=(await tasks(t)).find(one=>one.id===task.id);
  assert.equal(edited.enabled,false);
  assert.equal(edited.approval,undefined);
});
test('schedule: the source card shows an actual timer failure as well as the schedule',async suite=>{
  const t=await consentHost(); suite.after(()=>t.close());
  const id=await request(t,3000);
  const task=await accept(t,id);
  const before=JSON.stringify(t.card(id));
  state.version=2;
  const path=join(t.home,'plugins','schedule','runs.jsonl');
  const last=()=>existsSync(path) ? readFileSync(path,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)).filter(it=>it.taskId===task.id).at(-1) : undefined;
  await until(()=>Boolean(last()?.error||last()?.ok),'timer result',15000);
  await delay(500);
  assert.match(last()?.error??'',/批准的对象已经变了/);
  assert.deepEqual(state.runs,[]);
  assert.ok(JSON.stringify(t.card(id)).includes('对象已经变了'),'card should show why the operation stopped');
});

test('the owner can tell two lists apart by what they change, and a pre-approved task waits on its card until it runs', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const preview = async (effort: string) => {
    const result = await t.call('host.approval_propose', { items: [{ name: 'members.save', args: { id: '@bob', options: { effort } } }], why: '调整 Bob' });
    return t.host.runtime.get('messages').get(result.match(/msg_[a-z0-9]+/)![0])!.content;
  };
  const high = await preview('high');
  assert.match(high, /options\.effort="high"/);
  assert.notEqual(high, await preview('medium'));
  const id = await t.ask('schedule.create', { when: { kind: 'once', at: Date.now() + 3_600_000 }, op: 'demo.flip', args: { what: 'a' } });
  await t.consent((await t.say('可以', { replyTo: id })).id);
  const waiting = await t.outcome(id);
  assert.equal(waiting.pending, true);
  assert.match(waiting.text!, /等待执行/);
  assert.match(t.cards.get(id)!.content, /已批准，等待执行/);
  assert.deepEqual(state.runs, []);
});

// Review acceptance (Dex, review of 0834d92): distinguishable lists, console list replies, waiting tasks across a restart.
test('two different effort requests are distinguishable in the message answered by the owner',async suite=>{
  const t=await consentHost();suite.after(()=>t.close());
  const preview=async(effort:string)=>{
    const result=await t.call('host.approval_propose',{items:[{name:'members.save',args:{id:'@bob',options:{effort}}}],why:'调整 Bob 的推理强度'});
    const id=result.match(/msg_[a-z0-9]+/)?.[0];
    assert.ok(id,result);
    const proposal=t.host.runtime.get('messages').get(id)!;
    return proposal.content;
  };
  const high=await preview('high');
  const medium=await preview('medium');
  assert.notEqual(high,medium);
});
test('reply to a two-item console list, repeat once, retain both receipts',async suite=>{
  const t=await consentHost();suite.after(()=>t.close());
  const items=['a','b'].map(what=>({name:'demo.flip',args:{what}}));
  const proposal=await t.call('host.approval_propose',{items,why:'演示 a 和 b'});
  const id=proposal.match(/msg_[a-z0-9]+/)?.[0];assert.ok(id,proposal);
  const reply=await t.say('同意两项',{replyTo:id,targets:undefined});
  assert.deepEqual(reply.to,[t.ann.id]);
  const result=await t.consent(reply.id);
  const cards=result.match(/msg_[a-z0-9]+/g)??[];
  assert.equal(cards.length,2,result);
  for(const c of cards)assert.equal((await t.outcome(c)).ok,true);
  const again=await t.consent(reply.id);
  assert.deepEqual(again.match(/msg_[a-z0-9]+/g),cards);
  assert.deepEqual(state.runs,['flip a','flip b']);
});
test('preapproved one-off survives restart before due and reports success on source card',async suite=>{
  let t=await consentHost();const home=t.home;
  suite.after(()=>t.close());
  const at=Date.now()+5500;
  const id=await t.ask('schedule.create',{when:{kind:'once',at},op:'demo.flip',args:{what:'a'}});
  const words=await t.say('可以',{replyTo:id});
  assert.match(await t.consent(words.id),/已按机主原话批准/);
  assert.equal((await t.outcome(id)).ok,true);
  const before=JSON.stringify(t.card(id).outcome);
  await t.close(true);
  t=await consentHost(home);
  assert.ok(Date.now()<at,'should restart before due');
  assert.deepEqual(state.runs,[]);
  await until(()=>state.runs.length>0,'automatic trigger',12500);
  await delay(300);
  const after=JSON.stringify(t.card(id).outcome);
  assert.deepEqual(state.runs,['flip a']);
  assert.notEqual(before,after);
  assert.match(after,/到点执行成功/);
  assert.match(before,/待执行|等待执行|等候执行/,'card should distinguish approval from execution');
});

test('said first as a reply to an ordinary message is a new request, not an answer to a card', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const note = await t.say('进度：在查日志', { targets: [] });
  const words = await t.say('把 e 翻一下\n!slow 4000', { replyTo: note.id, targets: [t.ann.id] });
  await until(() => t.a2a.live(t.topic.id).some((turn) => turn.memberId === t.ann.id && turn.dispatchedAt), 'Ann to be working on it');
  const said = await t.call('host.approval_propose', { items: [{ name: 'demo.flip', args: { what: 'e' } }], why: '按原话', consent: words.id });
  assert.doesNotMatch(said, /回复的是一张卡/);
  await until(() => state.runs.includes('flip e'), 'the step to run');
  assert.deepEqual(state.runs.filter((one) => one === 'flip e'), ['flip e']);
});
