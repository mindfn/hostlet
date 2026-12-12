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
    channels.mine = members.register(ctx, { namespace: 'mine', name: '我的私聊', handle: 'mine-im', ownerChannel: true, receive: () => {} });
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
  const consent = (id: string, member = ann) => call('host.approval_consent', { consent: id }, member);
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
  assert.match(await t.consent(words), /已按这句原话结算过/);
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

test('only the owner\'s direct reply to the unchanged card, by its requester, counts', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const id = await t.ask('demo.flip', { what: 'a' });
  assert.match(await t.consent(id), /不是宿主核实过的机主原话/);
  // A main-line quote, or words merely put in the card's floor, are not a reply to it.
  assert.match(await t.consent((await t.say('好', { quote: id })).id), /不是直接回复/);
  const sibling = await t.say('补充', { replyTo: id });
  assert.match(await t.consent((await t.say('好', { replyTo: sibling.id })).id), /不是直接回复/);
  const words = (await t.say('好', { replyTo: id })).id;
  assert.match(await t.consent(words, t.bob), /提请成员/);
  state.version = 2;
  assert.match(await t.consent(words), /对象已经变了/);
  assert.equal(t.card(id).state, 'pending');
  assert.deepEqual(state.runs, []);
});

test('a card changed since it was sent cannot be settled on words, even when replied to after the change', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const id = await t.ask('demo.flip', { what: 'a' });
  t.cards.update(id, { title: '改过的标题' });
  assert.equal(t.card(id).rev, 1);
  assert.match(await t.consent((await t.say('好', { replyTo: id })).id), /改过/);
  assert.equal(t.card(id).state, 'pending');
});

test('an older card without a frozen snapshot stays pending and asks to be requested again', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const id = await t.ask('demo.flip', { what: 'a' });
  const message = t.cards.get(id)!;
  const part = message.parts[0] as Card;
  const steps = (part.data!.steps as { grant?: string }[]).map(({ grant: _grant, ...step }) => step);
  t.host.runtime.get('messages').revise(message.id, { content: message.content, parts: [{ ...part, type: 'card', data: { ...part.data, steps } } as never] });
  assert.match(await t.consent((await t.say('好', { replyTo: id })).id), /没有记下当时的对象快照/);
  assert.equal(t.card(id).state, 'pending');
  assert.equal(t.card(id).answer, undefined);
});
test('words past the consent window are refused', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  t.config.set('settings', 'approval.consentWindow', 1);
  const id = await t.ask('demo.flip', { what: 'a' });
  const words = (await t.say('好', { replyTo: id })).id;
  const realNow = Date.now;
  Date.now = () => realNow() + 2 * 60_000;
  try {
    assert.match(await t.consent(words), /超过 1 分钟时效/);
  } finally {
    Date.now = realNow;
  }
  assert.equal(t.card(id).state, 'pending');
});

test('cards that need a fill, change who approves, or have no snapshot stay for the owner\'s click', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const tryCard = async (id: string) => t.consent((await t.say('好', { replyTo: id })).id);
  const secretReply = String(await t.entry.say('demo.secret', {}, { member: t.ann, topicId: t.topic.id, why: 'test' }, { fill: [{ path: '/key', required: true }] }));
  const secret = t.cards.pending({ topicId: t.topic.id }).find((one) => secretReply.includes(one.id))!.id;
  assert.match(await tryCard(secret), /补填/);
  assert.match(await tryCard(await t.ask('demo.rules', {})), /审批规则只能由机主在卡上确认/);
  assert.match(await tryCard(await t.ask('demo.loose', { what: 'x' })), /没有记下当时的对象快照/);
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
  assert.match(await t.consent((await t.say('好', { replyTo: changed })).id), /对象已经变了/);
  assert.equal((t.members.get(t.bob.id)!.options as { effort?: string }).effort, 'newer');
});

test('the owner\'s own channel: marked words settle the card they reply to; unmarked words, other channels and old bindings do not', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const id = await t.ask('demo.flip', { what: 'a' });
  const send = (content: string, extra: object = {}) => channels.mine!.send({ topicId: t.topic.id, content, targets: [], ...extra }).message.id;
  assert.throws(() => channels.group!.send({ topicId: t.topic.id, content: '好', replyTo: id, targets: [], owner: true }), /机主本人渠道/);
  assert.match(await t.consent(send('好', { replyTo: id })), /不是宿主核实过的机主原话/);
  const old = send('好', { replyTo: id, owner: { binding: 'b1', event: 'e1', at: Date.now() } });
  assert.match(await t.consent(send('好', { replyTo: id, owner: { binding: 'b1' } })), /原始时间/);
  send('别的话', { owner: { binding: 'b2', at: Date.now() } });
  assert.match(await t.consent(old), /已更换的渠道绑定/);
  const words = send('可以', { replyTo: id, owner: { binding: 'b2', at: Date.now() } });
  assert.match(await t.consent(words), /已按机主原话批准/);
  assert.equal((await t.outcome(id)).ok, true);
  assert.equal(t.card(id).answer?.evidence, words);
  assert.deepEqual(state.runs, ['flip a']);
});

test('an unquoted short reply in the owner\'s chat answers the one list delivered there; a console-only card or two lists, none', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const owner = () => ({ binding: 'b', at: Date.now() });
  // A card shown only in the console was not delivered to the chat: an unquoted yes there does not answer it.
  const card = await t.ask('demo.flip', { what: 'x' });
  assert.match(await t.consent(channels.mine!.send({ topicId: t.topic.id, content: '好', targets: [], owner: owner() }).message.id), /不是直接回复/);
  assert.equal(t.card(card).state, 'pending');
  const proposed = await t.call('host.approval_propose', { items: [{ name: 'demo.flip', args: { what: 'a' } }], why: '一项' });
  const list = proposed.match(/msg_[a-z0-9]+/)![0];
  assert.ok(t.host.runtime.get('messages').get(list)!.to.includes(channels.mine!.id), 'the list goes to the owner\'s chat too');
  // Addressed is not shown: until the channel confirms the platform showed it, an unquoted yes answers nothing.
  assert.match(await t.consent(channels.mine!.send({ topicId: t.topic.id, content: '好', targets: [], owner: owner() }).message.id), /不是直接回复/);
  assert.throws(() => channels.group!.delivered({ message: list, binding: 'b' }), /机主本人渠道/);
  channels.mine!.delivered({ message: list, binding: 'b' });
  const yes = channels.mine!.send({ topicId: t.topic.id, content: '好', targets: [], owner: owner() }).message.id;
  const settled = await t.consent(yes);
  assert.match(settled, /已按原话批准/);
  await t.outcome(settled.match(/msg_[a-z0-9]+/)![0]);
  for (const [what, why] of [['b', '二'], ['c', '三']]) {
    const sent = (await t.call('host.approval_propose', { items: [{ name: 'demo.flip', args: { what } }], why })).match(/msg_[a-z0-9]+/)![0];
    channels.mine!.delivered({ message: sent, binding: 'b' });
  }
  assert.match(await t.consent(channels.mine!.send({ topicId: t.topic.id, content: '好', targets: [], owner: owner() }).message.id), /不是直接回复/);
  assert.deepEqual(state.runs, ['flip a']);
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
test('IM: do not refresh platform words after 31 minutes of backlog',async suite=>{
  const t=await consentHost(); suite.after(()=>t.close());
  const id=await t.ask('demo.flip',{what:'a'});
  const now=Date.now;
  const platform=now()+1000;
  try {
    Date.now=()=>platform+31*60000;
    const words=channels.mine!.send({topicId:t.topic.id,content:'可以',targets:[],replyTo:id,owner:{binding:'mine',event:'m1',at:platform}}).message;
    const result=await t.consent(words.id);
    assert.equal(t.card(id).state,'pending');
  } finally {Date.now=now}
});
test('IM: an undelivered console card is not a proposal sent to this chat',async suite=>{
  const t=await consentHost(); suite.after(()=>t.close());
  const id=await t.ask('demo.flip',{what:'a'});
  const words=channels.mine!.send({topicId:t.topic.id,content:'好',targets:[],owner:{binding:'mine',event:'m2',at:Date.now()}}).message;
  const result=await t.consent(words.id);
  assert.equal(t.card(id).state,'pending');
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
