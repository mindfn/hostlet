import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Message } from 'hostlet/sdk';
import type { TurnContextInput } from '../src/core/a2a-types.ts';
import { Phase } from '../src/sdk/hooks.ts';
import { emitTurnEnded, runSessionInit, runTurnInit, testHost } from './helpers.ts';

/** What a member reads at a turn: what is for it first, with its floor around it; what is only to be known after. */
async function scene() {
  const t = await testHost();
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const owner = { kind: 'member', id: 'owner' } as const;
  const say = (input: Omit<Parameters<typeof t.messages.publish>[0], 'topicId'>) => t.messages.publish({ topicId: topic.id, ...input });
  let turnN = 0;
  const turn = async (init: {
    messages: Message[]; addressed: Message[]; trigger?: Message; append?: boolean; reply?: { replyTo?: string; thread?: string };
    opening?: boolean; skipped?: { count: number; from: number; to: number }; remainingBudget?: number;
  }) =>
    (await runTurnInit(t.host.runtime, {
      topicId: topic.id, turnId: `turn-input-${++turnN}`, member: ann, trigger: init.trigger ?? init.addressed[0], messages: init.messages,
      addressed: init.addressed.map((m) => m.id), append: init.append ?? false, opening: init.opening, remainingBudget: init.remainingBudget,
      skipped: init.skipped, ...(init.reply ? { reply: init.reply } : {}),
    })).input.join('\n\n');
  // These cases compose ordinary turns of an established session; confirm an empty opening first
  // so the reference baseline does not add noise to message-format assertions.
  await turn({ messages: [], addressed: [], opening: true });
  emitTurnEnded(t.host.runtime, {
    turn: {
      id: 'turn-input-1', topicId: topic.id, memberId: ann.id, status: 'completed', adapter: 'echo', model: '', openedAt: new Date().toISOString(),
      input: '', trigger: null, batch: [], replyTo: null, thread: null, visibility: null, endedAt: new Date().toISOString(), error: null,
    } as any,
  });
  return { t, ann, bob, topic, owner, say, turn };
}

test('the batch for a member comes first, in sequence, with how to answer each; the rest is background', async () => {
  const { t, bob, topic, owner, say, turn } = await scene();
  const me = t.members.owner().name;
  const head = say({ from: owner, content: '楼主：要不要换方案' });
  const forBob = say({ from: owner, content: '给 Bob 的一句', to: [bob.id], replyTo: head.id });
  const side = say({ from: owner, content: '主线上另一件事' });
  const before = say({ from: owner, content: '同楼更早的闲话', replyTo: head.id });
  const ask = say({
    from: { kind: 'member', id: bob.id }, to: [t.members.list().find((m) => m.handle === 'ann')!.id], replyTo: forBob.id,
    content: `前面是背景\n@ann 请复核，结果回到 #chat-${topic.id}/${side.id} 那条\n后面还有一句`,
  });
  const later = say({ from: { kind: 'member', id: bob.id }, content: '别处的进展' });
  const after = say({ from: owner, content: '同楼之后的进展', replyTo: ask.id });
  const text = await turn({ messages: [head, forBob, side, ask, later], addressed: [ask], reply: { replyTo: ask.id, thread: head.id } });
  const withFloor = await turn({ messages: [head, forBob, side, ask, later, before, after].sort((x, y) => x.seq! - y.seq!), addressed: [ask], reply: { replyTo: ask.id, thread: head.id } });
  const [floorPart, rest] = withFloor.split('[旁观背景：只需知道，不用回]');
  assert.ok(!floorPart!.includes('同楼之后的进展') && rest!.includes('同楼之后的进展') && rest!.includes('同楼更早的闲话'));
  assert.ok(text.startsWith(`[本批 1 条给你] 默认回复落在${me} 的 ${head.id} 那一楼。`), text);
  const [mine, background] = text.split('[旁观背景：只需知道，不用回]');
  assert.ok(background!.includes(head.id) && background!.includes('楼主：要不要换方案'));
  assert.ok(background!.includes(`→Bob ${me}`) && background!.includes(forBob.id) && background!.includes('给 Bob 的一句'));
  assert.ok(mine!.includes(`① Bob 找你（${ask.id}，在 ${me} 的 ${head.id} 那一楼里，回复 ${me} 的 ${forBob.id}）`), mine);
  assert.ok(mine!.includes(`原文提到 ${me} 的 ${side.id}`));
  assert.ok(mine!.includes(ask.content), 'the complete body, including a destination in the middle');
  assert.equal(mine!.split('@ann 请复核').length - 1, 1);
  assert.doesNotMatch(mine!, /回到：默认回复|post_message\(replyTo:|原话：/);
  assert.ok(background!.includes('主线上另一件事') && background!.includes('别处的进展'), 'other floors are background');
  assert.doesNotMatch(text, /统一答复本批/, 'one item needs no batch rule');
  await t.close();
});


test('turn.context contributions share the remaining input budget as whole lines', async () => {
  const { t, ann, owner, say, turn } = await scene();
  const accepted: string[] = [];
  let enabled = true;
  t.pluginContext.use({
    phase: Phase.TURN_CONTEXT,
    handle(c) {
      if (!enabled) return;
      c.addClue({ heading: 'A', lines: ['- 😀', '- 😀'], included: (count) => { accepted.push(`a${count}`); } });
    },
    get: () => ({ title: 'clue A' }),
  });
  t.pluginContext.use({
    phase: Phase.TURN_CONTEXT,
    handle(c) {
      if (!enabled) return;
      c.addClue({ heading: 'B', lines: ['- 😀', '- 😀'], included: (count) => { accepted.push(`b${count}`); } });
    },
    get: () => ({ title: 'clue B' }),
  });

  const one = say({ from: owner, to: [ann.id], content: '请处理这件事' });
  accepted.length = 0;
  const single = await turn({ messages: [one], addressed: [one], remainingBudget: 22 });
  assert.deepEqual(accepted, ['a2', 'b1']);
  assert.ok(single.indexOf('请处理这件事') < single.indexOf('[A]'), single);
  assert.ok(single.indexOf('[A]') < single.indexOf('[B]') && single.indexOf('[B]') < single.indexOf('未展开'), single);
  assert.equal((single.match(/- 😀/g) ?? []).length, 3, 'emoji lines are counted as Unicode code points');

  const first = say({ from: owner, to: [ann.id], content: '第一件' });
  const second = say({ from: owner, to: [ann.id], content: '第二件' });
  accepted.length = 0;
  const ordinary = await turn({ messages: [first, second], addressed: [first, second], remainingBudget: 22 });
  assert.deepEqual(accepted, ['a2', 'b1']);
  assert.ok(ordinary.indexOf('给你的消息') < ordinary.indexOf('[A]') && ordinary.indexOf('[A]') < ordinary.indexOf('未展开'), ordinary);

  accepted.length = 0;
  const tight = await turn({ messages: [one], addressed: [one], remainingBudget: 12 });
  assert.deepEqual(accepted, ['a1']);
  assert.ok(tight.includes('[A]') && !tight.includes('[B]'), 'a contributor with no complete line leaves no orphan heading');

  accepted.length = 0;
  const appended = await turn({ messages: [one], addressed: [one], append: true, remainingBudget: 22 });
  assert.ok(!appended.includes('[A]') && !appended.includes('[B]'), 'appended input does not consume turn.context');
  assert.deepEqual(accepted, []);
  enabled = false;
  const disabled = await turn({ messages: [one], addressed: [one], remainingBudget: 22 });
  assert.ok(!disabled.includes('[A]') && !disabled.includes('[B]'));
  await t.close();
});

test('the relation shown is what the structure says: a hand-over from another topic, a reply to the member, an answered card', async () => {
  const { t, ann, topic, owner, say, turn } = await scene();
  const source = t.topics.create({ title: '来源主题' });
  const handed = say({
    from: owner, to: [ann.id], content: '接手这件事',
    parts: [{ type: 'reference', dir: 'in', address: `chat-${source.id}/msg_source`, title: '来源主题' }],
  });
  const sameTopic = say({
    from: owner, to: [ann.id], content: '本题里的引用不算交办',
    parts: [{ type: 'reference', dir: 'in', address: `chat-${topic.id}/msg_here`, title: 't' }],
  });
  const mine = say({ from: { kind: 'member', id: ann.id }, content: 'Ann 先说' });
  const answer = say({ from: owner, to: [ann.id], content: '回 Ann', replyTo: mine.id });
  const text = await turn({ messages: [handed, sameTopic, mine, answer], addressed: [handed, sameTopic, answer] });
  const me = t.members.owner().name;
  assert.ok(text.includes(`① ${me} 从「来源主题」交给你（${handed.id}）`), text);
  assert.ok(text.includes(`② ${me} 找你（${sameTopic.id}）`), 'a reference inside this topic is not a hand-over');
  assert.ok(text.includes(`③ ${me} 回复了你的消息（${answer.id}，在 Ann 的 ${mine.id} 那一楼里）`));
  assert.match(text, /\[本批 3 条给你\] 默认回复落在主线。/);
  for (const m of [handed, sameTopic, answer]) assert.ok(text.includes(`post_message(replyTo=${m.id})`));
  assert.equal(text.match(/NO_REPLY/g)?.length, 1);
  await t.close();
});

test('appended input lists only the new items, and English reads the same way', async () => {
  const { t, ann, bob, owner, say, turn } = await scene();
  t.host.runtime.get('i18n').setLang('en');
  const one = say({ from: owner, to: [ann.id], content: 'first point' });
  const two = say({ from: owner, to: [ann.id], content: 'second point' });
  const aside = say({ from: owner, to: [bob.id], content: 'for bob' });
  const appended = await turn({ messages: [one, two, aside], addressed: [one, two], append: true });
  assert.ok(appended.startsWith('[Appended for you: 2]'), appended);
  assert.ok(appended.includes(`① ${t.members.owner().name} asks you (${one.id})\nReply separately: post_message(replyTo=${one.id})`), appended);
  assert.ok(appended.split('[Background: only to know, no reply needed]')[1]!.includes(`→Bob ${t.members.owner().name} (${aside.id}`), 'what neither item needs is background, with whom it was for');
  assert.doesNotMatch(appended, /answers this batch/, 'an append keeps the running turn’s reply');
  await t.close();
});

test('the omitted-messages hint starts on its own line under the English background header', async () => {
  const { t, ann, owner, say, turn } = await scene();
  t.host.runtime.get('i18n').setLang('en');
  const ask = say({ from: owner, to: [ann.id], content: 'please handle this' });
  const text = await turn({ messages: [ask], addressed: [ask], skipped: { count: 3, from: 4, to: 6 } });
  assert.match(text, /Omitted 3 unread messages, including 0 for you\. topic_read\(after=3\)$/, text);
  await t.close();
});

test('message text can point at same-topic and cross-topic destinations', async () => {
  const { t, ann, owner, say, turn } = await scene();
  const other = t.topics.create({ title: '别处讨论' });
  const side = say({ from: owner, content: '主线上的目标' });
  const privateNote = say({ from: owner, content: '仅 Ann 能读的内容', visibility: [ann.id] });
  const ask = say({
    from: owner, to: [ann.id],
    content: `@ann 同时看 ${side.id}、#chat-${other.id}/msg_remote、#chat-top_missing/msg_unknown，再说一次 ${side.id} 与 ${privateNote.id}`,
  });
  const text = await turn({ messages: [side, ask], addressed: [ask] });
  const pointed = text.match(/原文提到 ([^\n]+)/)?.[1] ?? '';
  assert.ok(pointed.includes(`${t.members.owner().name} 的 ${side.id}`), pointed);
  assert.ok(pointed.includes(`「别处讨论」#chat-${other.id}/msg_remote`), pointed);
  assert.ok(!pointed.includes('msg_unknown'), 'unknown topics are ignored');
  assert.ok(!pointed.includes(privateNote.id), 'the public turn does not expand a scoped message');
  assert.doesNotMatch(text, /仅 Ann 能读的内容/);
  assert.equal(pointed.split(side.id).length - 1, 1, 'duplicate references are listed once');
  await t.close();
});

test('the default reply destination distinguishes an existing floor, a new floor, and the main line', async () => {
  const { t, ann, owner, say, turn } = await scene();
  const me = t.members.owner().name;
  const head = say({ from: owner, to: [ann.id], content: '这里开新楼' });
  const second = say({ from: owner, to: [ann.id], content: '主线另一件' });
  const aside = say({ from: owner, content: '旁证' });
  const opening = await turn({ messages: [head, second, aside], addressed: [head, second], reply: { replyTo: head.id, thread: head.id } });
  assert.ok(opening.startsWith(`[本批 2 条给你] 默认回复会在${me} 的 ${head.id} 下开楼。`), opening);
  assert.equal(opening.match(/下开楼/g)?.length, 1);

  const reply = say({ from: owner, content: '楼里已有的一句', replyTo: head.id });
  const ask = say({ from: owner, to: [ann.id], content: '楼里继续', replyTo: reply.id });
  const askTwo = say({ from: owner, to: [ann.id], content: '楼里再问', replyTo: ask.id });
  const existing = await turn({ messages: [head, reply, ask, askTwo, aside], addressed: [ask, askTwo], reply: { replyTo: askTwo.id, thread: head.id } });
  assert.ok(existing.startsWith(`[本批 2 条给你] 默认回复落在${me} 的 ${head.id} 那一楼。`), existing);
  assert.equal(existing.match(/默认回复/g)?.length, 1);
  assert.ok(!existing.startsWith(`[本批 2 条给你] 默认回复落在 ${me}`), 'no stray space before the floor label');

  const one = say({ from: owner, to: [ann.id], content: '主线一' });
  const two = say({ from: owner, to: [ann.id], content: '主线二' });
  const main = await turn({ messages: [one, two], addressed: [one, two] });
  assert.ok(main.startsWith('[本批 2 条给你] 默认回复落在主线。'), main);
  assert.equal(main.match(/默认回复/g)?.length, 1);
  await t.close();

  const english = await scene();
  english.t.host.runtime.get('i18n').setLang('en');
  const enHead = english.say({ from: english.owner, to: [english.ann.id], content: 'open a floor' });
  const enAside = english.say({ from: english.owner, content: 'aside' });
  const enText = await english.turn({ messages: [enHead, enAside], addressed: [enHead], reply: { replyTo: enHead.id, thread: enHead.id } });
  assert.ok(enText.startsWith(`[1 for you in this batch] Your default reply opens a floor under ${english.t.members.owner().name}'s ${enHead.id}.`), enText);
  await english.t.close();
});

test('an out-of-batch message expands its excerpt at most once in a turn', async () => {
  const { t, ann, owner, say, turn } = await scene();
  const head = say({ from: owner, content: '楼主独特内容' });
  const ask = say({ from: owner, to: [ann.id], content: '楼里请处理', replyTo: head.id });
  const askTwo = say({ from: owner, to: [ann.id], content: '楼里还有一件', replyTo: ask.id });
  const text = await turn({ messages: [ask, askTwo], addressed: [ask, askTwo], reply: { replyTo: askTwo.id, thread: head.id } });
  assert.ok(text.includes('message_get'));
  assert.equal(text.split('「楼主独特内容」').length - 1, 1, text);
  await t.close();
});

test('a failed turn receipt says the reader received the message and the turn failed', async () => {
  const { t, ann, bob, say, turn } = await scene();
  const raw = say({ from: { kind: 'member', id: bob.id }, to: [ann.id], content: '' });
  const failed: Message = { ...raw, terminal: { status: 'failed', reason: 'backend timeout' } };
  const text = await turn({ messages: [failed], addressed: [failed] });
  assert.ok(text.includes('① Bob 读了你发给它的消息，那一轮失败了'), text);
  assert.ok(text.includes('（失败：backend timeout）'), text);
  await t.close();

  const english = await scene();
  english.t.host.runtime.get('i18n').setLang('en');
  const enRaw = english.say({ from: { kind: 'member', id: english.bob.id }, to: [english.ann.id], content: '' });
  const enFailed: Message = { ...enRaw, terminal: { status: 'failed', reason: 'backend timeout' } };
  const enText = await english.turn({ messages: [enFailed], addressed: [enFailed] });
  assert.ok(enText.includes('① Bob read your message, and that turn failed'), enText);
  assert.match(enText, /\(failed: backend timeout\)/);
  await english.t.close();
});

test('background lookup starts at the last displayed visible message, directed lookup stays on the request', async (test) => {
  const { t, topic, ann, owner, say } = await scene();
  test.after(() => t.close());
  const root = say({ from: owner, content: 'start' });
  const reply = say({ from: owner, content: 'next', replyTo: root.id });
  const last = say({ from: owner, content: 'shown', replyTo: reply.id });
  const omitted = say({ from: owner, content: 'not projected', replyTo: last.id });
  const ask = say({ from: owner, content: 'do this', to: [ann.id] });
  const later = say({ from: owner, content: 'later', replyTo: ask.id });
  const text = (await runTurnInit(t.host.runtime, {
    topicId: topic.id, turnId: 'displayed', member: ann, trigger: ask, addressed: [ask.id],
    messages: [ask, last, root, reply, later], append: false, reply: { replyTo: ask.id, thread: ask.id },
    trees: [{ ids: [last.id, omitted.id, reply.id, root.id] }, { anchor: ask.id, ids: [later.id, ask.id] }],
  })).input.join('\n');
  assert.deepEqual(text.match(/topic_read\(thread=\w+\)/g), [`topic_read(thread=${ask.id})`, `topic_read(thread=${last.id})`]);
  assert.ok(text.includes('replyTo=' + ask.id));
  assert.ok(!text.includes(omitted.id));
});

test('terminal markers survive empty replies, use the same budget as rendered and never imply outstanding work', async (test) => {
  const { t, topic, ann, bob, owner, say, turn } = await scene();
  test.after(() => t.close());
  const raw = say({ from: { kind: 'member', id: bob.id }, content: '' });
  const ask = say({ from: owner, content: 'follow up', to: [ann.id], replyTo: raw.id });
  const measure = t.host.runtime.get('turnBlocks')(topic.id, ann, ask.visibility, 1);
  for (const [status, reason, label, english] of [
    ['failed', 'quota exceeded', '（失败：quota exceeded）', '(failed: quota exceeded)'],
    ['failed', null, '（失败）', '(failed)'],
    ['canceled', null, '（已取消）', '(canceled)'],
  ] as const) {
    const parent: Message = { ...raw, terminal: { status, reason } };
    const input = { topicId: topic.id, turnId: 'outcome', member: ann, trigger: ask, messages: [ask, parent],
      addressed: [ask.id], append: false, trees: [{ anchor: ask.id, ids: [ask.id, parent.id] }] };
    for (const kind of ['anchor', 'related'] as const) {
      assert.equal(measure(parent, kind) - measure(raw, kind), [...label].length + 1);
    }
    const direct = await turn({ messages: [parent], addressed: [parent] });
    assert.ok(direct.includes(label), direct);
    // Failed requests also have a different relationship line. Measure the whole displayed request.
    const block = direct.slice(direct.indexOf('①'), direct.indexOf(label) + label.length);
    assert.equal(measure(parent, 'request'), [...block].length + 2);
    for (const full of [new Set<string>(), new Set([raw.id])]) {
      const text = (await runTurnInit(t.host.runtime, { ...input, full })).input.join('\n');
      assert.ok(text.includes(label), text);
      assert.doesNotMatch(text, /没有做完|未办完|未回复/);
    }
    t.host.runtime.get('i18n').setLang('en');
    assert.ok((await runTurnInit(t.host.runtime, input)).input.join('\n').includes(english));
    t.host.runtime.get('i18n').setLang('zh');
  }
  const reason = 'quota\n' + '🌱'.repeat(80);
  const partial: Message = { ...raw, content: 'partial output', terminal: { status: 'failed', reason } };
  const text = await turn({ messages: [ask, partial], addressed: [ask] });
  const marker = text.match(/（失败：quota 🌱+…）/u)?.[0];
  assert.equal([...(marker ?? '')].length, 60);
  assert.ok((await turn({ messages: [partial], addressed: [partial] })).includes('partial output （失败：' + reason + '）'));
});

test('opening recent messages join the no-reply background instead of a separate recent section', async () => {
  const { t, ann, owner, say, turn } = await scene();
  const oldOne = say({ from: owner, content: '早前第一件事' });
  const oldTwo = say({ from: owner, content: '早前第二件事' });
  const one = say({ from: owner, to: [ann.id], content: '现在第一件事' });
  const two = say({ from: owner, to: [ann.id], content: '现在第二件事' });
  const text = await turn({ messages: [one, two, oldOne, oldTwo], addressed: [one, two], opening: true, skipped: { count: 5, from: 1, to: 5 } });
  assert.ok(text.indexOf('[本批 2 条给你]') < text.indexOf('[你所在的主题]'), text);
  assert.ok(text.indexOf('[你所在的主题]') < text.indexOf('[给你的消息]'), text);
  assert.ok(text.indexOf('[给你的消息]') < text.indexOf('[旁观背景：只需知道，不用回]'), text);
  const background = text.split('[旁观背景：只需知道，不用回]')[1]!;
  assert.ok(text.endsWith('还有 0 条 @ 你、共 5 条未读没有展开。topic_read(after=0)'), background);
  assert.ok(background.includes('早前第一件事') && background.includes('早前第二件事'), background);
  assert.doesNotMatch(text, /最近聊了什么/);
  await t.close();

  const singleScene = await scene();
  const singleOld = singleScene.say({ from: singleScene.owner, content: '单条前的背景' });
  const single = singleScene.say({ from: singleScene.owner, to: [singleScene.ann.id], content: '主线上一句 directly' });
  const singleText = await singleScene.turn({ messages: [single, singleOld], addressed: [single], opening: true });
  assert.match(singleText, /^\[本批 1 条给你\].*\n\n\[你所在的主题\]/, singleText);
  assert.ok(singleText.includes('主线上一句 directly\n\n[旁观背景：只需知道，不用回]'), singleText);
  assert.ok(singleText.includes('单条前的背景'), singleText);
  assert.doesNotMatch(singleText, /最近聊了什么/);
  await singleScene.t.close();
});

test('only addressed items carry full bodies; references and recent messages can be read by ID', async () => {
  const { t, ann, bob, owner, say, turn } = await scene();
  const longText = '第一行\n' + '📷'.repeat(90) + '只在查原文时出现';
  const head = say({ from: owner, content: '楼主' });
  const mine = say({ from: { kind: 'member', id: ann.id }, content: longText, replyTo: head.id });
  const aside = say({ from: owner, to: [bob.id], content: longText + '旁观尾部' });
  const recent = say({ from: owner, content: longText + '首轮尾部' });
  const ask = say({ from: owner, to: [ann.id], replyTo: mine.id, content: '@ann 请确认\n' + '完整正文'.repeat(90) + '本条末尾' });
  const text = await turn({ messages: [ask, mine, aside, recent], addressed: [ask], opening: true, reply: { thread: head.id } });
  assert.ok(text.includes(ask.content));
  assert.equal(text.split('@ann 请确认').length - 1, 1);
  assert.doesNotMatch(text, /只在查原文时出现|原话：|单独回复用|\uFFFD/);
  for (const m of [mine, aside, recent]) {
    const lines = text.split('\n').filter((line) => line.trimStart().startsWith('↳') && line.includes(m.id));
    assert.equal(lines.length, 1, m.id);
    assert.ok(lines[0]!.endsWith('…'));
    assert.ok([...lines[0]!.slice(lines[0]!.lastIndexOf(') ') + 2)].length <= 60);
    assert.equal(t.messages.forMember(ann.id).get(m.id)?.content, m.content);
  }
  assert.match(text, /message_get/);

  const noDirect = await turn({ messages: [aside], addressed: [] });
  assert.doesNotMatch(noDirect, /旁观尾部/);
  assert.ok(noDirect.includes(aside.id));
  const next = await turn({ messages: [ask, mine], addressed: [ask, mine] });
  assert.ok(next.includes(mine.content), 'a referenced message that is itself addressed still gets its full text');
  await t.close();
});

test('turn.init dynamically injects configurable long-floor split reminder only on existing long floors', async () => {
  const { t, topic, ann, bob, owner, say, turn } = await scene();
  const base = t.host.url;

  // Verify prompt plugin manifest config declaration and defaults (rendered directly in #plugins/prompt)
  const cfgRes = await fetch(`${base}/api/config?scope=plugin:prompt`);
  assert.equal(cfgRes.status, 200);
  const cfg = await cfgRes.json() as { groups: { scope: string; fields: { key: string; default?: unknown; value?: unknown; presets?: number[]; registration?: string }[] }[] };
  const promptGroup = cfg.groups.find((g) => g.scope === 'plugin:prompt');
  assert.ok(promptGroup, 'plugin:prompt config group should be declared');
  const warnAtField = promptGroup.fields.find((f) => f.key === 'floorWarnAt');
  const warnTextField = promptGroup.fields.find((f) => f.key === 'floorWarnText');
  assert.equal(warnAtField?.default, 25);
  assert.equal(warnAtField?.registration, 'manifest');
  assert.deepEqual(warnAtField?.presets, [0, 15, 25, 40, 60]);
  assert.equal(warnTextField?.default, '');
  assert.equal(warnTextField?.registration, 'manifest');

  const setPromptConfig = async (updates: Record<string, unknown>) => {
    const res = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'plugin:prompt', updates }),
    });
    assert.equal(res.status, 200);
  };

  // 1. Short floor (< default 25): zero extra injection
  const head = say({ from: owner, content: '长楼测试楼主' });
  let last = head;
  for (let i = 1; i <= 24; i++) {
    last = say({ from: owner, to: [ann.id], content: `第 ${i} 条回复`, replyTo: last.id });
  }
  // A scoped reply inside the floor must not count toward a public turn's floor reply total
  t.messages.publish({
    topicId: topic.id,
    from: { kind: 'member', id: bob.id },
    to: [ann.id],
    content: '私密侧带消息',
    replyTo: last.id,
    visibility: [bob.id, ann.id],
  });
  const under = await turn({ messages: [last], addressed: [last], reply: { replyTo: last.id, thread: head.id } });
  assert.doesNotMatch(under, /\[长楼提醒\]/);

  // 2. Reaching default threshold (25 published public replies): dynamic zh reminder injected right after head
  const twentyFifth = say({ from: owner, to: [ann.id], content: '第 25 条回复', replyTo: last.id });
  const atThreshold = await turn({ messages: [twentyFifth], addressed: [twentyFifth], reply: { replyTo: twentyFifth.id, thread: head.id } });
  const lines = atThreshold.split('\n');
  assert.match(lines[0]!, /^\[本批 1 条给你\] 默认回复落在.*那一楼。$/);
  assert.match(lines[1]!, /^\[长楼提醒\] 本楼已有 25 条回复。.*不带 replyTo 的 post_message/);

  // 3. Append on the same long floor, main-line turn, and opening a new floor do NOT inject
  const appended = await turn({ messages: [twentyFifth], addressed: [twentyFifth], append: true, reply: { replyTo: twentyFifth.id, thread: head.id } });
  assert.doesNotMatch(appended, /\[长楼提醒\]/);
  const mainMsg = say({ from: owner, to: [ann.id], content: '主线新话题' });
  const mainTurn = await turn({ messages: [mainMsg], addressed: [mainMsg] });
  assert.doesNotMatch(mainTurn, /\[长楼提醒\]/);
  const openTurn = await turn({ messages: [mainMsg], addressed: [mainMsg], reply: { replyTo: mainMsg.id, thread: mainMsg.id } });
  assert.doesNotMatch(openTurn, /\[长楼提醒\]/);

  // 4. English default template
  t.host.runtime.get('i18n').setLang('en');
  const enLong = await turn({ messages: [twentyFifth], addressed: [twentyFifth], reply: { replyTo: twentyFifth.id, thread: head.id } });
  assert.match(enLong.split('\n')[1]!, /^\[Long floor\] This floor already has 25 replies\. .*post_message without replyTo/);
  t.host.runtime.get('i18n').setLang('zh');

  // 5. Custom floorWarnText with {count} substitution + lowering floorWarnAt takes effect immediately
  await setPromptConfig({ floorWarnAt: 10, floorWarnText: '自定义长楼提示：当前 {count} 条（{count}）请考虑新开主线。' });
  const customOut = await turn({ messages: [twentyFifth], addressed: [twentyFifth], reply: { replyTo: twentyFifth.id, thread: head.id } });
  assert.equal(customOut.split('\n')[1], '自定义长楼提示：当前 25 条（25）请考虑新开主线。');

  // 6. Setting floorWarnAt = 0 disables the reminder completely
  await setPromptConfig({ floorWarnAt: 0 });
  const disabledOut = await turn({ messages: [twentyFifth], addressed: [twentyFifth], reply: { replyTo: twentyFifth.id, thread: head.id } });
  assert.doesNotMatch(disabledOut, /自定义长楼提示|\[长楼提醒\]/);

  // 7. Clearing floorWarnText restores built-in template
  await setPromptConfig({ floorWarnAt: 25, floorWarnText: '' });
  const restoredOut = await turn({ messages: [twentyFifth], addressed: [twentyFifth], reply: { replyTo: twentyFifth.id, thread: head.id } });
  assert.match(restoredOut.split('\n')[1]!, /^\[长楼提醒\] 本楼已有 25 条回复。/);

  await t.close();
});

test('turn.init marks trigger vs default-scope vs outside-default items including single-person appends and documents gather', async () => {
  const { t, ann, topic, owner, say } = await scene();
  const compose = async (init: TurnContextInput) =>
    (await runTurnInit(t.host.runtime, init)).input.join('\n\n');

  const m1 = say({ from: owner, to: [ann.id], content: '主线问题一' });
  const m2 = say({ from: owner, to: [ann.id], content: '主线问题二' });
  const otherHead = say({ from: owner, content: '别的楼' });
  const mOther = say({ from: owner, to: [ann.id], content: '别楼问题', replyTo: otherHead.id });

  // 1. Main-line opening batch: marks trigger vs default scope, shows defer hint even when crossFloor is false, no old claim-all prompt.
  const mainBatch = await compose({
    topicId: topic.id, turnId: 'scope-1', member: ann, trigger: m1, messages: [m1, m2],
    addressed: [m1.id, m2.id], defaultRead: [m1.id, m2.id], crossFloor: false, append: false,
    reply: { replyTo: m1.id, thread: m1.id },
  });
  assert.match(mainBatch, new RegExp(`post_message\\(replyTo=${m1.id}\\) · 触发本轮（默认结清，不可延后）`));
  assert.match(mainBatch, new RegExp(`post_message\\(replyTo=${m2.id}\\) · 默认一并结清`));
  assert.match(mainBatch, /请用 defer_message 移出本轮默认结清范围、退回普通待读投递（回合取消时跳过本次自动检查）/);
  assert.doesNotMatch(mainBatch, /别楼事项逐条用 post_message\(replyTo\) 认领/);

  // 2. Single-person append shortcut: main-line default-scope append gets scope tag + defer hint.
  const mainAppend = await compose({
    topicId: topic.id, turnId: 'scope-2', member: ann, trigger: m2, messages: [m2],
    addressed: [m2.id], defaultRead: [m2.id], crossFloor: false, append: true,
    reply: { replyTo: m1.id, thread: m1.id },
  });
  assert.match(mainAppend, new RegExp(`replyTo=${m2.id} · 默认一并结清\\]`));
  assert.match(mainAppend, /defer_message/);

  // 3. Single-person append shortcut: other-floor append gets outside-default tag + outside hint, no defer_message.
  const otherAppend = await compose({
    topicId: topic.id, turnId: 'scope-3', member: ann, trigger: mOther, messages: [mOther],
    addressed: [mOther.id], defaultRead: [], crossFloor: true, append: true,
    reply: { replyTo: m1.id, thread: m1.id },
  });
  assert.match(otherAppend, new RegExp(`replyTo=${mOther.id} · 默认范围外（不回留到下轮）\\]`));
  assert.match(otherAppend, /默认范围外的消息，与本轮无关可直接不回复/);
  assert.doesNotMatch(otherAppend, /defer_message/);

  // 4. Reversed display order (mOther shown before trigger m1): trigger tag follows reply.replyTo, not display index.
  const reversed = await compose({
    topicId: topic.id, turnId: 'scope-4', member: ann, trigger: m1, messages: [m1, otherHead, mOther],
    addressed: [m1.id, mOther.id], defaultRead: [m1.id], crossFloor: true, append: false,
    reply: { replyTo: m1.id, thread: m1.id },
    trees: [{ anchor: mOther.id, ids: [otherHead.id, mOther.id] }, { anchor: m1.id, ids: [m1.id] }],
  });
  assert.ok(reversed.indexOf(mOther.content) < reversed.indexOf(m1.content), 'mOther displayed before m1');
  assert.match(reversed, new RegExp(`post_message\\(replyTo=${mOther.id}\\) · 默认范围外（不回留到下轮）`));
  assert.match(reversed, new RegExp(`post_message\\(replyTo=${m1.id}\\) · 触发本轮（默认结清，不可延后）`));
  assert.doesNotMatch(reversed, /defer_message/);

  // 5. Single-item main-line partial replay (trigger m1 already claimed, only deferrable m2 remains):
  //    must NOT collapse into the main-line shortcut; must show m1's floor anchor, scope tag, and defer_message hint.
  const mainReplay = await compose({
    topicId: topic.id, turnId: 'scope-5', member: ann, trigger: m2, messages: [m2],
    addressed: [m2.id], defaultRead: [m2.id], crossFloor: false, append: false,
    reply: { replyTo: m1.id, thread: m1.id },
    note: '[系统] 上一轮未能完成。下面的消息请重新处理：',
  });
  assert.ok(mainReplay.includes(m1.id), 'replay header keeps original default floor anchor m1');
  assert.match(mainReplay, new RegExp(`post_message\\(replyTo=${m2.id}\\) · 默认一并结清`));
  assert.match(mainReplay, /defer_message/);

  // 6. Platform guide documents gather: true in zh and en.
  const zhSession = (await runSessionInit(t.host.runtime, { topicId: topic.id, member: ann })).systemPrompt.join('\n\n');
  assert.match(zhSession, /post_message\(targets, gather: true\).*普通行首 @ 与 post_to_topic 不会登记汇聚.*已答、已延后或允许静默后再输出 NO_REPLY/);
  t.host.runtime.get('i18n').setLang('en');
  const enSession = (await runSessionInit(t.host.runtime, { topicId: topic.id, member: ann })).systemPrompt.join('\n\n');
  assert.match(enSession, /post_message\(targets, gather: true\).*plain leading @ and post_to_topic do not register a gather.*answered, deferred, or allowed to stay silent/);
  t.host.runtime.get('i18n').setLang('zh');

  await t.close();
});
