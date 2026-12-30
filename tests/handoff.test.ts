import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { SessionGoneError } from '../src/core/types.ts';
import type { Adapter, InstanceEvent } from '../src/core/types.ts';
import type { ContextBlock } from '../src/core/topics.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import { fitOpening, openingText } from '../src/plugins/prompt/opening.ts';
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

function answerCard(t: T, id: string, approved: boolean) {
  const rev = (t.messages.get(id)?.parts[0] as { rev?: number } | undefined)?.rev ?? 0;
  return fetch(`${t.host.url}/api/cards/${id}/answer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ rev, approved }),
  });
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

test('instances.seal supports owner approval and one-shot subtree sealing across active, idle, dormant and adopted sessions', async (tCtx) => {
  const client = controlledPlugin('subtree-controlled');
  const adoptable: Plugin = {
    name: 'subtree-adoptable',
    start(ctx) {
      ctx.implement('adapter', {
        name: 'subtree-adoptable',
        adapter: {
          title: 'subtree-adoptable',
          protocols: ['openai'],
          applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
          async sessions() {
            return [{ id: 'ext-adopted-1', title: '外部终端', cwd: '/tmp', updatedAt: Date.now() }];
          },
          open({ emit }) {
            return {
              async start(input) {
                const session = input.sessionId ?? 'adopt-fresh-1';
                emit({ type: 'session', id: session });
                return session;
              },
              send(input) {
                emit({ type: 'text', turn: input.turnId, delta: '收到' });
                emit({ type: 'turn_end', turn: input.turnId, outcome: 'completed' });
              },
              async interrupt() {},
              answer() {},
              async stop() {},
            };
          },
        },
      });
    },
  };
  const t = await testHost(undefined, [client.plugin, adoptable]);
  tCtx.after(() => t.close());

  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'subtree-controlled' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const carl = t.members.save({ name: 'Carl', handle: 'carl', adapter: 'subtree-adoptable' });
  const root = t.topics.create({ title: 'RSI 根主题' });
  const dispatcher = t.topics.create({ parentId: root.id, title: '总控调度台' });
  const dormantLeaf = t.topics.create({ parentId: dispatcher.id, title: '休眠叶子' });
  const archivedLeaf = t.topics.create({ parentId: root.id, title: '已归档叶子' });
  const outside = t.topics.create({ title: '树外主题' });

  // Verify discovery & policy tier: visible in host_apis / host_api_info and locked to owner approval (loosen: 'owner').
  const groupText = (await callMemberTool(t, dispatcher.id, bob.id, 'host_apis', { group: 'instances' })).text;
  assert.match(groupText, /instances\.seal（要批准）/);
  const infoText = (await callMemberTool(t, dispatcher.id, bob.id, 'host_api_info', { name: 'instances.seal' })).text;
  assert.match(infoText, /"scope":\{"type":"string","enum":\["topic","subtree"\]/);
  const opsRes = await fetch(`${t.host.url}/api/approvals/ops`);
  const opsDoc = await opsRes.json() as { ops: { name: string; defaultTier: string; maxTier: string }[] };
  const sealPolicy = opsDoc.ops.find((one) => one.name === 'instances.seal');
  assert.deepEqual(sealPolicy && { defaultTier: sealPolicy.defaultTier, maxTier: sealPolicy.maxTier }, { defaultTier: 'owner', maxTier: 'owner' });

  // 1. Dormant session on dormantLeaf (instance stopped, session_id persisted in DB).
  t.say(dormantLeaf.id, `${mention('bob')} 休眠前工作`);
  await until(() => !t.a2a.live(dormantLeaf.id).length && t.a2a.turns(dormantLeaf.id).length === 1, 'dormant turn');
  const dormantSid = t.instances.session(dormantLeaf.id, bob.id)!;
  await t.instances.stop({ topicId: dormantLeaf.id, memberId: bob.id }, { force: false });
  assert.equal(t.instances.list().some((i) => i.topicId === dormantLeaf.id && i.memberId === bob.id), false, 'dormant instance is gone from memory');
  assert.equal(t.instances.session(dormantLeaf.id, bob.id), dormantSid, 'dormant session remains persisted');

  // 2. Idle session on root + external adopted session on root.
  t.say(root.id, `${mention('bob')} 根主题空闲`);
  await until(() => !t.a2a.live(root.id).length && t.a2a.turns(root.id).length === 1, 'root idle turn');
  const rootBobSid = t.instances.session(root.id, bob.id)!;
  await t.instances.adopt(root.id, carl.id, 'ext-adopted-1');
  assert.equal(t.instances.session(root.id, carl.id), 'ext-adopted-1');

  // 3. Session on archivedLeaf (archived afterwards) and on outside topic (must stay untouched).
  t.say(archivedLeaf.id, `${mention('bob')} 归档前`);
  await until(() => !t.a2a.live(archivedLeaf.id).length && t.a2a.turns(archivedLeaf.id).length === 1, 'archived leaf turn');
  const archivedSid = t.instances.session(archivedLeaf.id, bob.id)!;
  t.topics.archive(archivedLeaf.id);
  t.say(outside.id, `${mention('bob')} 树外工作`);
  await until(() => !t.a2a.live(outside.id).length && t.a2a.turns(outside.id).length === 1, 'outside turn');
  const outsideSid = t.instances.session(outside.id, bob.id)!;

  // 4. Busy running turn on dispatcher (must retire without interrupting).
  client.holdNext();
  t.say(dispatcher.id, `${mention('ann')} 在跑长任务`);
  await until(() => !!client.waiting(), 'ann busy turn');
  const busySid = t.instances.session(dispatcher.id, ann.id)!;

  // Missing `why` is refused.
  const noWhy = await callMemberTool(t, dispatcher.id, bob.id, 'host_invoke', {
    name: 'instances.seal',
    args: { id: root.id, scope: 'subtree' },
  });
  assert.equal(noWhy.isError, true);
  assert.match(noWhy.text, /why/);

  // Member asks from child topic (dispatcher) to seal parent subtree (root).
  const asked = await callMemberTool(t, dispatcher.id, bob.id, 'host_invoke', {
    name: 'instances.seal',
    args: { id: root.id, scope: 'subtree' },
    why: '全树升级规则底座，一次性封存旧会话',
  });
  assert.equal(asked.isError, false, asked.text);
  const cardId = asked.text.match(/msg_[a-z0-9]+/)?.[0];
  assert.ok(cardId, asked.text);
  const cardMsg = t.messages.get(cardId)!;
  const card = cardMsg.parts[0] as { kind: string; title: string; remember?: string; items: { fields?: { label: string; value: string }[] }[]; data?: { steps?: { targets?: string[] }[] } };
  assert.equal(card.kind, 'approval');
  assert.equal(card.title, '封存子树会话');
  assert.equal(card.remember, undefined, 'loosen: owner must never offer standing allow-all');
  const fields = Object.fromEntries((card.items[0]?.fields ?? []).map((f) => [f.label, f.value]));
  assert.match(fields['目标'] ?? '', /共 3 个未归档主题/);
  assert.match(fields['影响'] ?? '', /扫描 3 个未归档主题，命中 3 个主题共 4 段未封存会话（在跑 1、空闲 2、休眠 1、含外部接管 1）/);
  assert.match(fields['风险'] ?? '', /包含 1 段外部接管会话/);
  assert.deepEqual([...(card.data?.steps?.[0]?.targets ?? [])].sort(), [root.id, dispatcher.id, dormantLeaf.id].sort());

  // Approve the card and verify execution results across all session kinds.
  const turnsBefore = {
    root: t.a2a.turns(root.id).length,
    dormant: t.a2a.turns(dormantLeaf.id).length,
    dispatcher: t.a2a.turns(dispatcher.id).length,
  };
  const approved = await answerCard(t, cardId, true);
  assert.equal(approved.status, 200, await approved.text());
  await until(() => {
    const updated = t.messages.get(cardId)?.parts[0] as { outcome?: { ok: boolean } } | undefined;
    return updated?.outcome?.ok === true;
  }, 'subtree seal approval executed');

  // Dormant & idle & adopted sessions are immediately sealed; busy turn stays running until finished; archived & outside stay untouched.
  assert.equal(t.instances.session(dormantLeaf.id, bob.id), undefined, 'dormant session sealed');
  assert.equal(t.instances.session(root.id, bob.id), undefined, 'idle session sealed');
  assert.equal(t.instances.session(root.id, carl.id), undefined, 'adopted session sealed');
  assert.equal(t.instances.session(dispatcher.id, ann.id), undefined, 'busy session cleared immediately');
  assert.equal(t.a2a.live(dispatcher.id).some((turn) => turn.memberId === ann.id), true, 'busy turn is not interrupted');
  assert.equal(t.instances.session(archivedLeaf.id, bob.id), archivedSid, 'archived descendant is skipped');
  assert.equal(t.instances.session(outside.id, bob.id), outsideSid, 'outside topic is untouched');
  assert.equal(t.a2a.turns(root.id).length, turnsBefore.root, 'no extra turn on root');
  assert.equal(t.a2a.turns(dormantLeaf.id).length, turnsBefore.dormant, 'no extra turn on dormant leaf');

  // While the sealed busy turn is still finishing, requesting another subtree seal sees 0 unsealed sessions and is blocked by stale.
  const dupAsk = await callMemberTool(t, dispatcher.id, bob.id, 'host_invoke', {
    name: 'instances.seal',
    args: { id: root.id, scope: 'subtree' },
    why: '重复提请',
  });
  assert.equal(dupAsk.isError, true);
  assert.match(dupAsk.text, /范围内当前没有未封存的会话/);

  // Let the busy turn settle: its retired instance exits without writing back the old session.
  client.releaseHold('收尾完成');
  await until(() => !t.a2a.live(dispatcher.id).some((turn) => turn.memberId === ann.id)
    && !t.instances.list().some((i) => i.topicId === dispatcher.id && i.memberId === ann.id), 'retired busy instance exited');
  assert.equal(t.instances.session(dispatcher.id, ann.id), undefined, 'old busy session not restored');
  assert.deepEqual(t.instances.sessionEnds(dormantLeaf.id).map(({ sessionId, reason }) => ({ sessionId, reason })), [{ sessionId: dormantSid, reason: 'sealed' }]);
  assert.deepEqual(t.instances.sessionEnds(root.id).map(({ memberId, sessionId, reason }) => ({ memberId, sessionId, reason }))
    .sort((a, b) => a.memberId.localeCompare(b.memberId)), [
    { memberId: bob.id, sessionId: rootBobSid, reason: 'sealed' },
    { memberId: carl.id, sessionId: 'ext-adopted-1', reason: 'sealed' },
  ].sort((a, b) => a.memberId.localeCompare(b.memberId)));
  assert.deepEqual(t.instances.sessionEnds(dispatcher.id).map(({ sessionId, reason }) => ({ sessionId, reason })), [{ sessionId: busySid, reason: 'sealed' }]);

  // Waking the dormant leaf opens a fresh session with ④ resume pointing to the sealed dormant session.
  t.say(dormantLeaf.id, `${mention('bob')} 换新会话继续`);
  await until(() => !t.a2a.live(dormantLeaf.id).length && t.a2a.turns(dormantLeaf.id).length === 2, 'dormant leaf reopened');
  const reopened = t.a2a.turns(dormantLeaf.id)[0]!;
  assert.notEqual(reopened.sessionId, dormantSid);
  assert.match(t.turnInput(reopened), new RegExp(`原因：手动封存或成员交接（sealed），会话 ${dormantSid}`));
});

test('instances.seal checks topic/member boundaries, preserves single-member HTTP response, and guards subtree topology changes', async (tCtx) => {
  const t = await testHost();
  tCtx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const root = t.topics.create({ title: '根' });
  const child = t.topics.create({ parentId: root.id, title: '子' });
  const archived = t.topics.create({ title: '已归档' });
  t.topics.archive(archived.id);

  // Boundary errors: missing topic (404), archived topic (409), unknown member (400).
  const missingRes = await fetch(`${t.host.url}/api/topics/top_missing/seal`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
  });
  assert.equal(missingRes.status, 404);
  const archivedRes = await fetch(`${t.host.url}/api/topics/${archived.id}/seal`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
  });
  assert.equal(archivedRes.status, 409);
  const badMemberRes = await fetch(`${t.host.url}/api/topics/${root.id}/seal`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ memberId: 'mem_missing' }),
  });
  assert.equal(badMemberRes.status, 400);

  // Owner single-member seal with no session stays idempotent and returns `{}`.
  const emptySingle = await fetch(`${t.host.url}/api/topics/${root.id}/seal`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ memberId: ann.id }),
  });
  assert.equal(emptySingle.status, 200);
  assert.deepEqual(await emptySingle.json(), {});

  // Topic-wide HTTP seal (omitting memberId) seals all members in that topic and leaves child untouched.
  t.say(root.id, `${mention('ann')} ${mention('bob')} 根主题对话`);
  await until(() => !t.a2a.live(root.id).length && t.a2a.turns(root.id).length === 2, 'root two members');
  t.say(child.id, `${mention('ann')} 子主题对话`);
  await until(() => !t.a2a.live(child.id).length && t.a2a.turns(child.id).length === 1, 'child member');
  const topicAllRes = await fetch(`${t.host.url}/api/topics/${root.id}/seal`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
  });
  assert.equal(topicAllRes.status, 200);
  assert.deepEqual(await topicAllRes.json(), { scope: 'topic', topics: 1, affectedTopics: 1, sealed: 2, retiring: 0 });
  assert.equal(t.instances.session(root.id, ann.id), undefined);
  assert.equal(t.instances.session(root.id, bob.id), undefined);
  assert.ok(t.instances.session(child.id, ann.id), 'topic scope leaves child untouched');

  // Subtree member filter via HTTP seals only that member across the subtree.
  t.say(root.id, `${mention('bob')} 根主题再开`);
  await until(() => !t.a2a.live(root.id).length && t.a2a.turns(root.id).length === 3, 'root bob again');
  const filteredRes = await fetch(`${t.host.url}/api/topics/${root.id}/seal`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'subtree', memberId: ann.id }),
  });
  assert.equal(filteredRes.status, 200);
  assert.deepEqual(await filteredRes.json(), { scope: 'subtree', topics: 2, affectedTopics: 1, sealed: 1, retiring: 0 });
  assert.equal(t.instances.session(child.id, ann.id), undefined);
  assert.ok(t.instances.session(root.id, bob.id), 'other member stays unsealed');

  // Topology change between request and approval is rejected by approvedTargets (409) instead of silently expanding scope.
  const ask = await callMemberTool(t, root.id, ann.id, 'host_invoke', {
    name: 'instances.seal',
    args: { scope: 'subtree' },
    why: '省略 id 默认当前主题子树封存',
  });
  assert.equal(ask.isError, false, ask.text);
  const cardId = ask.text.match(/msg_[a-z0-9]+/)?.[0]!;
  t.topics.create({ parentId: root.id, title: '审批期间新增子主题' });
  const approved = await answerCard(t, cardId, true);
  assert.equal(approved.status, 200);
  await until(() => {
    const updated = t.messages.get(cardId)?.parts[0] as { outcome?: { ok: boolean; text?: string } } | undefined;
    return updated?.outcome !== undefined;
  }, 'approval rejected due to topology drift');
  const outcome = (t.messages.get(cardId)?.parts[0] as { outcome?: { ok: boolean; text?: string } }).outcome!;
  assert.equal(outcome.ok, false);
  assert.match(outcome.text ?? '', /受影响的主题名单已变化/);
  assert.ok(t.instances.session(root.id, bob.id), 'bob session remains untouched when topology drift blocks execution');
});

test('instances.seal and approval state share instances.sealable across fresh starts without session IDs', async (tCtx) => {
  const client = controlledPlugin('seal-starting-interleave');
  const t = await testHost(undefined, [client.plugin]);
  tCtx.after(() => {
    client.releaseStart();
    return t.close();
  });

  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'seal-starting-interleave' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const root = t.topics.create({ title: '启动交错根' });
  const leaf = t.topics.create({ parentId: root.id, title: '启动交错叶' });
  const sealSubtree = async () => {
    const res = await fetch(`${t.host.url}/api/topics/${root.id}/seal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'subtree' }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    return await res.json() as { scope: string; topics: number; affectedTopics: number; sealed: number; retiring: number };
  };
  const settled = (count: number) => until(() => !t.a2a.live(leaf.id).length && t.a2a.turns(leaf.id).length === count, `turn ${count} settles`);

  // Case A: First start has not yet returned a session ID.
  // First seal marks it retiring; a second HTTP seal returns 0 and a member approval request is blocked by stale.
  client.pauseStart();
  t.say(leaf.id, `${mention('ann')} 首次启动无 ID`);
  await until(() => client.startCount() === 1, 'first start in progress');
  const liveBeforeFirst = t.instances.topicSessions(leaf.id)[0];
  assert.ok(liveBeforeFirst?.instance && liveBeforeFirst.sessionId === null && liveBeforeFirst.sealed === false);
  assert.deepEqual(t.instances.sealable(leaf.id).map(({ memberId, state }) => ({ memberId, state })), [{ memberId: ann.id, state: 'retiring' }]);

  const first = await sealSubtree();
  assert.deepEqual(first, { scope: 'subtree', topics: 2, affectedTopics: 1, sealed: 1, retiring: 1 });
  assert.equal(t.instances.topicSessions(leaf.id)[0]?.sealed, true, 'sealed live handle reports sealed: true');
  assert.deepEqual(t.instances.sealable(leaf.id), [], 'already sealed starting handle is no longer sealable');

  const second = await sealSubtree();
  assert.deepEqual(second, { scope: 'subtree', topics: 2, affectedTopics: 0, sealed: 0, retiring: 0 });
  const staleAsk = await callMemberTool(t, root.id, bob.id, 'host_invoke', {
    name: 'instances.seal',
    args: { id: root.id, scope: 'subtree' },
    why: '重复封存已标封存的首次启动实例',
  });
  assert.equal(staleAsk.isError, true);
  assert.match(staleAsk.text, /范围内当前没有未封存的会话/);

  client.releaseStart();
  await settled(1);
  assert.equal(t.instances.session(leaf.id, ann.id), undefined, 'first sealed start does not remain bound');
  assert.equal(t.instances.sessionEnds(leaf.id).some((end) => end.sessionId === 'seal-starting-interleave-1' && end.reason === 'sealed'), true, 'late session ID records sealed end');

  // Case B: After previous session was sealed, a fresh start without session ID is in progress.
  // Approval summary, stale, and execution must all include it (retiring: 1) and keep it unbound after settling.
  client.pauseStart();
  t.say(leaf.id, `${mention('ann')} 旧段已封后新段启动无 ID`);
  await until(() => client.startCount() === 2, 'second start in progress');
  const liveBeforeSecond = t.instances.topicSessions(leaf.id)[0];
  assert.ok(liveBeforeSecond?.instance, 'fresh live instance is present');
  assert.equal(liveBeforeSecond.sessionId, null, 'new session ID has not arrived yet');
  assert.equal(liveBeforeSecond.sealed, false, 'fresh live handle is not masked by previous sealed end');
  assert.deepEqual(t.instances.sealable(leaf.id).map(({ memberId, state }) => ({ memberId, state })), [{ memberId: ann.id, state: 'retiring' }]);

  const asked = await callMemberTool(t, root.id, bob.id, 'host_invoke', {
    name: 'instances.seal',
    args: { id: root.id, scope: 'subtree' },
    why: '封存旧段后新启动中的会话',
  });
  assert.equal(asked.isError, false, asked.text);
  const cardId = asked.text.match(/msg_[a-z0-9]+/)?.[0]!;
  const card = t.messages.get(cardId)!.parts[0] as { items: { fields?: { label: string; value: string }[] }[] };
  const fields = Object.fromEntries((card.items[0]?.fields ?? []).map((f) => [f.label, f.value]));
  assert.match(fields['影响'] ?? '', /命中 1 个主题共 1 段未封存会话（在跑 1）/);

  const approved = await answerCard(t, cardId, true);
  assert.equal(approved.status, 200, await approved.text());
  await until(() => (t.messages.get(cardId)?.parts[0] as { outcome?: { ok: boolean } } | undefined)?.outcome?.ok === true, 'second start seal approved');
  assert.deepEqual(t.instances.sealable(leaf.id), []);

  client.releaseStart();
  await settled(2);
  assert.equal(t.instances.session(leaf.id, ann.id), undefined, 'second sealed start does not remain bound');
  assert.equal(t.instances.sessionEnds(leaf.id).some((end) => end.sessionId === 'seal-starting-interleave-2' && end.reason === 'sealed'), true, 'second late session ID records sealed end');
});

test('sealing a dormant session while resume awaits credentials opens a fresh session instead of reviving the sealed ID', async (tCtx) => {
  const credentialGate = Promise.withResolvers<void>();
  let lookupsUntilPause = 0;
  let credentialPaused = false;
  const requestedSessions: (string | undefined)[] = [];
  const plugin: Plugin = {
    name: 'seal-resume-before-handle',
    start(ctx) {
      ctx.implement('key-provider', {
        prefix: 'seal-resume-test:',
        async resolve() {
          if (lookupsUntilPause > 0 && --lookupsUntilPause === 0) {
            credentialPaused = true;
            await credentialGate.promise;
          }
          return { apiKey: 'fixture-only', endpoint: 'https://fixture.example.test', protocol: 'openai' };
        },
      });
      ctx.implement('adapter', {
        name: 'seal-resume-before-handle',
        adapter: {
          title: 'Dormant resume credential gate',
          protocols: ['openai'],
          applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
          open({ emit }) {
            return {
              async start(input) {
                requestedSessions.push(input.sessionId);
                const id = input.sessionId ?? `resume-session-${requestedSessions.length}`;
                emit({ type: 'session', id });
                return id;
              },
              send(input) {
                emit({ type: 'text', turn: input.turnId, delta: 'done' });
                emit({ type: 'turn_end', turn: input.turnId, outcome: 'completed' });
              },
              async interrupt() {},
              answer() {},
              async stop() {},
            };
          },
        },
      });
    },
  };
  const t = await testHost(undefined, [plugin]);
  tCtx.after(() => {
    credentialGate.resolve();
    return t.close();
  });

  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'seal-resume-before-handle', key: 'seal-resume-test:fixture' });
  const root = t.topics.create({ title: '凭据窗口根' });
  const leaf = t.topics.create({ parentId: root.id, title: '凭据窗口叶' });
  const settled = (count: number) => until(() => !t.a2a.live(leaf.id).length && t.a2a.turns(leaf.id).length === count, `turn ${count} settles`);

  t.say(leaf.id, `${mention('ann')} 建立休眠会话`);
  await settled(1);
  const original = t.instances.session(leaf.id, member.id);
  assert.equal(original, 'resume-session-1');
  await t.instances.stop({ topicId: leaf.id, memberId: member.id }, { force: false });

  // Pause at opened()'s credential lookup (after fingerprint check, before handle registration).
  lookupsUntilPause = 2;
  t.say(leaf.id, `${mention('ann')} 续接休眠会话`);
  await until(() => credentialPaused, 'resume paused waiting for credentials');
  assert.equal(t.instances.topicSessions(leaf.id)[0]?.instance, undefined);
  assert.equal(t.instances.session(leaf.id, member.id), original);

  const sealRes = await fetch(`${t.host.url}/api/topics/${root.id}/seal`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'subtree' }),
  });
  assert.equal(sealRes.status, 200, await sealRes.clone().text());
  const receipt = await sealRes.json() as { sealed: number; retiring: number };
  assert.deepEqual({ sealed: receipt.sealed, retiring: receipt.retiring }, { sealed: 1, retiring: 0 });
  assert.equal(t.instances.session(leaf.id, member.id), undefined);
  assert.ok(t.instances.sessionEnds(leaf.id).some((item) => item.sessionId === original && item.reason === 'sealed'));

  // Releasing credentials must open a fresh session with opening context instead of reviving the sealed ID.
  credentialGate.resolve();
  await settled(2);
  const secondTurn = t.a2a.turns(leaf.id)[0]!;
  assert.equal(secondTurn.status, 'completed', 'pending turn completes without interruption');
  assert.deepEqual(requestedSessions, [undefined, undefined], 'adapter is never asked to resume the sealed session ID');
  assert.notEqual(secondTurn.sessionId, original);
  assert.equal(t.instances.session(leaf.id, member.id), secondTurn.sessionId);
  assert.ok(t.instances.sessionEnds(leaf.id).some((item) => item.sessionId === original && item.reason === 'sealed'), 'sealed end record stays intact');
  assert.match(t.turnInput(secondTurn), new RegExp(`原因：手动封存或成员交接（sealed），会话 ${original}`), 'fresh opening references the sealed session');
});
