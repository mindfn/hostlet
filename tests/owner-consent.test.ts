import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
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

async function consentHost() {
  state.runs = [];
  state.version = 1;
  const t = await testHost(undefined, [demo]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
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
  const say = async (content: string, place: { replyTo?: string; thread?: string; cardRev?: number; targets?: string[] } = {}) => {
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
  const words = (await t.say('可以', { replyTo: id, cardRev: t.card(id).rev })).id;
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
    body: JSON.stringify({ content: '可以', replyTo: id, cardRev: t.card(id).rev }),
  });
  const { message } = (await res.json()) as { message: { to: string[] } };
  assert.deepEqual(message.to, [t.ann.id]);
});

test('an operation on the current topic, with the topic filled by the host, settles on the owner\'s words', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const id = await t.ask('demo.label', { label: 'reviewed' });
  const words = (await t.say('好', { replyTo: id, cardRev: t.card(id).rev })).id;
  assert.match(await t.consent(words), /已按机主原话批准/);
  assert.equal((await t.outcome(id)).ok, true);
  assert.deepEqual(state.runs, ['label reviewed']);
});

test('only the owner\'s own reply to that card, at the version they saw, by its requester, counts', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const id = await t.ask('demo.flip', { what: 'a' });
  assert.match(await t.consent(id), /不是宿主核实过的机主原话/);
  const blind = (await t.say('好', { replyTo: id })).id;
  assert.match(await t.consent(blind), /当前版本/);
  const old = (await t.say('好', { replyTo: id, cardRev: t.card(id).rev - 1 })).id;
  assert.match(await t.consent(old), /当前版本/);
  const words = (await t.say('好', { replyTo: id, cardRev: t.card(id).rev })).id;
  assert.match(await t.consent(words, t.bob), /提请成员/);
  state.version = 2;
  assert.match(await t.consent(words), /对象已经变了/);
  assert.equal(t.card(id).state, 'pending');
  assert.deepEqual(state.runs, []);
});

test('words past the consent window are refused', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  t.config.set('settings', 'approval.consentWindow', 1);
  const id = await t.ask('demo.flip', { what: 'a' });
  const words = (await t.say('好', { replyTo: id, cardRev: t.card(id).rev })).id;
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
  const tryCard = async (id: string) => t.consent((await t.say('好', { replyTo: id, cardRev: t.card(id).rev })).id);
  const secretReply = String(await t.entry.say('demo.secret', {}, { member: t.ann, topicId: t.topic.id, why: 'test' }, { fill: [{ path: '/key', required: true }] }));
  const secret = t.cards.pending({ topicId: t.topic.id }).find((one) => secretReply.includes(one.id))!.id;
  assert.match(await tryCard(secret), /补填/);
  assert.match(await tryCard(await t.ask('demo.rules', {})), /审批规则只能由机主在卡上确认/);
  assert.match(await tryCard(await t.ask('demo.loose', { what: 'x' })), /没有可核对的对象快照/);
  const config = t.entry.ops().ops.find((one) => one.name === 'host.config_set')!;
  assert.match(config.consent!({ scope: 'settings', updates: { 'approval.rules': [] } } as never)!, /approval\.rules/);
  assert.equal(config.consent!({ scope: 'settings', updates: { 'a2a.recent': 5 } } as never), undefined);
  assert.deepEqual(state.runs, []);
});

test('the owner is told it was approved on their words, not that it ran, and a failure stays on the card', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  const id = await t.ask('demo.fail', { what: 'x' });
  await t.consent((await t.say('好', { replyTo: id, cardRev: t.card(id).rev })).id);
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
  const words = (await t.say('好', { replyTo: id, cardRev: t.card(id).rev })).id;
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
  await t.consent((await t.say('好', { replyTo: id, cardRev: t.card(id).rev })).id);
  assert.equal((await t.outcome(id)).ok, true);
  assert.equal((t.members.get(t.bob.id)!.options as { effort?: string }).effort, 'high');
  const changed = await t.ask('members.save', { id: '@bob', options: { effort: 'medium' } });
  t.members.save({ id: t.bob.id, options: { effort: 'newer' } });
  assert.match(await t.consent((await t.say('好', { replyTo: changed, cardRev: t.card(changed).rev })).id), /对象已经变了/);
  assert.equal((t.members.get(t.bob.id)!.options as { effort?: string }).effort, 'newer');
});

test('said first, proposed after: only the turn the words were delivered to, one card per item, and a retry continues the same list', async (suite) => {
  const t = await consentHost();
  suite.after(() => t.close());
  // Not delivered to Ann's turn: refused.
  const said = await t.say('把 a 和 b 都翻一下');
  const items = [{ name: 'demo.flip', args: { what: 'a' } }, { name: 'demo.flip', args: { what: 'b' } }];
  assert.match(await t.call('host.approval_propose', { items, why: '按原话', consent: said.id }), /不是投递给你这一轮的/);
  // Delivered to Ann and handed to her running turn.
  const handed = await t.say('把 c 和 d 都翻一下\n!slow 3000', { targets: [t.ann.id] });
  await until(() => t.a2a.live(t.topic.id).some((turn) => turn.memberId === t.ann.id && turn.dispatchedAt), 'Ann to be working on it');
  const list = [{ name: 'demo.flip', args: { what: 'c' } }, { name: 'demo.flip', args: { what: 'd' } }];
  const first = await t.call('host.approval_propose', { items: list, why: '按原话', consent: handed.id });
  assert.match(first, /已按原话批准.*已按原话批准/);
  const ids = first.match(/msg_[a-z0-9]+/g)!;
  assert.equal(ids.length, 2);
  for (const id of ids) await t.outcome(id);
  assert.deepEqual(state.runs.sort(), ['flip c', 'flip d']);
  const again = await t.call('host.approval_propose', { items: list, why: '按原话', consent: handed.id });
  assert.match(again, /不再重复/);
  assert.deepEqual(again.match(/msg_[a-z0-9]+/g), ids);
  assert.match(await t.call('host.approval_propose', { items: [list[0]!], why: 'x', consent: handed.id }), /另一份清单/);
  assert.equal(state.runs.length, 2);
});

test('the composer sends the card version the owner saw when choosing to reply, even if it changes before sending', async () => {
  const source = readFileSync(new URL('../console/app/pages.js', import.meta.url), 'utf8');
  const snippet = source.slice(source.indexOf('function hlReplyContext('), source.indexOf('function hlSaveComposerText('));
  for (const chosen of [true, false]) {
    const message = (rev: number) => ({ id: 'preview', parts: [{ type: 'card', rev }] });
    const topic = { id: 'demo', messages: [message(2)] };
    const draft = Promise.withResolvers<number>();
    const floor: { mid: string; reply?: object | null } = chosen ? { mid: 'preview', reply: { cardRev: 2 } } : { mid: 'preview' };
    let payload: Record<string, unknown> = {};
    const noop = () => {};
    const context = {
      HL: { topic }, HU: { floor }, HL_COMPOSE_INPUT: 'composer', HL_CONVERSATION: { id: 'chat' },
      document: { getElementById: noop }, hlDraftSlot: () => ({ edit: 2 }),
      hlTakeDirectories: (content: string) => ({ content, directories: [] }), hlSerializeTopicMarks: (s: string) => s, hlComposeBody: (s: string) => s,
      hlComposerPickerClose: noop, hlDropComposeRefs: noop, hlComposerLoad: noop, hlCancelDraftSave: noop,
      hlEffectiveMain: () => 'chat', hlWithSendLock: (_s: unknown, _k: unknown, fn: () => unknown) => fn(), hlDraftWrite: (_id: unknown, fn: () => unknown) => fn(),
      hlDraftRevision: () => draft.promise, hlFail: (e: unknown) => { throw e; },
      hlPartReplyContext: (m: { parts: { type: string; rev: number }[] }) => ({ cardRev: m.parts[0]!.rev }),
      hlFetch: async (_method: string, _url: string, body: Record<string, unknown>) => { payload = body; return {}; },
    };
    runInNewContext(snippet, context);
    const sent = (context as unknown as { hlComposerSend: (...args: unknown[]) => Promise<void> }).hlComposerSend(topic, floor, '', [], '可以');
    topic.messages = [message(3)];
    draft.resolve(42);
    await sent;
    assert.equal(payload.replyTo, 'preview');
    assert.equal(payload.cardRev, 2);
  }
});
