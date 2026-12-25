import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { SessionGoneError } from '../src/core/types.ts';
import type { Adapter, InstanceEvent } from '../src/core/types.ts';
import type { ContextBlock } from '../src/core/topics.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import { fitOpening, openingText } from '../src/plugins/prompt/opening.ts';
import { registerMessageSearchText } from '../src/core/message-search.ts';
import { dropAutoHandoff, memberNotes } from '../scripts/drop-auto-handoff.ts';
import { Phase } from '../src/sdk/hooks.ts';
import { mention, runSessionMcp, testHost, until } from './helpers.ts';

type T = Awaited<ReturnType<typeof testHost>>;

async function callMemberTool(t: T, topicId: string, memberId: string, name: string, args: unknown, server = 'hostlet') {
  const member = t.members.get(memberId)!;
  const servers = await runSessionMcp(t.host.runtime, { topicId, member });
  const { url, headers } = servers.find((s) => s.name === server)!;
  const res = await fetch(url!, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const result = ((await res.json()) as { result: { content: { text: string }[]; isError?: boolean } }).result;
  return { text: result.content[0]!.text, isError: result.isError === true };
}

async function fixture(adapter = 'echo', plugins: Plugin[] = []) {
  const t = await testHost(undefined, plugins);
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter });
  const topic = t.topics.create({ title: '交接' });
  const file = join(topic.dir, 'handoff', 'ann.md');
  const seal = async (body: Record<string, unknown> = {}) => {
    const response = await fetch(`${t.host.url}/api/topics/${topic.id}/seal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ memberId: member.id, ...body }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return JSON.parse(text) as { sessionId?: string; mode?: string };
  };
  const turns = (n: number, what: string) => until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === n, what);
  return { t, member, topic, file, seal, turns };
}

function controlledPlugin(name = 'handoff-controlled') {
  let seq = 0;
  let nextUsage: { contextUsed: number; contextSize: number } | undefined;
  const goneSessions = new Set<string>();
  let hold: { emit: (event: InstanceEvent) => void; turnId: string } | null | undefined;
  let startGate: PromiseWithResolvers<void> | undefined;
  let startEntered = 0;
  const adapter: Adapter = {
    title: name,
    protocols: ['openai'],
    applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
    open({ emit }) {
      let activeTurn: string | undefined;
      return {
        async start(input) {
          startEntered++;
          if (startGate) await startGate.promise;
          if (input.sessionId && goneSessions.has(input.sessionId)) throw new SessionGoneError(`session ${input.sessionId} gone`);
          const session = input.sessionId ?? `${name}-${++seq}`;
          emit({ type: 'session', id: session });
          return session;
        },
        send(input) {
          activeTurn = input.turnId;
          if (hold === null) {
            hold = { emit, turnId: input.turnId };
            return;
          }
          emit({ type: 'text', turn: input.turnId, delta: '好的' });
          if (nextUsage) emit({ type: 'usage', turn: input.turnId, usage: nextUsage });
          nextUsage = undefined;
          activeTurn = undefined;
          emit({ type: 'turn_end', turn: input.turnId, outcome: 'completed' });
        },
        async interrupt() {
          if (!activeTurn) return;
          const turn = activeTurn;
          activeTurn = undefined;
          emit({ type: 'turn_end', turn, outcome: 'canceled', error: '用户取消' });
        },
        answer() {},
        async stop() {},
      };
    },
  };
  const plugin: Plugin = {
    name,
    start(ctx) {
      ctx.implement('adapter', { name: name, adapter: adapter });
    },
  };
  return {
    plugin,
    goneSessions,
    useNext(usage: { contextUsed: number; contextSize: number }) { nextUsage = usage; },
    holdNext() { hold = null; },
    waiting: () => hold,
    pauseStart() { startGate = Promise.withResolvers<void>(); },
    releaseStart() { startGate?.resolve(); startGate = undefined; },
    startCount: () => startEntered,
    releaseHold(text = '', usage?: { contextUsed: number; contextSize: number }) {
      const current = hold;
      assert.ok(current);
      hold = undefined;
      if (text) current.emit({ type: 'text', turn: current.turnId, delta: text });
      if (usage) current.emit({ type: 'usage', turn: current.turnId, usage });
      current.emit({ type: 'turn_end', turn: current.turnId, outcome: 'completed' });
    },
  };
}

/** Where each part of an opening starts, -1 when it is not there. */
const sections = (text: string) => ({
  pickup: text.indexOf('[接手点'),
  topic: text.indexOf('[你所在的主题]'),
  resume: text.indexOf('[续接'),
});

test('a manual seal ends the session directly and the next opening says when, why and how to look it up', async (tCtx) => {
  const { t, member, topic, seal, turns } = await fixture('echo');
  tCtx.after(() => t.close());

  t.say(topic.id, `${mention('ann')} 第一轮`);
  await turns(1, 'first turn');
  const s1 = t.instances.session(topic.id, member.id)!;
  assert.ok(s1);
  const first = t.turnInput(t.a2a.turns(topic.id)[0]);
  assert.equal(sections(first).resume, -1, 'a member new to the topic has no resume section');
  assert.equal(sections(first).pickup, -1, 'nor anything to pick up');
  assert.ok(sections(first).topic >= 0);
  const publicBefore = t.messages.page(topic.id).length;

  assert.deepEqual(await seal(), { sessionId: s1 });
  assert.equal(t.instances.session(topic.id, member.id), undefined);
  assert.equal(t.a2a.turns(topic.id).length, 1, 'sealing runs no extra turn');
  assert.equal(t.messages.page(topic.id).length, publicBefore, 'and posts nothing');
  assert.deepEqual(t.instances.sessionEnds(topic.id).map(({ sessionId, reason }) => ({ sessionId, reason })), [{ sessionId: s1, reason: 'sealed' }]);
  assert.equal(t.participants(topic.id).find((item) => item.memberId === member.id)!.state, 'sealed');

  t.say(topic.id, `${mention('ann')} 继续`);
  await turns(2, 'opening turn');
  const opening = t.a2a.turns(topic.id)[0]!;
  assert.notEqual(opening.sessionId, s1);
  const openingInput = t.turnInput(opening);
  const at = sections(openingInput);
  assert.ok(at.topic > 0 && at.resume > at.topic, openingInput);
  assert.match(openingInput.slice(0, at.topic), /在主线找你/, '① comes before the scene');
  assert.match(openingInput, /原因：手动封存或成员交接（sealed）/);
  assert.ok(openingInput.includes(`channel.turns({ id: "${topic.id}", memberId: "${member.id}", sessionId: "${s1}", summary: true })`));
});

test('the context threshold seals the session the turn used, and only while it is still current', async (tCtx) => {
  const client = controlledPlugin('threshold-client');
  const { t, member, topic, seal, turns } = await fixture('threshold-client', [client.plugin]);
  tCtx.after(() => t.close());

  client.useNext({ contextUsed: 50, contextSize: 100 });
  t.say(topic.id, `${mention('ann')} 未到阈值`);
  await turns(1, 'first turn');
  const s1 = t.instances.session(topic.id, member.id)!;
  assert.ok(s1);

  client.useNext({ contextUsed: 90, contextSize: 100 });
  t.say(topic.id, `${mention('ann')} 到阈值`);
  await turns(2, 'threshold turn');
  await until(() => t.instances.session(topic.id, member.id) === undefined, 'threshold seal');
  assert.deepEqual(t.instances.sessionEnds(topic.id).map(({ sessionId, reason }) => ({ sessionId, reason })), [{ sessionId: s1, reason: 'threshold' }]);
  assert.equal(t.participants(topic.id).find((item) => item.memberId === member.id)!.state, 'sealed', 'threshold counts as sealed');

  t.say(topic.id, `${mention('ann')} 新会话`);
  await turns(3, 'opening after threshold');
  const s2 = t.instances.session(topic.id, member.id)!;
  assert.notEqual(s2, s1);
  assert.match(t.turnInput(t.a2a.turns(topic.id)[0]), /原因：上下文到达封存阈值（threshold）/);

  // Sealed by hand while the turn runs: the turn's own session is no longer current, so the threshold leaves it.
  client.holdNext();
  t.say(topic.id, `${mention('ann')} 长任务`);
  await until(() => !!client.waiting(), 'held turn');
  await seal();
  client.releaseHold('收尾', { contextUsed: 95, contextSize: 100 });
  await turns(4, 'held turn ends');
  assert.deepEqual(t.instances.sessionEnds(topic.id).filter((end) => end.sessionId === s2).map((end) => end.reason), ['sealed']);
});

test('sealing during an active turn retires the instance and the next turn opens a fresh session', async (tCtx) => {
  const client = controlledPlugin('active-seal');
  const { t, member, topic, seal, turns } = await fixture('active-seal', [client.plugin]);
  tCtx.after(() => t.close());

  client.holdNext();
  t.say(topic.id, `${mention('ann')} 活动中的长任务`);
  await until(() => !!client.waiting(), 'active turn running');
  const live = t.instances.session(topic.id, member.id)!;
  assert.deepEqual(await seal(), { sessionId: live });
  assert.equal(t.instances.session(topic.id, member.id), undefined);

  client.releaseHold('活动回合收尾');
  await until(() => !t.a2a.live(topic.id).length && t.instances.list().length === 0, 'retired instance stopped after turn end');
  assert.equal(t.instances.session(topic.id, member.id), undefined, 'the old session is not written back');

  t.say(topic.id, `${mention('ann')} 封存后的下一轮`);
  await turns(2, 'next turn');
  const next = t.a2a.turns(topic.id)[0]!;
  assert.notEqual(next.sessionId, live);
  assert.ok(t.turnInput(next).includes(`会话 ${live}`));
});

test('switching adapter or account ends the session with that reason and writes no file', async (tCtx) => {
  const clientA = controlledPlugin('adapter-a');
  const clientB = controlledPlugin('adapter-b');
  const { t, member, topic, file, turns } = await fixture('adapter-a', [clientA.plugin, clientB.plugin]);
  tCtx.after(() => t.close());

  t.say(topic.id, `${mention('ann')} 先做一轮`);
  await turns(1, 'first turn');
  const s1 = t.instances.session(topic.id, member.id)!;
  t.members.save({ ...member, adapter: 'adapter-b' });
  assert.deepEqual(t.instances.sessionEnds(topic.id).map(({ sessionId, reason }) => ({ sessionId, reason })), [{ sessionId: s1, reason: 'adapter' }]);
  assert.equal(existsSync(file), false);
  assert.notEqual(t.participants(topic.id).find((item) => item.memberId === member.id)!.state, 'sealed');

  t.say(topic.id, `${mention('ann')} 用新客户端继续`);
  await turns(2, 'opening on adapter-b');
  const opening = t.turnInput(t.a2a.turns(topic.id)[0]);
  assert.match(opening, /原因：切换客户端（adapter）/);
  assert.ok(opening.includes(`会话 ${s1}`));

  const entry = t.host.runtime.get('entry');
  const key = (await entry.invoke('keys.save', { name: 'Key B', protocol: 'openai', apiKey: 'sk-b' })) as { id: string };
  const s2 = t.instances.session(topic.id, member.id)!;
  t.members.save({ ...t.members.get(member.id)!, key: key.id });
  t.say(topic.id, `${mention('ann')} 换账号继续`);
  await turns(3, 'opening on the new key');
  assert.match(t.turnInput(t.a2a.turns(topic.id)[0]), new RegExp(`原因：切换账号（account），会话 ${s2}`));
});

test('a session that is gone opens a replacement whose resume section says so', async (tCtx) => {
  const client = controlledPlugin('gone-client');
  const { t, member, topic, turns } = await fixture('gone-client', [client.plugin]);
  tCtx.after(() => t.close());

  t.say(topic.id, `${mention('ann')} 首轮`);
  await turns(1, 'first turn');
  const s1 = t.instances.session(topic.id, member.id)!;
  await t.instances.stop({ topicId: topic.id, memberId: member.id }, { force: false });
  client.goneSessions.add(s1);
  t.say(topic.id, `${mention('ann')} 续接丢失的会话`);
  await turns(2, 'replacement opening');
  const opening = t.a2a.turns(topic.id)[0]!;
  assert.notEqual(opening.sessionId, s1);
  assert.match(t.turnInput(opening), new RegExp(`原因：原会话已不存在（gone），会话 ${s1}`));
});

test('handoff_now notes reach the next opening only, and go when a later session ends without notes', async (tCtx) => {
  const { t, member, topic, file, seal, turns } = await fixture('echo');
  tCtx.after(() => t.close());

  t.say(topic.id, `${mention('ann')} 先建立会话`);
  await turns(1, 'first turn');
  const s1 = t.instances.session(topic.id, member.id)!;
  t.say(topic.id, `${mention('ann')} 本轮结束前留笔记\n!slow 80`);
  await until(() => t.a2a.live(topic.id).length === 1, 'turn running');
  const notes = '目标：完成发布。\n下一步：等待复核合入。';
  assert.equal((await callMemberTool(t, topic.id, member.id, 'handoff_now', { notes })).isError, false);
  assert.equal(readFileSync(file, 'utf8'), `session: ${s1}\n${notes}\n`);
  await until(() => !t.a2a.live(topic.id).length && t.instances.session(topic.id, member.id) === undefined, 'sealed after the turn');
  assert.deepEqual(t.instances.sessionEnds(topic.id).map(({ sessionId, reason }) => ({ sessionId, reason })), [{ sessionId: s1, reason: 'sealed' }]);
  assert.ok(existsSync(file), 'the notes stay with the session they were written in');

  t.say(topic.id, `${mention('ann')} 第二段`);
  await turns(3, 'second session');
  const second = t.turnInput(t.a2a.turns(topic.id)[0]);
  assert.ok(second.includes(notes), second);
  assert.ok(second.indexOf(notes) > sections(second).resume);

  await seal();
  assert.equal(existsSync(file), false, 'the second session ended without notes: the old ones go');
  t.say(topic.id, `${mention('ann')} 第三段`);
  await turns(4, 'third session');
  assert.ok(!t.turnInput(t.a2a.turns(topic.id)[0]).includes('目标：完成发布'));
});

test('the opening puts this batch first, then what the member has open here, the topic, and the last session', async (tCtx) => {
  const t = await testHost();
  tCtx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: '开场' });
  const other = t.topics.create({ title: '别处' });
  const entry = t.host.runtime.get('entry');
  const cards = t.host.runtime.get('cards');
  const idle = (n: number) => until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === n, `turn ${n}`);

  t.say(topic.id, `${mention('ann')} 第一轮`);
  await idle(1);
  const s1 = t.instances.session(topic.id, ann.id)!;
  await entry.invoke('instances.seal', { id: topic.id, memberId: ann.id });
  t.say(other.id, `${mention('ann')} 别处的一轮`);
  await until(() => !t.a2a.live(other.id).length && t.a2a.turns(other.id).length === 1, 'turn elsewhere');
  await entry.invoke('instances.seal', { id: other.id, memberId: ann.id });

  t.a2a.hold(true);
  const asked = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '做这件事' });
  assert.match((await callMemberTool(t, topic.id, ann.id, 'plan_note', { title: '我名下的活', state: 'doing', message: asked.id }, 'plans')).text, /我名下的活/);
  const plans = await entry.invoke('plans.list', { topic: topic.id }) as { id: string; title: string }[];
  const mine = plans.find((plan) => plan.title === '我名下的活')!;
  await callMemberTool(t, topic.id, ann.id, 'plan_set', { id: mine.id, waiting: { on: '@bob', why: '等复核' } }, 'plans');
  await entry.invoke('plans.note', { title: '别人的活', topic: topic.id, state: 'later', message: asked.id });
  // The owner is asked, through a virtual sender: the card's `by` says who asked.
  const approval = cards.send({ topicId: topic.id, from: { kind: 'system', id: 'tester' }, card: { kind: 'approval', title: '我提请的审批', by: ann.id, items: [{ title: '改一项' }] } });
  const unrelated = cards.send({ topicId: topic.id, from: { kind: 'system', id: 'tester' }, card: { kind: 'approval', title: 'Bob 提请的审批', by: bob.id, items: [{ title: '改一项' }] } });
  const quorum = cards.send({ topicId: topic.id, from: { kind: 'system', id: 'tester' }, card: { kind: 'approval', title: '邀我会签', items: [{ title: '签' }], quorum: { need: 1, who: [ann.id], openedAt: Date.now() } } });
  const longCommand = `"${process.execPath}" -e "setTimeout(() => {}, 30000)"`;
  const { id: jobId } = await entry.invoke('instances.job_start', { topicId: topic.id, command: longCommand, memberId: ann.id }) as { id: string };
  tCtx.after(() => entry.invoke('instances.job_stop', { id: jobId }).catch(() => {}));
  t.a2a.hold(false);

  t.say(topic.id, `${mention('ann')} 继续`);
  await until(() => !t.a2a.live(topic.id).length && t.instances.session(topic.id, ann.id) !== undefined, 'ann opening');
  const all = t.a2a.turns(topic.id, { memberId: ann.id });
  // The quorum card wakes ann as soon as delivery resumes: that turn is the opening.
  const text = t.turnInput(all.find((turn) => turn.sessionId !== all.at(-1)!.sessionId && t.turnInput(turn).includes('[你所在的主题]')));
  const at = sections(text);
  assert.ok(at.pickup > 0 && at.topic > at.pickup && at.resume > at.topic, text);
  assert.match(text.slice(0, at.pickup), /本批|找你/, '① comes first');
  const pickup = text.slice(at.pickup, at.topic);
  const scene = text.slice(at.topic, at.resume);
  const resume = text.slice(at.resume, text.indexOf('\n---\n', at.resume));
  assert.ok(pickup.includes(mine.id) && pickup.includes('在等 Bob：等复核'), pickup);
  assert.ok(pickup.includes(`#chat-${topic.id}/${approval.id}`) && pickup.includes('我发起的「我提请的审批」'), 'the asker is read from card.by');
  assert.ok(!pickup.includes(unrelated.id));
  assert.ok(pickup.includes(`「邀我会签」邀我会签`) && pickup.includes(quorum.id));
  assert.ok(pickup.includes(jobId), 'a job that tells ann is ann’s to pick up');
  assert.ok(!scene.includes(mine.id), 'my plans are not listed again under the topic');
  assert.ok(scene.includes('别人的活') && scene.includes('另有我名下 1 条见接手点'));
  assert.ok(resume.includes(`会话 ${s1}`), 'the resume section is this topic’s last session');
  assert.ok(!resume.includes(t.instances.sessionEnds(other.id)[0]!.sessionId), 'not another topic’s');

  t.say(topic.id, `${mention('bob')} 你也来`);
  await until(() => !t.a2a.live(topic.id).length && t.instances.session(topic.id, bob.id) !== undefined, 'bob opening');
  const bobText = t.turnInput(t.a2a.turns(topic.id, { memberId: bob.id })[0]);
  assert.equal(sections(bobText).resume, -1, 'another member’s ended session is not bob’s to resume');
  assert.ok(!bobText.slice(0, sections(bobText).topic).includes(approval.id));
});

test('an opening over budget drops resume, then the end of the topic, then pick-up, saying what was left out', () => {
  const heads = { pickup: '[接手点]', topic: '[你所在的主题]', resume: '[续接]' };
  const long = (text: string) => `- ${text}${'。'.repeat(40)}`;
  const plans: ContextBlock = { section: 'pickup', title: '我名下的规划', lines: [long('规划一')], keep: true };
  const cards: ContextBlock = { section: 'pickup', title: '卡片', lines: [long('卡一'), long('卡二')], more: '用 topic_read 查' };
  const head: ContextBlock = { section: 'topic', lines: ['主题：「开场」\n主题目录：/x'], keep: true };
  const refs: ContextBlock = { section: 'topic', title: '引用的主题', lines: [long('引用一'), long('引用二')], more: '用 topic_about 查' };
  const works: ContextBlock = { section: 'topic', title: '产物', lines: [long('产物一'), long('产物二'), long('产物三')], more: '用 works.list 查' };
  const resume: ContextBlock = { section: 'resume', title: '上一段会话', lines: [long('结束于某时'), long('回查写法')], more: '用 channel.turns 回查' };
  const blocks = [plans, cards, head, refs, works, resume];
  const cuts = (budget: number) => fitOpening(blocks, heads, budget).map((item) => item.cut);
  const full = [...openingText(fitOpening(blocks, heads, Infinity), heads)].length;

  assert.deepEqual(cuts(full), [0, 0, 0, 0, 0, 0]);
  assert.deepEqual(cuts(full - 1), [0, 0, 0, 0, 0, 1], 'resume goes first');
  const noResume = [...openingText(blocks.map((block) => ({ block, cut: block === resume ? 2 : 0 })), heads)].length;
  const tail = cuts(noResume - 1);
  assert.equal(tail[5], 2);
  assert.ok(tail[4]! > 0, 'then the end of the topic');
  assert.deepEqual([tail[0], tail[1], tail[2], tail[3]], [0, 0, 0, 0]);
  const all = fitOpening(blocks, heads, 1);
  assert.deepEqual(all.map((item) => item.cut), [0, 2, 0, 2, 3, 2], 'pick-up last; kept blocks stay whole');
  const text = openingText(all, heads);
  assert.ok(text.includes(long('规划一')) && text.includes('主题目录：/x'));
  assert.ok(text.includes('产物：\n（另有 3 项，用 works.list 查）'));
  assert.ok(text.includes('卡片：\n（另有 2 项，用 topic_read 查）'));
  assert.ok(text.includes('上一段会话：\n（另有 2 项，用 channel.turns 回查）'));
});

test('referenced topics cut from an opening are not counted as sent, so the next turn sends them', async (tCtx) => {
  const t = await testHost();
  tCtx.after(() => t.close());
  t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const ref = t.topics.create({ title: 'Source', summary: 'REF_CUT_SUMMARY' });
  const topic = t.topics.create({ title: 'Target', refs: [{ topicId: ref.id }] });
  const res = await fetch(`${t.host.url}/api/config`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scope: 'plugin:prompt', updates: { openingBudget: '1' } }),
  });
  assert.equal(res.status, 200, await res.text());

  t.say(topic.id, `${mention('ann')} 第一轮`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 1, 'opening');
  const opening = t.turnInput(t.a2a.turns(topic.id)[0]);
  assert.ok(!opening.includes(`（${ref.id}）`), opening);
  assert.ok(opening.includes('引用的主题（需要时可按编号用 topic_about 读摘要）：\n（另有 1 项，用 topic_about 查看各主题）'), opening);
  assert.ok(opening.includes(`主题目录：${topic.dir}`), 'the topic location is kept');

  t.say(topic.id, `${mention('ann')} 第二轮`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 2, 'next turn');
  const next = t.turnInput(t.a2a.turns(topic.id)[0]);
  assert.ok(next.includes('主题上下文有变化') && next.includes(`新增：「Source」（${ref.id}）`), next);
});

test('topic_about renders only the topic section of the shared context', async (tCtx) => {
  const t = await testHost();
  tCtx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: '说明' });
  await t.host.runtime.load({
    name: 'blocks', start(ctx) {
      ctx.use({
        phase: Phase.TOPIC_CONTEXT,
        handle(topicCtx) {
          topicCtx.appendBlock([
            { section: 'topic', title: '结构化', lines: ['- 第一条', '- 第二条'], more: '用 x 查' },
            { section: 'pickup', lines: ['PICKUP_ONLY'] },
            { section: 'resume', lines: ['RESUME_ONLY'] },
          ]);
        },
        get: () => ({ title: 'test blocks' }),
      });
    },
  });
  const { text: rendered } = await callMemberTool(t, topic.id, ann.id, 'topic_about', { id: topic.id });
  assert.ok(rendered.includes('结构化：\n- 第一条\n- 第二条'), rendered);
  assert.ok(!rendered.includes('PICKUP_ONLY') && !rendered.includes('RESUME_ONLY'));
});

test('the offline script strips automatic handoff parts and withdraws undelivered seal requests', async () => {
  assert.equal(memberNotes('[宿主自动结构化交接]\n- 原因'), '');
  assert.equal(memberNotes('手写\n\n---\n\n[宿主自动结构化交接]\n- 原因'), '手写');
  assert.equal(memberNotes('只有手写'), '只有手写');

  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: '旧数据' });
  t.a2a.hold(true);
  const notice = t.messages.publish({ topicId: topic.id, from: { kind: 'system', id: '会话续接' }, content: 'Ann 已记录本主题的进度并封存客户端会话。' });
  const request = t.a2a.send({ topicId: topic.id, from: { kind: 'system', id: '会话续接' }, targets: [ann.id], visibility: [ann.id], content: '当前客户端会话即将封存。' }).message;
  assert.ok(t.a2a.pending({ topicId: topic.id, memberId: ann.id }).some((u) => u.messageId === request.id));
  mkdirSync(join(topic.dir, 'handoff'), { recursive: true });
  writeFileSync(join(topic.dir, 'handoff', 'ann.md'), '手写\n\n---\n\n[宿主自动结构化交接]\n- 原因\n');
  writeFileSync(join(topic.dir, 'handoff', 'bob.md'), '[宿主自动结构化交接]\n- 原因\n');
  const home = t.home;
  const topicsDir = join(topic.dir, '..');
  await t.close(true);
  after(() => rm(home, { recursive: true, force: true }));

  const preview = dropAutoHandoff(home, topicsDir);
  assert.deepEqual(preview, { requests: [request.id], stripped: 1, removed: 1 });
  assert.ok(existsSync(join(topic.dir, 'handoff', 'bob.md')), 'a preview changes nothing');
  const applied = dropAutoHandoff(home, topicsDir, { apply: true });
  assert.deepEqual(applied.requests, [request.id]);
  assert.equal(readFileSync(join(topic.dir, 'handoff', 'ann.md'), 'utf8'), '手写\n');
  assert.equal(existsSync(join(topic.dir, 'handoff', 'bob.md')), false);
  const db = new DatabaseSync(join(home, 'hostlet.db'), { readOnly: true });
  assert.deepEqual({ ...db.prepare('SELECT deleted_by FROM messages WHERE id = ?').get(request.id) }, { deleted_by: 'handoff' });
  assert.deepEqual({ ...db.prepare('SELECT deleted_by FROM messages WHERE id = ?').get(notice.id) }, { deleted_by: null }, 'historical notices without addressees are untouched');
  assert.equal(db.prepare('SELECT 1 FROM a2a_addressed WHERE message_id = ? AND read_at IS NULL').get(request.id), undefined);
  db.close();
  assert.ok(readFileSync(join(topic.dir, 'channel.jsonl'), 'utf8').includes(`"op":"delete","id":"${request.id}"`));
  assert.deepEqual(dropAutoHandoff(home, topicsDir), { requests: [], stripped: 0, removed: 0 }, 'a second run finds nothing');

  // Reopen the host on the cleaned home: the withdrawn seal request must not fire; only the next real delivery opens a session.
  const reopened = await testHost(home);
  try {
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(reopened.a2a.turns(topic.id).length, 0, 'withdrawn seal request does not run after restart');
    assert.equal(reopened.instances.session(topic.id, ann.id), undefined);
    reopened.say(topic.id, `${mention('ann')} 重启后首轮真实投递`);
    await until(() => !reopened.a2a.live(topic.id).length && reopened.a2a.turns(topic.id).length === 1, 'first real delivery opens a session');
    assert.ok(reopened.instances.session(topic.id, ann.id));
  } finally {
    await reopened.close(true);
  }
});

test('opening in another floor omits earlier floor replies and hides scoped background jobs from public turns', async (tCtx) => {
  const t = await testHost();
  tCtx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: '隔离' });
  const entry = t.host.runtime.get('entry');
  const idle = (n: number) => until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === n, `turn ${n}`);

  const floorA = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: 'A楼话题' });
  const floorB = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: 'B楼话题' });
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [ann.id], replyTo: floorA.id, content: '@ann FLOOR_A_SECRET_REPLY' });
  await idle(1);

  const scopedMsg = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, visibility: [ann.id], content: '私密任务起点' });
  const longCommand = `"${process.execPath}" -e "setTimeout(() => {}, 30000)"`;
  const scopedJobId = t.host.runtime.get('background').start({ topicId: topic.id, command: longCommand, memberId: ann.id, startedMessageId: scopedMsg.id });
  tCtx.after(() => entry.invoke('instances.job_stop', { id: scopedJobId }).catch(() => {}));

  await entry.invoke('instances.seal', { id: topic.id, memberId: ann.id });
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [ann.id], replyTo: floorB.id, content: '@ann B楼新开' });
  await idle(2);

  const opening = t.turnInput(t.a2a.turns(topic.id)[0]);
  assert.ok(!opening.includes('FLOOR_A_SECRET_REPLY'), 'Floor A reply body must not appear in Floor B opening');
  assert.ok(!opening.includes(scopedJobId), 'a background job started from a scoped message must not leak into a public opening');
});

test('the default opening budget holds with many ordinary assigned plans', async (tCtx) => {
  const t = await testHost();
  tCtx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: '开场预算' });
  const source = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '待验项目' });
  const entry = t.host.runtime.get('entry');
  const caller = { member: ann, topicId: topic.id };
  for (let index = 1; index <= 48; index++) {
    const title = `待验 ${index} ${'检查任务边界与回执'.repeat(8)}`;
    await entry.invoke('plans.note', { title, state: 'doing', message: source.id }, caller);
  }
  t.say(topic.id, `${mention('ann')} 继续`);
  await until(() => t.a2a.turns(topic.id).some(({ status }) => status === 'completed'), 'first delivered turn');
  const input = t.turnInput(t.a2a.turns(topic.id).find(({ status }) => status === 'completed'));
  const start = input.indexOf('[接手点');
  const end = input.indexOf('\n\n---\n\n', start);
  assert.ok(start >= 0 && end > start);
  const body = input.slice(start, end);
  const characters = [...body].length;
  assert.ok(characters <= 6000, `sections ②③④ measure ${characters} characters against a 6000-character budget`);
  assert.ok(body.includes('我名下的规划：\n- 待验 1 '), 'keeps leading assigned plans as pick-up clues');
  assert.match(body, /（另有 \d+ 项，用 plan_list\(topic: "top_[a-z0-9]+"\) 查看）/);
  assert.ok(body.includes(`主题目录：${topic.dir}`), 'preserves topic locator');
});

test('an interrupted offline withdrawal heals both channel.jsonl and SQLite on retry', async (tCtx) => {
  const t = await testHost();
  tCtx.after(() => rm(t.home, { recursive: true, force: true }));
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: '迁移续跑' });
  t.a2a.hold(true);
  const req1 = t.a2a.send({
    topicId: topic.id, from: { kind: 'system', id: '会话续接' }, targets: [ann.id],
    visibility: [ann.id], content: '当前客户端会话即将封存。',
  }).message;
  const req2 = t.a2a.send({
    topicId: topic.id, from: { kind: 'system', id: '会话续接' }, targets: [ann.id],
    visibility: [ann.id], content: '当前客户端会话即将封存。',
  }).message;
  await t.close(true);
  const topicsDir = join(topic.dir, '..');
  const channel = join(topic.dir, 'channel.jsonl');

  // Simulate req2 already marked deleted in SQLite by an earlier interrupted run without a channel tombstone.
  const db = new DatabaseSync(join(t.home, 'hostlet.db'));
  registerMessageSearchText(db);
  db.prepare('UPDATE a2a_addressed SET read_at = ? WHERE message_id = ?').run(Date.now(), req2.id);
  db.prepare('UPDATE messages SET deleted_at = ?, deleted_by = ? WHERE id = ?').run(Date.now(), 'handoff', req2.id);
  db.close();

  renameSync(channel, channel + '.fixture');
  mkdirSync(channel);
  try {
    assert.throws(() => dropAutoHandoff(t.home, topicsDir, { apply: true }), { code: 'EISDIR' });
  } finally {
    rmdirSync(channel);
    renameSync(channel + '.fixture', channel);
  }

  const applied = dropAutoHandoff(t.home, topicsDir, { apply: true });
  assert.deepEqual(new Set(applied.requests), new Set([req1.id, req2.id]));
  const events = readFileSync(channel, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  assert.equal(events.filter((e) => e.op === 'delete' && e.id === req1.id).length, 1);
  assert.equal(events.filter((e) => e.op === 'delete' && e.id === req2.id).length, 1);
  assert.deepEqual(dropAutoHandoff(t.home, topicsDir), { requests: [], stripped: 0, removed: 0 }, 'clean after retry');
});

test('a background job from a discarded scoped turn stays hidden, and a vanished origin omits the command', async (tCtx) => {
  // Keep both commands running across platforms: Windows cmd.exe has neither `sleep` nor `#` comments,
  // and a job that exits at once reports completion in an extra turn the strict `idle(3)` below counts.
  const secretCmd = `node -e "setTimeout(() => {}, 60000) // SECRET_SCOPED_CMD"`;
  const vanishedCmd = `node -e "setTimeout(() => {}, 60000) // SECRET_VANISHED_CMD"`;
  const client = controlledPlugin('job-noreply');
  const t = await testHost(undefined, [client.plugin]);
  tCtx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'job-noreply' });
  const topic = t.topics.create({ title: '后台来源隔离' });
  const entry = t.host.runtime.get('entry');
  const idle = (n: number) => until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === n, `turn ${n}`);

  // Turn 1: scoped turn launches a job via job_start and finishes NO_REPLY, retaining the private reply.
  client.holdNext();
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [ann.id], visibility: [ann.id, 'owner'], content: '@ann 秘密后台任务' });
  await until(() => !!client.waiting(), 'scoped turn running');
  const livePlaceholder = t.a2a.live(topic.id)[0]!.messageId;
  const started = await callMemberTool(t, topic.id, ann.id, 'job_start', { command: secretCmd });
  assert.equal(started.isError, false, started.text);
  const scopedJobId = started.text.match(/job_[a-z0-9]+/)?.[0];
  assert.ok(scopedJobId, started.text);
  tCtx.after(() => entry.invoke('instances.job_stop', { id: scopedJobId }).catch(() => {}));
  client.releaseHold('NO_REPLY');
  await idle(1);
  assert.equal(t.messages.stored(livePlaceholder)?.content, '');
  assert.equal(t.messages.get(livePlaceholder), undefined, 'the empty reply keeps its audience');

  // Also start a job whose startedMessageId does not resolve to any stored message (vanished/unknown origin).
  const vanishedJobId = t.host.runtime.get('background').start({
    topicId: topic.id, command: vanishedCmd, memberId: ann.id, startedMessageId: 'msg_vanished_placeholder',
  });
  tCtx.after(() => entry.invoke('instances.job_stop', { id: vanishedJobId }).catch(() => {}));

  await entry.invoke('instances.seal', { id: topic.id, memberId: ann.id });
  t.say(topic.id, `${mention('ann')} 公开开场`);
  await idle(2);
  const publicOpening = t.turnInput(t.a2a.turns(topic.id)[0]);
  const publicScene = publicOpening.slice(0, publicOpening.indexOf('\n\n---\n\n'));
  assert.ok(!publicScene.includes(scopedJobId) && !publicScene.includes('SECRET_SCOPED_CMD'),
    'job started in a NO_REPLY scoped turn must stay hidden in a public opening');
  assert.ok(publicScene.includes(vanishedJobId), 'unknown-origin job still lists its job id');
  assert.ok(!publicScene.includes('SECRET_VANISHED_CMD'), 'unknown-origin job must omit its command text');

  // Opening again inside the same restricted scope does include the scoped job.
  await entry.invoke('instances.seal', { id: topic.id, memberId: ann.id });
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [ann.id], visibility: [ann.id, 'owner'], content: '@ann 同范围再开' });
  await idle(3);
  const scopedOpening = t.turnInput(t.a2a.turns(topic.id)[0]);
  const scopedScene = scopedOpening.slice(0, scopedOpening.indexOf('\n\n---\n\n'));
  assert.ok(scopedScene.includes(scopedJobId) && scopedScene.includes('SECRET_SCOPED_CMD'),
    'same-scope opening retains the scoped job');
});

test('a single overlong keep line or waiting reason stays within budget while preserving locatable prefixes', async (tCtx) => {
  // Direct fitOpening unit check: an overlong single keep line is shortened from its tail while keeping its locatable prefix.
  const heads = { pickup: '[接手点]', topic: '[你所在的主题]', resume: '[续接]' };
  const keepLine = `- 核心规划（plan_keep123）：在做 · 在等 Bob：${'说明'.repeat(4000)}`;
  const fitted = fitOpening([
    { section: 'pickup', title: '我名下的规划', lines: [keepLine], keep: true },
    { section: 'topic', lines: ['主题：「开场」\n主题目录：/x'], keep: true },
  ], heads, 600);
  const rendered = openingText(fitted, heads);
  assert.ok([...rendered].length <= 600, `expected <= 600 chars, got ${[...rendered].length}`);
  assert.ok(rendered.includes('plan_keep123') && rendered.includes('在等 Bob') && rendered.includes('…'));
  assert.ok(rendered.includes('主题目录：/x'));

  // End-to-end check with a single plan carrying a very long waiting reason.
  const t = await testHost();
  tCtx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: '开场预算' });
  const source = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '待确认事项' });
  const entry = t.host.runtime.get('entry');
  const caller = { member: ann, topicId: topic.id };
  const plan = await entry.invoke('plans.note', { title: '等复核验收清单', state: 'doing', message: source.id }, caller) as { id: string };
  const why = '等待复核验收清单中待确认项目，'.repeat(480) + '完成后继续。';
  await entry.invoke('plans.set', { id: plan.id, waiting: { on: bob.id, why } }, caller);

  t.say(topic.id, `${mention('ann')} 继续`);
  await until(() => t.a2a.turns(topic.id).some(({ status }) => status === 'completed'), 'first delivered turn');
  const turn = t.a2a.turns(topic.id).find(({ status }) => status === 'completed')!;
  const turnInput = t.turnInput(turn);
  const start = turnInput.indexOf('[接手点');
  const end = turnInput.indexOf('\n\n---\n\n', start);
  assert.ok(start >= 0 && end > start);
  const opening = turnInput.slice(start, end);
  assert.ok(opening.includes(plan.id) && opening.includes('在等 Bob'), 'keeps plan id and waiting target');
  assert.ok([...opening].length <= 6000, `one plan produced ${[...opening].length} chars against 6000 budget`);
});

test('offline withdrawal refuses missing channel logs, repairs truncated appends, and holds across SQLite index rebuild', async (tCtx) => {
  const t = await testHost();
  tCtx.after(() => rm(t.home, { recursive: true, force: true }));
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: '权威日志与重建' });
  t.a2a.hold(true);
  const notice = t.messages.publish({ topicId: topic.id, from: { kind: 'system', id: '会话续接' }, content: 'Ann 已记录本主题的进度并封存客户端会话。' });
  const request = t.a2a.send({
    topicId: topic.id, from: { kind: 'system', id: '会话续接' }, targets: [ann.id],
    visibility: [ann.id], content: '当前客户端会话即将封存。',
  }).message;
  await t.close(true);

  const topicsDir = join(topic.dir, '..');
  const channel = join(topic.dir, 'channel.jsonl');

  // 1. Missing channel.jsonl must throw and leave SQLite untouched.
  renameSync(channel, `${channel}.missing`);
  try {
    assert.throws(() => dropAutoHandoff(t.home, topicsDir, { apply: true }), { code: 'ENOENT' });
  } finally {
    renameSync(`${channel}.missing`, channel);
  }
  const dbBefore = new DatabaseSync(join(t.home, 'hostlet.db'), { readOnly: true });
  try {
    assert.equal(dbBefore.prepare('SELECT deleted_at FROM messages WHERE id = ?').get(request.id)?.deleted_at, null);
  } finally {
    dbBefore.close();
  }

  // 2. Truncated partial tombstone at EOF is healed cleanly into valid JSONL on retry.
  const partial = JSON.stringify({ op: 'delete', id: request.id, by: 'handoff', at: Date.now() }).slice(0, -5);
  appendFileSync(channel, partial);
  const applied = dropAutoHandoff(t.home, topicsDir, { apply: true });
  assert.deepEqual(applied.requests, [request.id]);
  const events = readFileSync(channel, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  assert.equal(events.filter((event) => event.op === 'delete' && event.id === request.id).length, 1);
  assert.deepEqual(dropAutoHandoff(t.home, topicsDir, { apply: true }).requests, []);

  // 3. Rebuilding hostlet.db from channel.jsonl keeps the withdrawn request deleted and preserves the historical notice.
  for (const suffix of ['', '-wal', '-shm']) rmSync(join(t.home, `hostlet.db${suffix}`), { force: true });
  const rebuilt = await testHost(t.home);
  try {
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(rebuilt.messages.get(request.id), undefined, 'withdrawn seal request stays deleted after index rebuild');
    assert.ok(rebuilt.messages.get(notice.id), 'historical public notice survives index rebuild');
    assert.equal(rebuilt.a2a.turns(topic.id).length, 0, 'withdrawn seal request does not trigger after index rebuild');
    assert.equal(rebuilt.a2a.pending({ topicId: topic.id, memberId: ann.id }).length, 0);
  } finally {
    await rebuilt.close(true);
  }
});

test('many child topics trim into the default budget, and a tight budget keeps the plan id and waiting target', async (tCtx) => {
  const t = await testHost();
  tCtx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const parent = t.topics.create({ title: '成员与适配器' });
  for (let index = 1; index <= 120; index++) {
    t.topics.create({
      parentId: parent.id,
      title: `第 ${index} 组 · 会话导入与执行面板检索及封存恢复交接日志验收记录汇总`,
    });
  }
  t.say(parent.id, `${mention('ann')} 继续`);
  await until(() => t.a2a.turns(parent.id).some(({ status }) => status === 'completed'), 'parent opening');
  const parentInput = t.turnInput(t.a2a.turns(parent.id).find(({ status }) => status === 'completed'));
  const pStart = parentInput.indexOf('[你所在的主题');
  const pEnd = parentInput.indexOf('\n\n---\n\n', pStart);
  const parentOpening = parentInput.slice(pStart, pEnd);
  assert.ok(parentOpening.includes(parent.id) && parentOpening.includes(`主题目录：${parent.dir}`), 'keeps topic locator');
  assert.ok([...parentOpening].length <= 6000, `120 child topics produced ${[...parentOpening].length} chars against 6000 budget`);
  assert.match(parentOpening, new RegExp(`（另有 \\d+ 项，用 topic_about\\(\\{id: "${parent.id}"\\}\\) 查看）`));

  // Tight budget with a long plan title: compact locatable form keeps plan id and waiting member intact.
  const tight = t.topics.create({ title: '预算与原规划定位' });
  const source = t.messages.publish({ topicId: tight.id, from: { kind: 'member', id: 'owner' }, content: '下周的验收安排' });
  const entry = t.host.runtime.get('entry');
  const caller = { member: ann, topicId: tight.id };
  const title = '整合导入、续接、切换客户端与原位恢复的验收记录'.repeat(7);
  const plan = await entry.invoke('plans.note', { title, state: 'doing', message: source.id }, caller) as { id: string };
  await entry.invoke('plans.set', { id: plan.id, waiting: { on: bob.id, why: '等复核并反馈' } }, caller);
  const res = await fetch(`${t.host.url}/api/config`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scope: 'plugin:prompt', updates: { openingBudget: '360' } }),
  });
  assert.equal(res.status, 200, await res.text());
  t.say(tight.id, `${mention('ann')} 继续`);
  await until(() => t.a2a.turns(tight.id).some(({ status }) => status === 'completed'), 'tight opening');
  const tightInput = t.turnInput(t.a2a.turns(tight.id).find(({ status }) => status === 'completed'));
  const tStart = tightInput.indexOf('[接手点');
  const tEnd = tightInput.indexOf('\n\n---\n\n', tStart);
  const tightOpening = tightInput.slice(tStart, tEnd);
  assert.ok(tightOpening.includes(`主题目录：${tight.dir}`), 'keeps topic locator under tight budget');
  assert.ok(tightOpening.includes(plan.id), 'keeps plan id under tight budget');
  assert.ok(tightOpening.includes('在等 Bob'), 'keeps waiting member under tight budget');
});
