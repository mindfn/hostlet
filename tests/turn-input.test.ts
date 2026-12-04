import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Message } from 'hostlet/sdk';
import { testHost } from './helpers.ts';

/** What a member reads at a turn: what is for it first, with its floor around it; what is only to be known after. */
async function scene() {
  const t = await testHost();
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const owner = { kind: 'member', id: 'owner' } as const;
  const say = (input: Omit<Parameters<typeof t.messages.publish>[0], 'topicId'>) => t.messages.publish({ topicId: topic.id, ...input });
  const turn = async (init: {
    messages: Message[]; addressed: Message[]; trigger?: Message; append?: boolean; reply?: { replyTo?: string; thread?: string };
    opening?: boolean; recent?: Message[]; earlier?: number; skipped?: { count: number; from: number; to: number };
  }) =>
    (await t.host.runtime.serial('turn.init', {
      topicId: topic.id, member: ann, trigger: init.trigger ?? init.addressed.at(-1), messages: init.messages,
      addressed: init.addressed.map((m) => m.id), append: init.append ?? false, opening: init.opening, recent: init.recent,
      earlier: init.earlier, skipped: init.skipped, ...(init.reply ? { reply: init.reply } : {}),
    })).join('\n\n');
  return { t, ann, bob, topic, owner, say, turn };
}

test('the batch for a member comes first, grouped by floor, with how to answer each; the rest is background', async () => {
  const { t, bob, topic, owner, say, turn } = await scene();
  const me = t.members.owner().name;
  const head = say({ from: owner, content: '楼主：要不要换方案' });
  const forBob = say({ from: owner, content: '给 Bob 的一句', to: [bob.id], thread: head.id, replyTo: head.id });
  const side = say({ from: owner, content: '主线上另一件事' });
  const before = say({ from: owner, content: '同楼更早的闲话', thread: head.id, replyTo: head.id });
  const ask = say({
    from: { kind: 'member', id: bob.id }, to: [t.members.list().find((m) => m.handle === 'ann')!.id], thread: head.id, replyTo: forBob.id,
    content: `前面是背景\n@ann 请复核，结果回到 #chat-${topic.id}/${side.id} 那条\n后面还有一句`,
  });
  const later = say({ from: { kind: 'member', id: bob.id }, content: '别处的进展' });
  const after = say({ from: owner, content: '同楼之后的进展', thread: head.id, replyTo: ask.id });
  const text = await turn({ messages: [head, forBob, side, ask, later], addressed: [ask], reply: { replyTo: ask.id, thread: head.id } });
  const withFloor = await turn({ messages: [head, forBob, side, ask, later, before, after].sort((x, y) => x.seq! - y.seq!), addressed: [ask], reply: { replyTo: ask.id, thread: head.id } });
  const [floorPart, rest] = withFloor.split('[旁观背景：只需知道，不用回]');
  assert.ok(floorPart!.includes('同楼之后的进展') && rest!.includes('同楼更早的闲话'), 'a later reply in the floor stays with the item; earlier talk the item does not answer is background');

  assert.ok(text.startsWith(`[本批 1 条给你] 默认回复落在${me} 的 ${head.id} 那一楼。`), text);
  const [mine, background] = text.split('[旁观背景：只需知道，不用回]');
  assert.ok(mine!.includes(`[给你的消息 · ${me} 的 ${head.id} 那一楼]\n↳ ${me} (${head.id} · 主线) 楼主：要不要换方案`));
  assert.ok(mine!.includes(`↳ →Bob ${me} (${forBob.id} · ${head.id}) 给 Bob 的一句`), 'context identifies its recipients and floor');
  assert.ok(mine!.includes(`① Bob 找你（${ask.id}，回复 ${me} 的 ${forBob.id}）`), mine);
  assert.ok(mine!.includes(`原文提到 ${me} 的 ${side.id}`));
  assert.ok(mine!.includes(ask.content), 'the complete body, including a destination in the middle');
  assert.equal(mine!.split('@ann 请复核').length - 1, 1);
  assert.doesNotMatch(mine!, /回到：默认回复|post_message\(replyTo:|原话：/);
  assert.ok(background!.includes('主线上另一件事') && background!.includes('别处的进展'), 'other floors are background');
  assert.doesNotMatch(text, /统一答复本批/, 'one item needs no batch rule');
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
  assert.ok(text.includes(`③ ${me} 引用了你的消息（${answer.id}，回复 Ann 的 ${mine.id}）`));
  assert.match(text, /\[本批 3 条给你\] 默认回复落在主线。/);
  for (const m of [handed, sameTopic, answer]) assert.ok(text.includes(`post_message(replyTo: ${m.id})`));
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
  assert.ok(appended.includes(`① ${t.members.owner().name} asks you (${one.id})\nReply separately: post_message(replyTo: ${one.id})`), appended);
  assert.ok(appended.split('[Background: only to know, no reply needed]')[1]!.includes(`→Bob ${t.members.owner().name} (${aside.id}`), 'what neither item needs is background, with whom it was for');
  assert.doesNotMatch(appended, /answers this batch/, 'an append keeps the running turn’s reply');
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

  const reply = say({ from: owner, content: '楼里已有的一句', thread: head.id, replyTo: head.id });
  const ask = say({ from: owner, to: [ann.id], content: '楼里继续', thread: head.id, replyTo: reply.id });
  const askTwo = say({ from: owner, to: [ann.id], content: '楼里再问', thread: head.id, replyTo: ask.id });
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
  const ask = say({ from: owner, to: [ann.id], content: '楼里请处理', thread: head.id, replyTo: head.id });
  const askTwo = say({ from: owner, to: [ann.id], content: '楼里还有一件', thread: head.id, replyTo: ask.id });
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
  assert.ok(text.includes('（这一轮失败了，没有做完：backend timeout）'), text);
  await t.close();

  const english = await scene();
  english.t.host.runtime.get('i18n').setLang('en');
  const enRaw = english.say({ from: { kind: 'member', id: english.bob.id }, to: [english.ann.id], content: '' });
  const enFailed: Message = { ...enRaw, terminal: { status: 'failed', reason: 'backend timeout' } };
  const enText = await english.turn({ messages: [enFailed], addressed: [enFailed] });
  assert.ok(enText.includes('① Bob read your message, and that turn failed'), enText);
  await english.t.close();
});

test('opening recent messages join the no-reply background instead of a separate recent section', async () => {
  const { t, ann, owner, say, turn } = await scene();
  const oldOne = say({ from: owner, content: '早前第一件事' });
  const oldTwo = say({ from: owner, content: '早前第二件事' });
  const one = say({ from: owner, to: [ann.id], content: '现在第一件事' });
  const two = say({ from: owner, to: [ann.id], content: '现在第二件事' });
  const text = await turn({ messages: [one, two], addressed: [one, two], opening: true, recent: [oldOne, oldTwo], earlier: 5 });
  assert.ok(text.indexOf('[你所在的主题]') < text.indexOf('[本批 2 条给你]'), text);
  assert.ok(text.indexOf('[本批 2 条给你]') < text.indexOf('[给你的消息 · 主线]'), text);
  assert.ok(text.indexOf('[给你的消息 · 主线]') < text.indexOf('[旁观背景：只需知道，不用回]'), text);
  const background = text.split('[旁观背景：只需知道，不用回]')[1]!;
  assert.ok(background.startsWith('（更早 5 条可用 topic_read 查阅）'), background);
  assert.ok(background.includes('早前第一件事') && background.includes('早前第二件事'), background);
  assert.doesNotMatch(text, /最近聊了什么/);
  await t.close();

  const singleScene = await scene();
  const singleOld = singleScene.say({ from: singleScene.owner, content: '单条前的背景' });
  const single = singleScene.say({ from: singleScene.owner, to: [singleScene.ann.id], content: '主线上一句 directly' });
  const singleText = await singleScene.turn({ messages: [single], addressed: [single], opening: true, recent: [singleOld], earlier: 5 });
  assert.ok(singleText.startsWith('[你所在的主题]'), singleText);
  assert.ok(singleText.includes('主线上一句 directly\n\n[旁观背景：只需知道，不用回]'), singleText);
  assert.ok(singleText.includes('单条前的背景'), singleText);
  assert.doesNotMatch(singleText, /最近聊了什么/);
  await singleScene.t.close();
});

test('only addressed items carry full bodies; references and recent messages can be read by ID', async () => {
  const { t, ann, bob, owner, say, turn } = await scene();
  const longText = '第一行\n' + '📷'.repeat(90) + '只在查原文时出现';
  const head = say({ from: owner, content: '楼主' });
  const mine = say({ from: { kind: 'member', id: ann.id }, content: longText, thread: head.id });
  const aside = say({ from: owner, to: [bob.id], content: longText + '旁观尾部' });
  const recent = say({ from: owner, content: longText + '首轮尾部' });
  const ask = say({ from: owner, to: [ann.id], thread: head.id, replyTo: mine.id, content: '@ann 请确认\n' + '完整正文'.repeat(90) + '本条末尾' });
  const text = await turn({ messages: [mine, aside, ask], addressed: [ask], recent: [recent, aside], opening: true, reply: { thread: head.id } });
  assert.ok(text.includes(ask.content));
  assert.equal(text.split('@ann 请确认').length - 1, 1);
  assert.doesNotMatch(text, /只在查原文时出现|原话：|单独回复用|\uFFFD/);
  for (const m of [mine, aside, recent]) {
    const lines = text.split('\n').filter((line) => line.startsWith('↳') && line.includes(m.id));
    assert.equal(lines.length, 1, m.id);
    assert.ok(lines[0]!.endsWith('…'));
    assert.ok([...lines[0]!.slice(lines[0]!.lastIndexOf(') ') + 2)].length <= 61);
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
