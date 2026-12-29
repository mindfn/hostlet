import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { cardText } from '../src/plugins/cards/index.ts';
import { object } from 'hostlet/sdk';
import type { Answered } from 'hostlet/sdk';
import type { Message, Sender } from '../src/core/types.ts';
import type { Card } from '../src/sdk/contracts.ts';
import { consumeCards, mention, pauseTurnInput, registerTestNotifier, runSessionMcp, testHost, until } from './helpers.ts';

type T = Awaited<ReturnType<typeof testHost>>;

function setup(t: T) {
  const a = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const cards = t.host.runtime.get('cards');
  // Nothing runs and no agent has anything left to read (a card that waits is the owner's to answer).
  const idle = () => t.a2a.live(topic.id).length === 0 && t.a2a.unread(topic.id).every((u) => u.memberId === 'owner');
  const card = (message: Message | undefined) => message!.parts[0] as Card;
  const lines = (id: string) => readFileSync(join(topic.dir, 'channel.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Message).filter((m) => m.id === id);
  const refused = (fn: () => unknown, status: number, words: RegExp) => assert.throws(fn, (error: Error & { status?: number }) => error.status === status && words.test(error.message));
  const requestApproval = () => cards.send({
    topicId: topic.id, from: { kind: 'system', id: 'tester' },
    card: { kind: 'approval', title: '改动设置', by: a.id, items: [{ title: '改一项' }] },
  });
  return { a, topic, cards, idle, card, lines, refused, requestApproval };
}

test('an approval card of a plugin: more is added while it waits, it is answered once and as it is now, and what was done is written on it', async () => {
  const t = await testHost();
  const { a, topic, cards, idle, card, lines, refused } = setup(t);
  const { sender: plugin } = await registerTestNotifier(t, 'tester');
  const got: Answered[] = [];
  const undo = consumeCards(t, 'tester', (answered) => {
    got.push(answered);
    cards.report(answered.message.id, { results: { 1: { ok: true, text: '加上了' }, 2: { ok: false, text: '找不到 Skill' } } });
    return { ok: false, text: '第 2 步失败' };
  });

  const sent = cards.send({ topicId: topic.id, from: plugin, card: { kind: 'approval.host', title: '改动宿主设置', by: a.id, body: '要接一个外部服务', items: [{ title: 'mcp.save', detail: '{"name":"x"}' }], approve: '批准并执行', data: { steps: [{ op: 'mcp.save' }] } } });
  assert.deepEqual([sent.to, sent.from, card(sent).state, card(sent).rev], [['owner'], plugin, 'pending', 0]);
  assert.equal(sent.content, '［审批卡 · 等批准］Ann 提请：改动宿主设置\n要接一个外部服务\n1. mcp.save\n   {"name":"x"}', 'its words are the card as it is');
  assert.deepEqual(cards.pending({ topicId: topic.id, from: plugin }).map((m) => m.id), [sent.id]);
  assert.deepEqual(t.inbox('owner').map((m) => m.messageId), [sent.id], 'it waits for the person it asks');

  const more = cards.update(sent.id, { items: [...card(sent).items!, { title: 'skills.switch' }] });
  assert.deepEqual([card(more).rev, card(more).items!.map((item) => item.id), more.seq], [1, ['1', '2'], sent.seq], 'the same message, one change further on');
  refused(() => cards.answer(sent.id, 'owner', { rev: 0, approved: true }), 409, /刚变了/);
  refused(() => cards.answer(sent.id, a.id, { rev: 1, approved: true }), 403, /问的不是你/);
  assert.throws(() => cards.answer(sent.id, 'owner', { rev: 1, picked: ['1'] }), /批准或不批准/);
  assert.equal(card(cards.get(sent.id)).state, 'pending', 'an answer that is refused leaves it waiting');

  const answered = cards.answer(sent.id, 'owner', { rev: 1, approved: true, text: '可以' });
  assert.deepEqual([card(answered).state, card(answered).answer?.approved, card(answered).answer?.by, card(answered).answer?.text], ['answered', true, 'owner', '可以']);
  refused(() => cards.answer(sent.id, 'owner', { rev: 2, approved: false }), 409, /已经答过了/);
  assert.throws(() => cards.update(sent.id, { title: '别的' }), /改不了/);
  await until(() => !!card(cards.get(sent.id)).outcome, 'the handler to be done');
  assert.deepEqual([got.length, got[0]!.answer.approved, got[0]!.answer.by, got[0]!.card.data, got[0]!.card.items!.length], [1, true, 'owner', { steps: [{ op: 'mcp.save' }] }, 2], 'the plugin is called with the answer and its own data');
  const now = cards.get(sent.id)!;
  assert.deepEqual([card(now).items!.map((item) => item.result), card(now).outcome], [
    [{ ok: true, text: '加上了' }, { ok: false, text: '找不到 Skill' }], { ok: false, text: '第 2 步失败' },
  ]);
  assert.equal(now.content, [
    '［审批卡 · 已同意］Ann 提请：改动宿主设置',
    '要接一个外部服务',
    '1. mcp.save',
    '   {"name":"x"}',
    '2. skills.switch',
    `${t.members.owner().name}：已同意。可以`,
    '执行：失败：第 2 步失败',
    '   1. mcp.save → 已完成：加上了',
    '   2. skills.switch → 失败：找不到 Skill',
  ].join('\n'));

  assert.deepEqual([now.seq, now.to], [sent.seq, ['owner', a.id]], 'the outcome and the delivery are on the same revision');
  assert.deepEqual(lines(sent.id).map((m) => (m.parts[0] as Card).rev), [0, 1, 2, 3, 4], 'and the channel file has every state it went through');
  assert.deepEqual([cards.pending().length, t.inbox('owner').length], [0, 0], 'answered: it waits for nobody');

  await until(() => t.messages.page(topic.id).length === 2 && idle(), 'ann to read the card and reply');
  const [original, reply] = t.messages.page(topic.id);
  assert.deepEqual([original!.id, reply!.from.id, reply!.replyTo, reply!.read], [sent.id, a.id, sent.id, [sent.id]], 'the requester replies to the original card');
  const turns = t.a2a.turns(topic.id);
  assert.deepEqual(turns.map((turn) => turn.replyId), [reply!.id]);
  assert.match(t.turnInput(turns[0]), new RegExp(`① tester 的卡片有了答复，${t.members.owner().name} 作答（${sent.id}） · replyTo=${sent.id}\\n`), 'the requester is told whose card was answered and by whom');
  assert.ok(t.turnInput(turns[0]).includes(now.content), 'the requester sees the same order in the delivered text');

  // A card whose sender is not there now cannot be answered: nobody would act on the answer.
  undo();
  const orphan = cards.send({ topicId: topic.id, from: plugin, card: { kind: 'approval', title: '再来一次', items: [{ title: '一件事' }] } });
  refused(() => cards.answer(orphan.id, 'owner', { rev: 0, approved: true }), 409, /没在运行/);
  assert.equal(card(cards.get(orphan.id)).state, 'pending');
  const closed = cards.close(orphan.id, '不用了');
  assert.deepEqual([card(closed).state, cards.pending().length], ['closed', 0]);
  assert.match(closed.content, /^［审批卡 · 已撤回］再来一次\n1\. 一件事\n已撤回：不用了$/);
  refused(() => cards.answer(orphan.id, 'owner', { rev: 1, approved: true }), 409, /已经关了/);
  await t.close();
});

test('an approval operation without a summary opens its exact JSON payload by default', async () => {
  const t = await testHost(undefined, [{
    name: 'no-summary',
    start(ctx) {
      const entry = ctx.get('entry');
      ctx.effect(entry.group('no_summary', '没有摘要的测试操作'));
      ctx.effect(entry.op({
        name: 'no_summary.run', about: '没有 approval 摘要的测试操作',
        input: object({ value: { type: 'string' } }, ['value']),
        http: ['POST', '/api/no-summary/run'], agent: 'approve',
        run({ value }) { return { value }; },
      }));
    },
  }]);
  const a = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'no-summary' });
  const cards = t.host.runtime.get('cards');
  const receipt = await t.host.runtime.get('entry').invoke('no_summary.run', { value: 'keep-visible' },
    { member: a, topicId: topic.id, why: '核对参数' });
  assert.match(String(receipt), /审批/);
  const card = cards.get(cards.pending()[0]!.id)!.parts[0];
  assert.ok(card?.type === 'card');
  assert.deepEqual(card.items?.[0]?.code, {
    label: '操作参数（JSON）', text: JSON.stringify({ value: 'keep-visible' }, null, 2), open: true,
  });
  await t.close();
});

test('only the requester can withdraw a pending approval or choice, keeping the source message', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const { a, topic, cards, card, refused } = setup(t);
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const entry = t.host.runtime.get('entry');
  const caller = { member: a, topicId: topic.id };
  const propose = () => entry.invoke('members.prompt_set', { edit: 'persona', member: '@pat', text: 'A new persona' }, { ...caller, why: 'Test withdrawal' });
  const withdraw = (args: { id: string; note?: string }, member = a) => entry.invoke('cards.withdraw', args, { ...caller, member });

  const receipt = await propose();
  const [approval] = cards.pending();
  assert.match(String(receipt), /先用 host_invoke 调 cards\.withdraw 撤回旧卡/);
  await propose();
  const replacement = cards.pending().find((m) => m.id !== approval!.id)!;
  const choice = cards.send({
    topicId: topic.id,
    from: { kind: 'member', id: a.id },
    card: { kind: 'choice', title: '选一个', options: [{ label: '第一个' }], by: pat.id },
  });
  await assert.rejects(entry.invoke('cards.withdraw', { id: approval!.id }), { status: 403 });

  for (const [source, note] of [[approval!, '改提新版'], [choice, '换一组做法']] as const) {
    assert.ok(t.inbox('owner').some((m) => m.messageId === source.id));
    await assert.rejects(withdraw({ id: source.id }, pat), { status: 403 });
    assert.equal(card(cards.get(source.id)).rev, 0);

    await withdraw({ id: source.id, note });
    const current = t.messages.get(source.id)!;
    assert.deepEqual([current.id, current.seq, current.thread], [source.id, source.seq, source.thread]);
    assert.deepEqual(card(current), { ...source.parts[0], state: 'closed', rev: 1, note, closeReason: 'withdrawn' });
    assert.ok(current.content.includes(`已撤回：${note}`));
  }
  refused(() => cards.answer(approval!.id, 'owner', { rev: 0, approved: true }), 409, /已经关了/);
  refused(() => cards.answer(choice.id, 'owner', { rev: 0, picked: ['1'] }), 409, /已经关了/);
  await assert.rejects(withdraw({ id: approval!.id }), { status: 409 });
  assert.deepEqual(cards.pending().map((m) => m.id), [replacement.id]);
  assert.deepEqual(t.inbox('owner').map((m) => m.messageId), [replacement.id]);
  assert.deepEqual(t.a2a.turns(topic.id), []);
  assert.equal(existsSync(join(t.home, 'prompts', 'pat.md')), false);

  cards.answer(replacement.id, 'owner', { rev: 0, approved: false });
  await assert.rejects(withdraw({ id: replacement.id }), { status: 409 });
});

test('disabling cards retires active permissions and leaves the channel and ordinary tools readable', async () => {
  const t = await testHost();
  const { a, topic, cards, idle, card } = setup(t);
  const runtime = t.host.runtime;
  const choice = cards.send({
    topicId: topic.id, from: { kind: 'member', id: a.id },
    card: { kind: 'choice', title: '还看得见的选择', options: [{ label: '甲' }] },
  });
  cards.answer(choice.id, 'owner', { rev: 0, picked: ['1'] });
  await until(() => idle() && t.messages.page(topic.id).length === 2, 'the choice to be handed back');
  t.config.set('settings', 'a2a.autoAllow', false);
  t.say(topic.id, `${mention('ann')} please ask\n!ask`);
  await until(() => cards.pending({ topicId: topic.id }).length === 1, 'the live permission to be persisted');
  const [permission] = cards.pending({ topicId: topic.id });

  await runtime.disable('cards');
  assert.equal(runtime.has('cards'), false);
  assert.equal(runtime.has('tools'), true);
  assert.equal(runtime.get('tools').servers().flatMap((server) => server.tools).some((tool) => tool.name === 'ask_choice'), false);
  assert.equal((await fetch(`${t.host.url}/api/cards`)).status, 404);
  const history = await (await fetch(`${t.host.url}/api/topics/${topic.id}/messages`)).json() as Message[];
  assert.equal(card(history.find((m) => m.id === choice.id)).state, 'answered');
  assert.equal(card(history.find((m) => m.id === permission!.id)).state, 'closed');
  assert.equal(t.a2a.live(topic.id).length, 0);
  const note = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '普通消息', targets: [] }).message;
  assert.equal(t.messages.get(note.id)?.content, '普通消息');
  assert.ok(t.instances.adapters().some((adapter) => adapter.name === 'echo'));
  t.say(topic.id, `${mention('ann')} ask again\n!ask`);
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'canceled' && idle(), 'a request without a presenter to stop');
  const unattended = t.messages.get(t.a2a.turns(topic.id)[0]!.replyId)!;
  assert.deepEqual(unattended.parts, []);

  await runtime.enable('cards');
  assert.equal(runtime.get('tools').servers().flatMap((server) => server.tools).some((tool) => tool.name === 'ask_choice'), true);
  assert.deepEqual(runtime.get('cards').pending(), []);
  await t.close();
});

test('an approval card stores its nonempty facts and writes them and the exact code in the message', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const { a, topic, cards, card } = setup(t);
  const from = { kind: 'system' as const, id: 'tester' };
  const reason = { label: '理由', value: '更新本地插件' };
  const risk = { label: '风险', value: '覆盖已有代码', tone: 'warn' as const };
  const code = { label: '操作参数（JSON）', text: '{\n  "path": "  original  "\n}' };
  const sent = cards.send({
    topicId: topic.id, from,
    card: {
      kind: 'approval', title: '安装插件', items: [
        { title: '安装', fields: [reason, { label: ' ', value: '无标题' }, risk, { label: '影响', value: '\n' }], code },
        { title: '核对', detail: '保留说明', fields: [], code: { label: '空', text: ' ' } },
      ],
    },
  });
  assert.deepEqual(card(sent).items, [
    { id: '1', title: '安装', fields: [reason, risk], code },
    { id: '2', title: '核对', detail: '保留说明' },
  ]);
  assert.equal(sent.content, [
    '［审批卡 · 等批准］安装插件',
    '1. 安装',
    '   - 理由：更新本地插件',
    '   - 风险：覆盖已有代码',
    '   操作参数（JSON）',
    '   ```',
    '   {',
    '     "path": "  original  "',
    '   }',
    '   ```',
    '2. 核对',
    '   保留说明',
  ].join('\n'));

  const single = cards.send({
    topicId: topic.id, from,
    card: {
      kind: 'approval', title: '修改配置', by: a.id,
      items: [{ fields: [{ label: '理由', value: '调整开关' }, { label: '目标', value: '宿主设置' }] }],
    },
  });
  assert.equal(card(single).items![0]!.title, undefined);
  assert.equal(single.content, [
    '［审批卡 · 等批准］Ann 提请：修改配置',
    '- 理由：调整开关',
    '- 目标：宿主设置',
  ].join('\n'));
  assert.throws(() => cards.send({ topicId: topic.id, from, card: { kind: 'approval', title: '空项', items: [{}] } }), /内容/);
  assert.throws(() => cards.send({ topicId: topic.id, from, card: { kind: 'approval', title: '多步缺标题', items: [{ title: '第一步' }, { fields: [{ label: '目标', value: 'x' }] }] } }), /每一项都要有一句话/);
});

test('a choice card of a member: what can be answered follows the card, and the answered card goes back to the member as the same message', async () => {
  const t = await testHost();
  const { a, topic, cards, idle, card, refused } = setup(t);
  const ann = { kind: 'member' as const, id: a.id };
  assert.throws(() => cards.send({ topicId: topic.id, from: ann, card: { kind: 'form', title: 'x' } }), /类型/);
  assert.throws(() => cards.send({ topicId: topic.id, from: ann, card: { kind: 'choice', title: 'x', options: [] } }), /选项不能是空的/);
  assert.throws(() => cards.send({ topicId: topic.id, from: ann, card: { kind: 'choice', title: 'x', options: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] } }), /id 一样/);
  assert.throws(() => cards.send({ topicId: topic.id, from: ann, to: [a.id], card: { kind: 'choice', title: 'x', options: [{ label: 'A' }] } }), /发给人的/);

  const one = cards.send({ topicId: topic.id, from: ann, card: { kind: 'choice', title: '部署到哪个环境？', options: [{ id: 'pre', label: '预发', detail: '先跑一天' }, { id: 'prod', label: '生产' }], other: false } });
  assert.equal(one.content, '［选项卡 · 单选 · 等答复］部署到哪个环境？\n1. 预发\n   先跑一天\n2. 生产');
  assert.throws(() => cards.answer(one.id, 'owner', { rev: 0, picked: ['pre', 'prod'] }), /只能选一个/);
  assert.throws(() => cards.answer(one.id, 'owner', { rev: 0, picked: ['nope'] }), /没有这个选项/);
  assert.throws(() => cards.answer(one.id, 'owner', { rev: 0, text: '都不要' }), /只能在选项里选/);
  assert.throws(() => cards.answer(one.id, 'owner', { rev: 0 }), /还没有选/);
  assert.throws(() => cards.answer(one.id, 'owner', { rev: 0, approved: true }), /选了哪几个/);
  await until(idle, 'nothing to start');
  assert.equal(t.a2a.turns(topic.id).length, 0, 'a card that waits wakes nobody');

  const answered = cards.answer(one.id, 'owner', { rev: 0, picked: ['pre'] });
  assert.deepEqual([card(answered).state, card(answered).answer?.picked, answered.to, answered.seq], ['answered', ['pre'], ['owner', a.id], one.seq], 'the card is handed to the member that sent it');
  await until(() => t.messages.page(topic.id).length === 2 && idle(), 'ann to read the answer and reply');
  const [first, reply] = t.messages.page(topic.id);
  assert.deepEqual([first!.id, first!.from.id, reply!.from.id, reply!.replyTo, reply!.read], [one.id, a.id, a.id, one.id, [one.id]], 'no message was said for the person: the member\'s reply answers the card itself');
  assert.match(t.turnInput(t.a2a.turns(topic.id)[0]), new RegExp(`① 你发的卡片有了答复，${t.members.owner().name} 作答（${one.id}） · replyTo=${one.id}\\n［选项卡 · 单选 · 已答］部署到哪个环境？\\n1\\. 预发\\n   先跑一天\\n2\\. 生产\\n${t.members.owner().name}：选了「预发」`), 'the turn was given the card with its answer');
  assert.deepEqual(t.inbox('owner'), [], 'and the person has nothing left to read of it');

  // More than one, and words of one's own: beside what is picked, or instead of it.
  const many = cards.send({ topicId: topic.id, from: ann, card: { kind: 'choice', title: '要哪些？', options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }], multi: true } });
  assert.match(many.content, /^［选项卡 · 多选 · 等答复］要哪些？\n1\. A\n2\. B\n3\. C\n（也可以自己写）$/);
  const picked = cards.answer(many.id, 'owner', { rev: 0, picked: ['1', '3', '1'], text: ' B 以后再说 ' });
  assert.deepEqual([card(picked).answer?.picked, card(picked).answer?.text], [['1', '3'], 'B 以后再说']);
  assert.match(picked.content, /：选了「A」「C」。补充：B 以后再说$/);
  await until(() => t.messages.page(topic.id).length === 4 && idle(), 'ann to reply');
  const own = cards.send({ topicId: topic.id, from: ann, card: { kind: 'choice', title: '用哪个？', options: [{ label: 'A' }] } });
  const written = cards.answer(own.id, 'owner', { rev: 0, text: '都不用，先放着' });
  assert.deepEqual([card(written).answer?.picked, card(written).answer?.text], [[], '都不用，先放着']);
  assert.match(written.content, /：都不用，先放着$/);
  await until(() => t.messages.page(topic.id).length === 6 && idle(), 'ann to reply');
  assert.deepEqual(t.messages.page(topic.id).map((m) => m.from.id), [a.id, a.id, a.id, a.id, a.id, a.id], 'three cards and three replies: nothing was said in the person\'s name');

  // Replying to a waiting card in words is answering it with those words: the reply is the person's own message
  // and wakes the member; the card takes the answer down and is not handed over a second time.
  const owner = { kind: 'member' as const, id: 'owner' };
  const strict = cards.send({ topicId: topic.id, from: ann, card: { kind: 'choice', title: '只能二选一', options: [{ label: 'A' }, { label: 'B' }], other: false } });
  const open = cards.send({ topicId: topic.id, from: ann, card: { kind: 'choice', title: '用哪个库？', options: [{ label: 'A' }, { label: 'B' }] } });
  t.a2a.send({ topicId: topic.id, from: owner, content: '为什么只有两个？', replyTo: strict.id });
  const said = t.a2a.send({ topicId: topic.id, from: owner, content: '都不用，自己写一个小的', replyTo: open.id });
  assert.deepEqual([said.targets, said.message.thread], [[a.id], open.id]);
  assert.deepEqual([card(cards.get(open.id)).state, card(cards.get(open.id)).answer, cards.get(open.id)!.to], ['answered', { by: 'owner', at: said.message.createdAt, picked: [], text: '都不用，自己写一个小的' }, ['owner']]);
  assert.equal(card(cards.get(strict.id)).state, 'pending', 'a card that takes no words of one\'s own still waits: the reply was only a remark');
  await until(idle, 'ann to reply to both');
  assert.deepEqual(cards.pending().map((m) => m.id), [strict.id]);
  await t.close();
});

test('ask_choice follows its floor turn by default and allows replyTo null/empty to land on main line with source floor link', async (test) => {
  const t = await testHost();
  const { a, topic, cards, idle, card } = setup(t);
  // The tool, called as the member's client would: at the address and with the headers the host hands over.
  const servers = await runSessionMcp(t.host.runtime, { topicId: topic.id, member: t.members.get(a.id)! });
  const { url, headers } = servers.find((s) => s.name === 'hostlet')!;
  const tool = async (name: string, args: unknown) => {
    const res = await fetch(url!, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const { result } = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
    return { text: result.content[0]!.text, isError: result.isError === true };
  };
  assert.deepEqual(await tool('ask_choice', { title: '用哪个？', options: [] }), { text: '选项不能是空的', isError: true });
  const resume = pauseTurnInput(t);
  test.after(resume);
  const root = t.say(topic.id, `${mention('ann')} 选个做法\n!say NO_REPLY`).message;
  const sent = await tool('ask_choice', { title: '用哪个？', body: '两个都能用', options: [{ label: 'A', detail: '快' }, { label: 'B' }], multi: true });
  const [message] = cards.pending({ topicId: topic.id });
  assert.deepEqual([sent.isError, sent.text], [false, `卡发出去了（${message!.id}）。答了之后这张卡会带着答复交回给你，不用等。`]);
  assert.deepEqual([message!.from, message!.to, card(message).kind, card(message).multi, card(message).options], [{ kind: 'member', id: a.id }, ['owner'], 'choice', true, [{ label: 'A', detail: '快', id: '1' }, { label: 'B', id: '2' }]]);
  assert.deepEqual([message!.thread, message!.replyTo, message!.threadable], [root.id, root.id, true]);
  // Explicit replyTo: null forces main line and keeps a source-floor capsule.
  const mainSent = await tool('ask_choice', { title: '另一个主线决定', options: [{ label: 'X' }, { label: 'Y' }], replyTo: null });
  assert.equal(mainSent.isError, false);
  const mainCard = cards.pending({ topicId: topic.id }).find((m) => m.id !== message!.id)!;
  assert.deepEqual([mainCard.thread, mainCard.replyTo, mainCard.threadable], [null, null, true]);
  assert.deepEqual(mainCard.parts[1], {
    type: 'reference', dir: 'in', address: `chat-${topic.id}/${root.id}`, title: '@ann 选个做法 !say N…',
  });
  cards.close(mainCard.id, '清理主线测试卡');
  resume();
  await until(idle, 'the originating turn to finish');
  cards.answer(message!.id, 'owner', { rev: 0, picked: ['2'] });
  await until(() => t.messages.page(topic.id).length === 4 && idle(), 'ann to read the answer');
  const reply = t.messages.page(topic.id).at(-1)!;
  assert.deepEqual([reply.thread, reply.replyTo], [root.id, message!.id]);
  await t.close();
});

test('a card that an agent sent deep in a relay is no deeper once a person has answered it', async () => {
  const t = await testHost();
  const { a, topic, cards, idle } = setup(t);
  t.config.set('settings', 'a2a.maxDepth', 1);
  const b = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const ann = { kind: 'member' as const, id: a.id };
  // Ann is at work in a turn that Bob's hand-over started: what she says now is past the limit for waking an agent.
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: b.id }, content: '@ann 看一下\n!slow 30' });
  await until(() => t.a2a.live(topic.id).some((turn) => turn.memberId === a.id), 'ann to start');
  assert.throws(() => t.a2a.send({ topicId: topic.id, from: ann, content: '@bob 你来', fromTopic: topic.id }), /接力深度/);
  const sent = cards.send({ topicId: topic.id, from: ann, card: { kind: 'choice', title: '继续吗？', body: '!slow 30', options: [{ label: '继续' }] } });
  await until(idle, 'ann to finish');
  cards.answer(sent.id, 'owner', { rev: 0, picked: ['1'] });
  await until(() => t.a2a.live(topic.id).some((turn) => turn.memberId === a.id), 'ann to be woken by the answer');
  assert.equal(t.a2a.live(topic.id)[0]!.depth, 0, 'the answer is a person\'s: the turn it wakes starts from nothing');
  assert.doesNotThrow(() => t.a2a.send({ topicId: topic.id, from: ann, content: '@bob 接着做', fromTopic: topic.id }));
  await until(idle, 'both to finish');
  await t.close();
});

test('cards over HTTP, as the console asks; and the index made again from the channel files holds each card as it is now', async () => {
  const t = await testHost();
  const { a, topic, cards, card, idle } = setup(t);
  consumeCards(t, 'tester', () => undefined);
  const sent = cards.send({ topicId: topic.id, from: { kind: 'system', id: 'tester' }, card: { kind: 'approval', title: '加一个成员', by: a.id, items: [{ title: 'members.save' }] } });
  const other = cards.send({ topicId: t.topics.create({ title: 'u' }).id, from: { kind: 'system', id: 'tester' }, card: { kind: 'choice', title: '选一个', options: [{ label: 'A' }] } });
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${t.host.url}${path}`, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: (await res.json()) as any };
  };
  assert.deepEqual((await api('GET', '/api/cards')).body.map((m: Message) => m.id), [sent.id, other.id], 'what waits for the owner, in any topic');
  assert.deepEqual((await api('GET', `/api/cards?topicId=${topic.id}`)).body.map((m: Message) => m.id), [sent.id]);
  assert.deepEqual([(await api('POST', `/api/cards/${sent.id}/answer`, { approved: true })).status, (await api('POST', `/api/cards/${sent.id}/answer`, { rev: 0, approved: 'yes' })).status], [400, 400], 'the arguments are checked against the declaration');
  assert.equal((await api('POST', '/api/cards/msg_none/answer', { rev: 0, approved: true })).status, 404);
  const answered = await api('POST', `/api/cards/${sent.id}/answer`, { rev: 0, approved: false, text: '先不加' });
  assert.deepEqual([answered.status, answered.body.parts[0].state, answered.body.parts[0].answer.approved], [200, 'answered', false]);
  const again = await api('POST', `/api/cards/${sent.id}/answer`, { rev: 1, approved: true });
  assert.deepEqual([again.status, again.body.error], [409, '这张卡已经答过了']);
  assert.deepEqual((await api('GET', '/api/cards')).body.map((m: Message) => m.id), [other.id]);
  // An option's picture is a file in the card's topic folder, and only one that is inside it.
  const photoTopic = t.topics.get(other.topicId)!;
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
  const options = ['files', 'attachments', 'tmp'].map((zone) => {
    mkdirSync(join(photoTopic.dir, zone), { recursive: true });
    const image = zone + '/a.svg';
    writeFileSync(join(photoTopic.dir, image), svg);
    return { label: zone, image };
  });
  const pictured = cards.send({ topicId: other.topicId, from: { kind: 'system', id: 'tester' },
    card: { kind: 'choice', title: '哪张？', options: [...options, { label: 'Outside', image: '../../settings.json' }, { label: 'No image' }] } });
  const image = (option: string) => fetch(`${t.host.url}/api/cards/${pictured.id}/image/${option}`);
  for (const option of ['1', '2', '3']) {
    const shown = await image(option);
    assert.deepEqual([shown.status, shown.headers.get('content-type'), await shown.text()], [200, 'image/svg+xml', svg]);
  }
  assert.deepEqual([(await image('4')).status, (await image('5')).status, (await image('9')).status], [404, 404, 404], 'a file outside the topic\'s folder is not sent, nor one that is not there');
  cards.close(pictured.id);
  await until(() => t.messages.page(topic.id).length === 2 && idle(), 'ann to read the rejection and reply');
  const reply = t.messages.page(topic.id).at(-1)!;
  assert.deepEqual([reply.from.id, reply.replyTo, reply.read], [a.id, sent.id, [sent.id]]);
  await t.close(true);

  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(t.home, 'hostlet.db'));
  db.exec('DROP TABLE messages; CREATE TABLE messages (id TEXT PRIMARY KEY, old_shape TEXT)');
  db.close();
  const next = await testHost(t.home);
  const rebuilt = next.host.runtime.get('cards');
  assert.deepEqual(next.messages.page(topic.id).map((m) => m.id), [sent.id, reply.id], 'the original card and one reply survive the rebuild');
  assert.deepEqual(rebuilt.get(sent.id)!.to, ['owner', a.id]);
  assert.deepEqual([card(rebuilt.get(sent.id)).state, card(rebuilt.get(sent.id)).answer?.text, rebuilt.get(sent.id)!.content.split('\n').at(-1)], ['answered', '先不加', `${next.members.owner().name}：已拒绝。先不加`]);
  assert.match(rebuilt.get(sent.id)!.content, /^［审批卡 · 已拒绝］/);
  assert.deepEqual(rebuilt.pending().map((m) => m.id), [other.id]);
  await next.close();
});

test('a plugin card reported during its handler goes back to the requester once the handler finishes', async () => {
  const t = await testHost();
  const { a, topic, cards, idle, card, requestApproval } = setup(t);
  const finish = Promise.withResolvers<void>();
  const result = { ok: true, text: '已改设置' };
  consumeCards(t, 'tester', async ({ message }) => {
    cards.report(message.id, { results: { 1: result }, outcome: result });
    await finish.promise;
  });

  const sent = requestApproval();
  cards.answer(sent.id, 'owner', { rev: 0, approved: true });
  await until(() => !!card(cards.get(sent.id)).outcome, 'the plugin to report its result');
  assert.deepEqual(cards.get(sent.id)!.to, ['owner']);
  assert.deepEqual(t.a2a.turns(topic.id), []);
  finish.resolve();

  await until(() => t.messages.page(topic.id).length === 2 && idle(), 'ann to read the result and reply');
  const [original, reply] = t.messages.page(topic.id);
  assert.deepEqual([original!.id, original!.to, card(original).items![0]!.result, card(original).outcome], [sent.id, ['owner', a.id], result, result]);
  const expected = [
    '［审批卡 · 已同意］Ann 提请：改动设置',
    '1. 改一项',
    `${t.members.owner().name}：已同意`,
    '执行：已完成：已改设置',
  ].join('\n');
  assert.equal(original!.content, expected);
  assert.equal(cardText({ ...card(original), outcome: undefined }, (id) => t.members.get(id)!.name), expected, 'a single step result also serves as the execution summary');
  assert.deepEqual([reply!.from.id, reply!.replyTo, reply!.read], [a.id, sent.id, [sent.id]]);
  const turns = t.a2a.turns(topic.id);
  assert.deepEqual(turns.map((turn) => turn.replyId), [reply!.id]);
  assert.ok(t.turnInput(turns[0]).includes(expected));
  await t.close();
});

test('a throwing plugin handler writes its failure and hands the card back to the requester', async () => {
  const t = await testHost();
  const { a, topic, cards, idle, card, lines, requestApproval } = setup(t);
  consumeCards(t, 'tester', async () => {
    throw new Error('改动失败');
  });

  const sent = requestApproval();
  cards.answer(sent.id, 'owner', { rev: 0, approved: true });
  await until(() => t.messages.page(topic.id).length === 2 && idle(), 'ann to read the failure and reply');
  const [original, reply] = t.messages.page(topic.id);
  assert.deepEqual([original!.id, original!.to, card(original).outcome], [sent.id, ['owner', a.id], { ok: false, text: '改动失败' }]);
  assert.deepEqual([reply!.from.id, reply!.replyTo, reply!.read], [a.id, sent.id, [sent.id]]);
  assert.deepEqual(lines(sent.id).map((m) => card(m).rev), [0, 1, 2]);
  const turns = t.a2a.turns(topic.id);
  assert.deepEqual(turns.map((turn) => turn.replyId), [reply!.id]);
  assert.match(t.turnInput(turns[0]), /已同意\n执行：失败：改动失败/);
  await t.close();
});

test('a handler that already told the requester can write its final outcome without waking them again', async () => {
  const t = await testHost();
  const { a, topic, cards, idle, card, requestApproval } = setup(t);
  const finish = Promise.withResolvers<void>();
  const outcome = { ok: true, text: '执行完了' };
  consumeCards(t, 'tester', async ({ message }) => {
    cards.report(message.id, { tell: [a.id] });
    await finish.promise;
    return outcome;
  });

  const sent = requestApproval();
  cards.answer(sent.id, 'owner', { rev: 0, approved: true });
  await until(() => t.messages.page(topic.id).length === 2 && idle(), 'ann to finish the first turn');
  const reply = t.messages.page(topic.id).at(-1)!;
  finish.resolve();
  await until(() => !!card(cards.get(sent.id)).outcome && idle(), 'the final outcome to be written');

  const latest = cards.get(sent.id)!;
  assert.deepEqual([latest.to, card(latest).rev, card(latest).outcome], [['owner', a.id], 3, outcome]);
  assert.deepEqual(t.a2a.turns(topic.id).map((turn) => turn.replyId), [reply.id]);
  assert.deepEqual(t.messages.page(topic.id).map((m) => m.id), [sent.id, reply.id]);
  await t.close();
});

for (const state of ['disabled', 'removed'] as const) {
  test(`a rejected plugin card stays on its answer revision when the requester is ${state}`, async () => {
    const t = await testHost();
    const { a, topic, cards, card, lines, requestApproval } = setup(t);
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    consumeCards(t, 'tester', () => {
      entered.resolve();
      return finish.promise;
    });

    const sent = requestApproval();
    cards.answer(sent.id, 'owner', { rev: 0, approved: false });
    await entered.promise;
    if (state === 'disabled') t.members.save({ ...a, enabled: false });
    else t.members.remove(a.id);
    finish.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));

    const latest = cards.get(sent.id)!;
    assert.deepEqual([latest.to, card(latest).rev, card(latest).answer?.approved], [['owner'], 1, false]);
    assert.deepEqual(lines(sent.id).map((m) => card(m).rev), [0, 1]);
    assert.deepEqual(t.a2a.turns(topic.id), []);
    assert.deepEqual(t.a2a.unread(topic.id), []);
    await t.close();
  });
}

test('cards pushes per-connection snapshots on push.connected, clears on disable, restores on enable, and stays silent while disabled', async (ctx) => {
  const t = await testHost();
  const controller = new AbortController();
  ctx.after(() => controller.abort());
  ctx.after(() => t.close());
  const { topic, cards } = setup(t);
  const { url, runtime } = t.host;
  const push = runtime.get('push');
  const pending = cards.send({
    topicId: topic.id, from: { kind: 'system', id: 'tester' },
    card: { kind: 'choice', title: 'SSE 快照卡', options: [{ label: '甲' }] },
  });

  const connect = async () => {
    const response = await fetch(url + '/api/events', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) });
    assert.ok(response.ok);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let received = '';
    return async (): Promise<Message[] | null> => {
      for (;;) {
        const match = /event: (cards|test\.barrier)\ndata: (.+)\n\n/.exec(received);
        if (match) {
          received = received.slice(match.index + match[0].length);
          const data = JSON.parse(match[2]!);
          if (match[1] === 'test.barrier') return data;
          assert.equal(data.op, 'replace', 'the cards come pushed whole, as a collection');
          return data.items;
        }
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        received += chunk.value;
      }
    };
  };

  const first = await connect();
  assert.deepEqual((await first())?.map((m) => m.id), [pending.id]);

  const second = await connect();
  assert.deepEqual((await second())?.map((m) => m.id), [pending.id]);
  push.send('test.barrier', null);
  assert.equal(await first(), null, 'a new connection does not broadcast its cards snapshot to existing consoles');
  assert.equal(await second(), null);

  await runtime.disable('cards');
  assert.deepEqual(await first(), []);
  assert.deepEqual(await second(), []);

  const whileDisabled = await connect();
  push.send('test.barrier', null);
  assert.equal(await whileDisabled(), null, 'a console connecting while cards is disabled receives no cards push');
  assert.equal(await first(), null);
  assert.equal(await second(), null);

  await runtime.enable('cards');
  assert.deepEqual((await first())?.map((m) => m.id), [pending.id]);
  assert.deepEqual((await second())?.map((m) => m.id), [pending.id]);
  assert.deepEqual((await whileDisabled())?.map((m) => m.id), [pending.id]);
});

test('host_invoke approval cards follow their floor turn by default and allow replyTo null to land on main line', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const { a, topic, cards, idle } = setup(t);
  const servers = await runSessionMcp(t.host.runtime, { topicId: topic.id, member: t.members.get(a.id)! });
  const { url, headers } = servers.find((s) => s.name === 'hostlet')!;
  const tool = async (name: string, args: unknown) => {
    const res = await fetch(url!, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const { result } = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
    return { text: result.content[0]!.text, isError: result.isError === true };
  };
  const resume = pauseTurnInput(t);
  ctx.after(resume);
  const root = t.say(topic.id, `${mention('ann')} 申请修改配置\n!say NO_REPLY`).message;
  const inFloor = await tool('host_invoke', {
    name: 'host.config_set', args: { scope: 'settings', updates: { 'a2a.maxDepth': '5' } }, why: '调整接力上限',
  });
  assert.equal(inFloor.isError, false, inFloor.text);
  const floorCard = cards.pending({ topicId: topic.id })[0]!;
  assert.deepEqual([floorCard.thread, floorCard.threadable], [root.id, true]);

  const onMain = await tool('host_invoke', {
    name: 'host.config_set', args: { scope: 'settings', updates: { 'a2a.maxDepth': '6' } }, why: '另一件事改配置', replyTo: null,
  });
  assert.equal(onMain.isError, false, onMain.text);
  const mainCard = cards.pending({ topicId: topic.id }).find((m) => m.id !== floorCard.id)!;
  assert.deepEqual([mainCard.thread, mainCard.threadable], [null, true]);
  assert.ok(mainCard.parts.some((part) => part.type === 'reference' && part.dir === 'in' && part.address === `chat-${topic.id}/${root.id}`));
  resume();
  await until(idle, 'turn to finish');
});

test('the waiting cards are pushed again whenever one is sent, answered or deleted, once per tick', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const { a, topic, cards } = setup(t);
  const pushed: string[][] = [];
  t.watchPush('cards', (change) => pushed.push((change as { items: Message[] }).items.map((m) => m.id)));
  const choice = (title: string) => cards.send({ topicId: topic.id, from: { kind: 'member', id: a.id }, card: { kind: 'choice', title, options: [{ label: '甲' }] } });
  const first = choice('一');
  const second = choice('二');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(pushed, [[first.id, second.id]], 'two cards sent in one tick go out once');
  cards.answer(first.id, 'owner', { rev: 0, picked: ['1'] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(pushed.at(-1), [second.id]);
  const plain = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '无关的话' });
  t.messages.remove(plain.id, 'owner');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(pushed.length, 2, 'deleting a message that moves no card pushes nothing');
  t.messages.remove(second.id, 'owner');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(pushed, [[first.id, second.id], [second.id], []]);
});

test('immediately opened quorum card delivers its own id and rev in the invited signer turn input', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const { a, topic, cards, idle } = setup(t);
  const { sender: plugin } = await registerTestNotifier(t, 'tester');
  const sent = cards.send({
    topicId: topic.id, from: plugin, inbox: false,
    card: {
      kind: 'approval', title: '复核候选提交', items: [{ title: '核对提交' }],
      quorum: { need: 1, who: [a.id], openedAt: Date.now() },
    },
  });
  const expected = `可签名：Ann。用 host_invoke 调 cards.answer（id=${sent.id}、rev=0、approved、text），每人一票，必须写理由`;
  assert.ok(sent.content.includes(expected), sent.content);
  assert.ok(cardText(sent.parts[0] as Card, (id) => t.members.get(id)!.name).includes('cards.answer（id、rev=0、approved、text）'));
  assert.ok(cardText(sent.parts[0] as Card, (id) => t.members.get(id)!.name, sent.id).includes(`cards.answer（id=${sent.id}、rev=0、approved、text）`));
  await until(() => t.a2a.turns(topic.id).length === 1 && idle(), 'invited signer turn to run');
  assert.ok(t.turnInput(t.a2a.turns(topic.id)[0]).includes(expected), 'delivered turn input carries the exact id and rev');
});

test('unified triad persists card.by/card.to, enforces single allowAgentTarget gate, and isolates agent cards from owner inbox', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const { a, topic, cards, card, refused } = setup(t);
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const { sender: plugin } = await registerTestNotifier(t, 'tracker');

  // 1. Direct agent card persists `by = from.id` and `to = ['owner']` cleanly without `{by} 提请：` prefix.
  const direct = cards.send({
    topicId: topic.id, from: { kind: 'member', id: a.id },
    card: { kind: 'choice', title: '选路线', options: [{ label: '甲' }] },
  });
  assert.equal(card(direct).by, a.id);
  assert.deepEqual(card(direct).to, ['owner']);
  assert.equal(card(direct).answerTo, a.id);
  assert.ok(!direct.content.includes('提请：'), 'direct agent card should not prefix requester');

  // 2. Clay Red Line #1: agent target requires explicit allowAgentTarget: true,
  //    and strictly forbids approval / choice / choice.ask / inputs / remember / quorum.
  refused(() => cards.send({
    topicId: topic.id, from: plugin, to: [bob.id],
    card: { kind: 'approval.plan-action', title: '未声明放行', items: [{ id: 's1', title: '待处理' }], options: [{ id: 'ok', label: '好' }] },
  }), 400, /发给人的/);
  for (const cardSpec of [
    { kind: 'approval', title: '禁发给成员', items: [{ id: 's1', title: '待批' }] },
    { kind: 'choice', title: '禁发给成员', options: [{ id: 'ok', label: '好' }] },
    { kind: 'choice.ask', title: '禁发给成员', options: [{ id: 'ok', label: '好' }] },
  ]) {
    refused(() => cards.send({
      topicId: topic.id, from: plugin, to: [bob.id], allowAgentTarget: true,
      card: cardSpec,
    }), 400, /不能发给成员/);
  }
  refused(() => cards.send({
    topicId: topic.id, from: plugin, to: [bob.id], allowAgentTarget: true,
    card: { kind: 'approval.plan-action', title: '带 remember', items: [{ id: 's1', title: '待批' }], remember: '以后都允许' },
  }), 400, /不能发给成员/);
  refused(() => cards.send({
    topicId: topic.id, from: plugin, to: [bob.id], allowAgentTarget: true,
    card: {
      kind: 'approval.plan-action', title: '带 inputs',
      items: [{ id: 's1', title: '填项', inputs: [{ path: '/x', label: 'X', required: true, secret: false }] }],
    },
  }), 400, /不能发给成员/);
  refused(() => cards.send({
    topicId: topic.id, from: plugin, to: [bob.id], allowAgentTarget: true,
    card: { kind: 'approval.plan-action', title: '带 quorum', items: [{ id: 's1', title: '待批' }], quorum: { need: 1, who: [a.id] } },
  }), 400, /不能发给成员/);

  // Explicit allowAgentTarget: true succeeds on a clean subtype card.
  const custom = cards.send({
    topicId: topic.id, from: plugin, to: [bob.id], allowAgentTarget: true,
    card: { kind: 'approval.plan-action', title: '成员推进卡', by: a.id, items: [{ id: 's1', title: '跟进' }], options: [{ id: 'continue', label: '继续' }] },
  });
  assert.deepEqual(card(custom).to, [bob.id]);
  assert.equal(card(custom).by, a.id);
  assert.equal(card(custom).answerTo, a.id);
  assert.ok(custom.content.includes(`id=${custom.id}`), 'pending agent card prints exact id/rev guide');
  assert.ok(!t.inbox('owner').some((m) => m.messageId === custom.id), 'agent card never leaks into owner inbox');

  // Agent cannot use remember or inputs when answering.
  refused(() => cards.answer(custom.id, bob.id, { rev: 0, approved: true, picked: ['continue'], remember: true }), 403, /人本人/);
  refused(() => cards.answer(custom.id, bob.id, { rev: 0, approved: true, picked: ['continue'], inputs: { x: { '/a': '1' } } }), 403, /收件人本人/);
  // Consumer returning `{ outcome, tell: false }` updates outcome without waking `card.by`.
  t.pluginContext.on('card.answering', ({ message, accept }) => {
    if (message.id === custom.id) accept(() => ({ outcome: { ok: true, text: '已确认继续' }, tell: false }));
  });
  cards.answer(custom.id, bob.id, { rev: 0, approved: true, picked: ['continue'] });
  await until(() => card(t.messages.get(custom.id)!).outcome?.text === '已确认继续', 'outcome saved');
  assert.ok(!t.messages.get(custom.id)!.to.includes(a.id), 'tell: false suppresses auto wake of card.by');
});

test('ApprovalInput.options validates schema boundaries and enforces server-side membership on submit', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const { topic, cards, card, refused } = setup(t);
  const { sender: plugin } = await registerTestNotifier(t, 'picker');

  // Schema rejects secret+options, empty options, and duplicate option values.
  refused(() => cards.send({
    topicId: topic.id, from: plugin,
    card: {
      kind: 'approval.pick', title: '非法敏感下拉',
      items: [{ id: 'i1', title: '选成员', inputs: [{ path: '/m', label: '成员', required: true, secret: true, options: [{ value: 'a', label: 'A' }] }] }],
    },
  }), 400, /secret/);
  refused(() => cards.send({
    topicId: topic.id, from: plugin,
    card: {
      kind: 'approval.pick', title: '空下拉',
      items: [{ id: 'i1', title: '选成员', inputs: [{ path: '/m', label: '成员', required: true, secret: false, options: [] }] }],
    },
  }), 400, /不能为空/);
  refused(() => cards.send({
    topicId: topic.id, from: plugin,
    card: {
      kind: 'approval.pick', title: '重复下拉值',
      items: [{ id: 'i1', title: '选成员', inputs: [{ path: '/m', label: '成员', required: true, secret: false, options: [{ value: 'a', label: 'A' }, { value: 'a', label: 'A2' }] }] }],
    },
  }), 400, /重复/);

  let receivedValue = '';
  let pickerSender!: Sender;
  await t.host.runtime.load({
    name: 'picker-inputs',
    start(pluginCtx) {
      pickerSender = pluginCtx.get('members').register(pluginCtx, { name: 'Picker', handle: 'picker-inputs' }).sender;
      pluginCtx.on('card.answering', ({ message, acceptInputs }) => {
        if (message.from.id !== pickerSender.id) return;
        acceptInputs?.(pluginCtx, (inputs) => {
          receivedValue = inputs.i1?.['/m'] ?? '';
          return () => ({ ok: true, text: `已选 ${receivedValue}` });
        });
      });
    },
  });
  const valid = cards.send({
    topicId: topic.id, from: pickerSender,
    card: {
      kind: 'approval.pick', title: '改派成员',
      options: [{ id: 'reassign', label: '改派' }, { id: 'skip', label: '忽略' }],
      items: [{
        id: 'i1', option: 'reassign', title: '选接手人',
        inputs: [{ path: '/m', label: '接手人', required: true, secret: false, options: [{ value: 'm1', label: 'Ann' }, { value: 'm2', label: 'Bob' }] }],
      }],
    },
  });
  // Server rejects value not in field.options.
  refused(() => cards.answer(valid.id, 'owner', {
    rev: 0, approved: true, picked: ['reassign'], inputs: { i1: { '/m': 'forged' } },
  }), 400, /不在可选列表内/);
  assert.equal(card(t.messages.get(valid.id)!).state, 'pending');

  // Valid value succeeds.
  cards.answer(valid.id, 'owner', {
    rev: 0, approved: true, picked: ['reassign'], inputs: { i1: { '/m': 'm2' } },
  });
  assert.equal(receivedValue, 'm2');
  await until(() => card(t.messages.get(valid.id)!).outcome?.text === '已选 m2', 'dropdown answer executed');
});

test('cards auto-close on expiresAt and target_unavailable (disable/remove from topic), waking the requester of direct and approval cards but not of other plugin cards', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const { a, topic, cards, card, refused } = setup(t);
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const { sender: plugin } = await registerTestNotifier(t, 'notifier');
  const closedEvents: { id: string; reason?: string }[] = [];
  t.pluginContext.on('card.closed', ({ message, reason }) => closedEvents.push({ id: message.id, reason }));

  // 1. Direct agent card expiring wakes card.by (`a.id`).
  const directExp = cards.send({
    topicId: topic.id, from: { kind: 'member', id: a.id },
    card: { kind: 'choice', title: '限时选择', options: [{ label: '好' }], expiresAt: Date.now() + 80 },
  });
  // 2. Plugin card expiring emits card.closed({ reason: 'expired' }) without double-waking card.by.
  const pluginExp = cards.send({
    topicId: topic.id, from: plugin, to: [bob.id], allowAgentTarget: true,
    card: { kind: 'approval.plan-action', title: '插件推进卡', by: a.id, items: [{ id: 's1', title: '跟进' }], options: [{ id: 'continue', label: '继续' }], expiresAt: Date.now() + 80 },
  });
  // A plain approval has nobody else to follow it up: its requester was told it would hear back.
  const approvalExp = cards.send({
    topicId: topic.id, from: plugin,
    card: { kind: 'approval', title: '限时审批', by: a.id, items: [{ title: '做一件事' }], expiresAt: Date.now() + 80 },
  });
  await until(() => [directExp, pluginExp, approvalExp].every(({ id }) => card(t.messages.get(id)!).state === 'closed'), 'the cards to expire');
  assert.ok(t.messages.get(approvalExp.id)!.to.includes(a.id), 'expired approval tells card.by');
  assert.equal(card(t.messages.get(directExp.id)!).closeReason, 'expired');
  assert.equal(card(t.messages.get(pluginExp.id)!).closeReason, 'expired');
  assert.ok(t.messages.get(directExp.id)!.to.includes(a.id), 'expired direct agent card tells card.by');
  assert.ok(!t.messages.get(pluginExp.id)!.to.includes(a.id), 'expired plugin card leaves escalation to plugin via card.closed');
  assert.ok(closedEvents.some((e) => e.id === pluginExp.id && e.reason === 'expired'));

  // 3. Disabling target agent closes pending card with `target_unavailable`, and sending to disabled target throws 409.
  const liveAgentCard = cards.send({
    topicId: topic.id, from: plugin, to: [bob.id], allowAgentTarget: true,
    card: { kind: 'approval.plan-action', title: '跟进卡', by: a.id, items: [{ id: 's1', title: '跟进' }], options: [{ id: 'continue', label: '继续' }] },
  });
  t.members.save({ ...bob, enabled: false });
  await until(() => card(t.messages.get(liveAgentCard.id)!).state === 'closed', 'disabled target card to close');
  assert.equal(card(t.messages.get(liveAgentCard.id)!).closeReason, 'target_unavailable');
  assert.ok(closedEvents.some((e) => e.id === liveAgentCard.id && e.reason === 'target_unavailable'));
  refused(() => cards.send({
    topicId: topic.id, from: plugin, to: [bob.id], allowAgentTarget: true,
    card: { kind: 'approval.plan-action', title: '不可达目标', items: [{ id: 's1', title: '跟进' }], options: [{ id: 'continue', label: '继续' }] },
  }), 409, /没有可见且能接收/);

  // 4. Removing target agent from topic members closes pending card with `target_unavailable`.
  t.members.save({ ...bob, enabled: true });
  const topicScoped = cards.send({
    topicId: topic.id, from: plugin, to: [bob.id], allowAgentTarget: true,
    card: { kind: 'approval.plan-action', title: '主题成员卡', by: a.id, items: [{ id: 's1', title: '跟进' }], options: [{ id: 'continue', label: '继续' }] },
  });
  t.topics.update(topic.id, { members: [a.id] });
  await until(() => card(t.messages.get(topicScoped.id)!).state === 'closed', 'removed-from-topic card to close');
  assert.equal(card(t.messages.get(topicScoped.id)!).closeReason, 'target_unavailable');
});

test('local-visibility cards preserve scoped notifications, live inbox, refreshers, text answers and consent relay without leaking to external members', async (ctx) => {
  let externalCtx!: import('../src/runtime/runtime.ts').Ctx;
  const externalReceived: Message[] = [];
  const ran: string[] = [];
  const t = await testHost(undefined, [{
    name: 'local-cards-fixture',
    start(pluginCtx) {
      externalCtx = pluginCtx;
      const entry = pluginCtx.get('entry');
      pluginCtx.effect(entry.group('ext', 'external send fixture'));
      pluginCtx.effect(entry.op({
        name: 'ext.group_send', about: 'send to external group',
        input: object({ text: { type: 'string' }, fail: { type: 'boolean' } }, ['text']),
        http: ['POST', '/api/ext/group-send'], agent: 'approve', tellWhen: ['failed', 'rejected'],
        run({ text, fail }: { text: string; fail?: boolean }) {
          if (fail) throw new Error('群发送失败');
          ran.push(text);
          return { ok: true };
        },
      }));
    },
  }]);
  ctx.after(() => t.close());

  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: '猫猫群', visibility: 'local' });
  const group = { id: 'local-cards-fixture:group', kind: 'external' as const, name: '猫猫群', handle: 'cat-group', canReceive: true };
  externalCtx.get('members').registerChannel(externalCtx, {
    members: (id) => id === topic.id ? [group] : [],
    async invoke({ message }) { externalReceived.push(message); },
  });
  t.topics.update(topic.id, { routing: { mode: 'fix', target: group.id } });

  const cards = t.host.runtime.get('cards');
  const entry = t.host.runtime.get('entry');
  const card = (message: Message | undefined) => message!.parts[0] as Card;
  const idle = () => t.a2a.live(topic.id).length === 0 && t.a2a.unread(topic.id).every((u) => u.memberId === 'owner' || u.memberId === group.id);
  const askSend = async (args: { text: string; fail?: boolean }) => {
    await entry.say('ext.group_send', args, { member: ann, topicId: topic.id, why: '外发给群' });
    const sent = cards.pending({ topicId: topic.id }).at(-1)!;
    assert.equal(sent.visibility, 'local', 'approval card in a local topic with external member stays local');
    assert.equal(t.messages.forMember(group.id).get(sent.id), undefined, 'external member cannot see local approval card');
    assert.equal(cards.get(sent.id)?.id, sent.id, 'cards.get returns local cards consistently with cards.pending');
    return sent;
  };
  const ownerAnswerHttp = async (id: string, body: Record<string, unknown>) => {
    const res = await fetch(`${t.host.url}/api/cards/${id}/answer`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: t.host.url },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()) as Message;
  };

  // 1. Rejected local approval card: notifies requester in local visibility, runs owner refreshers, never leaks to external member.
  const refreshed: string[] = [];
  const offRefresh = cards.onRefresh((m) => { refreshed.push(m.id); });
  const rejected = await askSend({ text: 'reject me' });
  await ownerAnswerHttp(rejected.id, { rev: 0, approved: false });
  assert.deepEqual(refreshed, [rejected.id], 'owner refreshers run for local cards');
  await until(() => cards.get(rejected.id)!.to.includes(ann.id), 'requester to be added to rejected local card');
  assert.equal(cards.get(rejected.id)!.visibility, 'local');
  await until(() => t.a2a.turns(topic.id).some((turn) => turn.memberId === ann.id) && idle(), 'ann to wake on local rejection');
  const rejectReply = t.messages.forMember(ann.id).page(topic.id).find((m) => m.from.id === ann.id && m.replyTo === rejected.id);
  assert.ok(rejectReply, 'ann replied to the rejected local approval card');
  assert.equal(rejectReply.visibility, 'local', 'ann reaction stays local');
  assert.equal(t.messages.forMember(group.id).get(rejectReply.id), undefined);
  assert.deepEqual(externalReceived, []);
  offRefresh();

  // 2. Approved-but-failed local approval card: notifies requester in local visibility.
  const failed = await askSend({ text: 'fail me', fail: true });
  const turnsBeforeFail = t.a2a.turns(topic.id).length;
  await ownerAnswerHttp(failed.id, { rev: 0, approved: true });
  await until(() => card(cards.get(failed.id)).outcome?.ok === false && cards.get(failed.id)!.to.includes(ann.id), 'failed local approval to tell requester');
  await until(() => t.a2a.turns(topic.id).length > turnsBeforeFail && idle(), 'ann to wake on local failure');
  assert.equal(t.messages.forMember(group.id).get(failed.id), undefined);
  assert.deepEqual(externalReceived, []);

  // 3. Approved-and-succeeded local approval card with tellWhen: ['failed', 'rejected']: does NOT wake requester.
  const succeeded = await askSend({ text: 'quiet ok' });
  const turnsBeforeOk = t.a2a.turns(topic.id).length;
  await ownerAnswerHttp(succeeded.id, { rev: 0, approved: true });
  await until(() => card(cards.get(succeeded.id)).outcome?.ok === true, 'succeeded outcome written');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ran, ['quiet ok']);
  assert.equal(cards.get(succeeded.id)!.to.includes(ann.id), false, 'tell: false suppresses waking requester on local card');
  assert.equal(t.a2a.turns(topic.id).length, turnsBeforeOk);

  // 4. Approved-and-succeeded local approval card with owner text DOES wake requester.
  const withNote = await askSend({ text: 'ok with note' });
  await ownerAnswerHttp(withNote.id, { rev: 0, approved: true, text: '发完顺便记一下' });
  await until(() => card(cards.get(withNote.id)).outcome?.ok === true && cards.get(withNote.id)!.to.includes(ann.id), 'owner text wakes requester');
  await until(idle, 'ann to finish handling note');

  // 5. Card visibility boundary: requester outside card visibility is never notified, and tell filters invisible members.
  const { sender: customPlugin } = await registerTestNotifier(t, 'local-custom');
  t.pluginContext.on('card.answering', ({ message, accept }) => {
    if (message.from.id === customPlugin.id) accept(() => ({ ok: true, text: 'done' }));
  });
  const narrow = cards.send({
    topicId: topic.id, from: customPlugin, visibility: ['owner', bob.id],
    card: { kind: 'approval', title: '仅限 owner 和 bob', by: ann.id, items: [{ title: '内部' }] },
  });
  cards.answer(narrow.id, 'owner', { rev: 0, approved: true });
  await until(() => card(cards.get(narrow.id)).outcome?.ok === true, 'narrow outcome written');
  assert.equal(cards.get(narrow.id)!.to.includes(ann.id), false, 'requester outside visibility is never told');
  cards.report(narrow.id, { tell: [group.id, ann.id] });
  assert.deepEqual(cards.get(narrow.id)!.to, ['owner'], 'put filters tell targets outside card visibility');

  // 6. Live step on a local approved card stays visible in GET /api/cards until outcome clears it.
  const { sender: livePlugin } = await registerTestNotifier(t, 'local-live');
  t.pluginContext.on('card.answering', ({ message, accept }) => {
    if (message.from.id === livePlugin.id) accept(() => ({ tell: false }));
  });
  const runningLocal = cards.send({
    topicId: topic.id, from: livePlugin, visibility: 'local',
    card: { kind: 'approval', title: '本机终端任务', by: ann.id, items: [{ title: '终端' }] },
  });
  cards.answer(runningLocal.id, 'owner', { rev: 0, approved: true });
  cards.report(runningLocal.id, { live: { render: 'terminal', data: { note: '等待确认' } } });
  const pendingRes = await fetch(`${t.host.url}/api/cards?topicId=${topic.id}`);
  assert.equal(pendingRes.status, 200);
  const pendingList = (await pendingRes.json()) as Message[];
  assert.ok(pendingList.some((m) => m.id === runningLocal.id), 'live local card appears in GET /api/cards for owner');
  cards.report(runningLocal.id, { outcome: { ok: true, text: '已退出' } });
  const afterRes = await fetch(`${t.host.url}/api/cards?topicId=${topic.id}`);
  assert.equal(((await afterRes.json()) as Message[]).some((m) => m.id === runningLocal.id), false, 'cleared live local card leaves GET /api/cards');

  // 7. Person replying in words to a local choice card answers it.
  const localChoice = cards.send({
    topicId: topic.id, from: { kind: 'member', id: ann.id }, visibility: 'local',
    card: { kind: 'choice', title: '选方案', options: [{ id: 'a', label: '方案甲' }] },
  });
  const textReplyRes = await fetch(`${t.host.url}/api/topics/${topic.id}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: t.host.url },
    body: JSON.stringify({ content: '用方案甲就行', replyTo: localChoice.id }),
  });
  assert.equal(textReplyRes.status, 200);
  assert.equal(card(cards.get(localChoice.id)).state, 'answered', 'free-text owner reply settles local choice card');
  assert.equal(card(cards.get(localChoice.id)).answer?.text, '用方案甲就行');
  await until(idle, 'ann to finish local choice reply');

  // 8. Member relaying owner words (consent `on`) works for local cards and still rejects invisible messages.
  const consentCard = await askSend({ text: 'consent local' });
  const ownerWordsRes = await fetch(`${t.host.url}/api/topics/${topic.id}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: t.host.url },
    body: JSON.stringify({ content: '拒绝发送', replyTo: consentCard.id, targets: [] }),
  });
  assert.equal(ownerWordsRes.status, 200);
  const ownerWords = ((await ownerWordsRes.json()) as { message: Message }).message;
  assert.equal(ownerWords.visibility, 'local');
  await assert.rejects(
    () => entry.say('cards.answer', { id: consentCard.id, rev: 0, approved: false, on: ownerWords.id }, { member: { ...ann, id: group.id }, topicId: topic.id }),
    { status: 403, message: /外部成员未获本主题授权/ },
  );
  await assert.rejects(
    () => entry.say('cards.withdraw', { id: consentCard.id }, { member: { ...ann, id: group.id }, topicId: topic.id }),
    { status: 403, message: /外部成员未获本主题授权/ },
  );
  const relayed = await entry.say('cards.answer', { id: consentCard.id, rev: 0, approved: false, on: ownerWords.id }, { member: ann, topicId: topic.id });
  assert.match(String(relayed), /已按机主原话拒绝/);
  assert.equal(card(cards.get(consentCard.id)).answer?.via, 'consent');
  await until(() => cards.get(consentCard.id)!.to.includes(ann.id) && idle(), 'relayed local rejection to wake requester');
  assert.deepEqual(externalReceived, []);
});
