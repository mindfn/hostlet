import assert from 'node:assert/strict';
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
      name: 'demo.secret', about: 'needs a secret', input: object({ key: { type: 'string', secret: true } }),
      http: ['POST', '/api/demo/secret'], agent: 'approve', bind: () => 'secret', run: () => { state.runs.push('secret'); return 'ok'; },
    }));
    ctx.effect(entry.op({
      name: 'demo.named', about: 'requires named signer', input: object({ reviewer: { type: 'string', member: true } }, ['reviewer']),
      http: ['POST', '/api/demo/named'], agent: 'approve', subjects: () => [],
      signers: ({ reviewer }) => [reviewer],
      sign: { members: 1, onReject: 'reject', ownerInbox: false },
      run: () => { state.runs.push('named'); return 'ok'; },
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
  /** A member relays the recipient's words replying directly to a card via `cards.answer` with `on`. */
  const consent = (id: string, member = ann, extra: object = {}) => {
    const target = t.host.runtime.get('messages').get(id)?.replyTo;
    assert.ok(target && cards.get(target), `expected ${id} to reply to a card`);
    return call('cards.answer', { id: target, rev: card(target).rev, approved: true, on: id, ...extra }, member);
  };
  const outcome = async (id: string) => { await until(() => !!card(id).outcome, `outcome of ${id}`); return card(id).outcome!; };
  return { ...t, ann, bob, topic, entry, cards, card, call, ask, say, consent, outcome };
}

type DemoHost = Awaited<ReturnType<typeof consentHost>>;

const chat = (t: DemoHost, content: string, replyTo?: string, from = channels.mine!) =>
  from.send({ topicId: t.topic.id, content, targets: [], ...(replyTo ? { replyTo } : {}) }).message.id;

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

test('only a message by the recipient, replying directly to the card and visible to the relayer, answers it; the snapshot is checked as for a click', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const id = await t.ask('demo.flip', { what: 'a' });
  const answer = (on: string, member = t.ann) => t.call('cards.answer', { id, rev: t.card(id).rev, approved: true, on }, member);
  assert.match(await answer(id), /不是直接回复这张卡/);
  const own = t.a2a.send({ topicId: t.topic.id, from: { kind: 'member', id: t.ann.id }, content: '好', replyTo: id, targets: [] }).message;
  assert.match(await answer(own.id), /不是这张卡的收件人说的/);
  // A main-line quote, or words merely put in the card's floor, are not a reply to it.
  assert.match(await answer((await t.say('好', { quote: id })).id), /不是直接回复这张卡/);
  const sibling = await t.say('补充', { replyTo: id });
  assert.match(await answer((await t.say('好', { replyTo: sibling.id })).id), /不是直接回复这张卡/);
  // A message hidden from the relaying member cannot be used by them.
  const secretReply = t.messages.publish({
    topicId: t.topic.id, from: { kind: 'member', id: 'owner' }, content: '好', replyTo: id,
    to: [], visibility: ['owner', t.bob.id],
  });
  assert.match(await answer(secretReply.id, t.ann), /没有这条消息/);
  assert.equal(t.card(id).state, 'pending');
  // The object changed: answered as the owner, then not run, exactly as after a click.
  const words = (await t.say('好', { replyTo: id })).id;
  state.version = 2;
  assert.match(await answer(words), /已按机主原话批准/);
  const result = await t.outcome(id);
  assert.equal(result.ok, false);
  assert.deepEqual(state.runs, []);
});

test('cards that need a fill, remember standing permission, or name signers stay for the card itself', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const tryCard = async (id: string, extra: object = {}) => t.consent((await t.say('好', { replyTo: id })).id, t.ann, extra);
  const secretReply = String(await t.entry.say('demo.secret', {}, { member: t.ann, topicId: t.topic.id, why: 'test' }, { fill: [{ path: '/key', required: true }] }));
  const secret = t.cards.pending({ topicId: t.topic.id }).find((one) => secretReply.includes(one.id))!.id;
  assert.match(await tryCard(secret), /补填/);
  const flip = await t.ask('demo.flip', { what: 'a' });
  assert.match(await tryCard(flip, { remember: true }), /以后都允许/);
  const named = await t.ask('demo.named', { reviewer: t.bob.id });
  assert.match(await tryCard(named), /指定了签名人/);
  assert.match(await tryCard(named, { approved: false }), /指定了签名人/);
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

test('a plugin member not declared as ownerAlias, or an unregistered ownerAlias, settles nothing even replying to the card', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const id = await t.ask('demo.flip', { what: 'a' });
  assert.match(await t.consent(chat(t, '好', id, channels.group!)), /不是这张卡的收件人说的/);
  const wordsFromMine = chat(t, '可以', id, channels.mine!);
  await t.host.runtime.disable('owner-im');
  assert.match(await t.consent(wordsFromMine), /不是这张卡的收件人说的/);
  assert.equal(t.card(id).state, 'pending');
  assert.deepEqual(state.runs, []);
});

test('the owner\'s own chat answers only the card it directly replies to, once, with no time limit', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const card = await t.ask('demo.flip', { what: 'x' });
  const answer = (on: string) => t.call('cards.answer', { id: card, rev: t.card(card).rev, approved: true, on });
  // No reply: answers nothing.
  assert.match(await answer(chat(t, '好')), /不是直接回复这张卡/);
  // Replying to an ordinary message: settles no card.
  const note = await t.say('普通消息', { targets: [channels.mine!.id] });
  assert.match(await answer(chat(t, '可以', note.id)), /不是直接回复这张卡/);
  assert.equal(t.card(card).state, 'pending');
  // Replying to the card settles it once even hours later.
  const words = chat(t, '可以', card);
  const now = Date.now;
  try {
    Date.now = () => now() + 6 * 3_600_000;
    assert.match(await t.consent(words), /已按机主原话批准/);
  } finally {
    Date.now = now;
  }
  await t.outcome(card);
  assert.equal(t.card(card).answer?.evidence, words);
  assert.match(await t.consent(words), /已经答过了/);
  assert.deepEqual(state.runs, ['flip x']);
});
