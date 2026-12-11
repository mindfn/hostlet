import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionGoneError } from '../src/core/types.ts';
import type { Adapter, InstanceEvent } from '../src/core/types.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import { mention, pauseTurnInput, testHost, until } from './helpers.ts';

async function callMemberTool(t: Awaited<ReturnType<typeof testHost>>, topicId: string, memberId: string, name: string, args: unknown) {
  const member = t.members.get(memberId)!;
  const servers = (await t.host.runtime.serial('session.mcp', { topicId, member })).flat();
  const { url, headers } = servers.find((s) => s.name === 'hostlet')!;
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
    return JSON.parse(text) as { mode: 'requested' | 'silent'; requestId?: string; sessionId?: string };
  };
  return { t, member, topic, file, seal };
}

function controlledPlugin(name = 'handoff-controlled') {
  let seq = 0;
  let nextTurnError: { error: string; failure?: 'account' | 'provider' } | undefined;
  let nextTurnOutcome: 'completed' | 'failed' | 'silent' = 'completed';
  let nextReply = '成员进度记录';
  let goneSessions = new Set<string>();
  let hold: { emit: (event: InstanceEvent) => void; turnId: string } | undefined;
  let startGate: PromiseWithResolvers<void> | undefined;
  let startEntered = 0;
  const startedInputs: { sessionId?: string; opening?: boolean; text?: string }[] = [];

  const adapter: Adapter = {
    title: name,
    protocols: ['openai'],
    applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
    open({ emit }) {
      let currentSession = '';
      let activeTurn: string | undefined;
      return {
        async start(input) {
          startEntered++;
          if (startGate) await startGate.promise;
          if (input.sessionId && goneSessions.has(input.sessionId)) {
            throw new SessionGoneError(`session ${input.sessionId} gone`);
          }
          currentSession = input.sessionId ?? `${name}-${++seq}`;
          startedInputs.push({ sessionId: currentSession, opening: input.opening });
          emit({ type: 'session', id: currentSession });
          return currentSession;
        },
        send(input) {
          const last = startedInputs.at(-1);
          if (last && last.sessionId === currentSession && last.text === undefined) last.text = input.text;
          activeTurn = input.turnId;
          if (hold === null) {
            hold = { emit, turnId: input.turnId };
            return;
          }
          if (nextTurnError) {
            const fail = nextTurnError;
            nextTurnError = undefined;
            activeTurn = undefined;
            emit({ type: 'turn_end', turn: input.turnId, outcome: 'failed', error: fail.error, ...(fail.failure ? { failure: fail.failure } : {}) });
            return;
          }
          if (nextTurnOutcome === 'failed') {
            nextTurnOutcome = 'completed';
            activeTurn = undefined;
            emit({ type: 'turn_end', turn: input.turnId, outcome: 'failed', error: '总结阶段上下文溢出' });
            return;
          }
          const text = nextTurnOutcome === 'silent' ? 'NO_REPLY' : nextReply;
          nextTurnOutcome = 'completed';
          emit({ type: 'text', turn: input.turnId, delta: text });
          activeTurn = undefined;
          emit({ type: 'turn_end', turn: input.turnId, outcome: 'completed' });
        },
        async interrupt() {
          if (activeTurn) {
            const turn = activeTurn;
            activeTurn = undefined;
            emit({ type: 'turn_end', turn, outcome: 'canceled', error: '用户取消' });
          }
        },
        answer() {},
        async stop() {},
      };
    },
  };
  const plugin: Plugin = {
    name,
    needs: ['instances'],
    start(ctx) {
      ctx.effect(ctx.get('instances').registerAdapter(name, adapter));
    },
  };
  return {
    plugin,
    startedInputs,
    goneSessions,
    setNextReply(text: string) { nextReply = text; },
    setNextOutcome(outcome: 'completed' | 'failed' | 'silent') { nextTurnOutcome = outcome; },
    setNextError(error: string, failure?: 'account' | 'provider') { nextTurnError = { error, failure }; },
    holdNext() { hold = null as unknown as undefined; },
    waiting: () => hold,
    pauseStart() { startGate = Promise.withResolvers<void>(); },
    releaseStart() { startGate?.resolve(); startGate = undefined; },
    startCount: () => startEntered,
    releaseHold(outcome: 'completed' | 'canceled', text = '') {
      const current = hold;
      assert.ok(current);
      hold = undefined;
      if (text) current.emit({ type: 'text', turn: current.turnId, delta: text });
      current.emit({ type: 'turn_end', turn: current.turnId, outcome, ...(outcome === 'canceled' ? { error: '已取消' } : {}) });
    },
  };
}

test('shadow handoff requests keep the public channel quiet and deduplicate outstanding requests', async (tCtx) => {
  const { t, member, topic, file, seal } = await fixture('plain');
  tCtx.after(() => t.close());

  const first = await seal();
  assert.equal(first.mode, 'requested');
  assert.ok(first.requestId);
  await until(() => existsSync(file), 'the first handoff');
  assert.equal(t.messages.page(topic.id).length, 0, 'shadow handoff leaves the public channel untouched');

  const resume = pauseTurnInput(t);
  tCtx.after(resume);
  const ordinary = t.say(topic.id, `${mention('ann')} 继续原工作\n!say 普通回合的答复`).message;
  const next = await seal();
  assert.equal(next.mode, 'requested');
  assert.ok(next.requestId);
  assert.notEqual(next.requestId, first.requestId);
  assert.equal((await seal()).requestId, next.requestId, 'there is only one outstanding request');
  resume();

  await until(() => !!t.messages.readBy(next.requestId!) && t.instances.session(topic.id, member.id) === undefined, 'shadow reply and seal');
  const earlierReply = t.messages.readBy(ordinary.id)!;
  assert.deepEqual(earlierReply.read, [ordinary.id]);
  assert.equal(earlierReply.content, '普通回合的答复');
  assert.equal(readFileSync(file, 'utf8').trim(), t.messages.readBy(next.requestId!)!.content);
  assert.equal(t.instances.session(topic.id, member.id), undefined);
  assert.deepEqual(t.messages.page(topic.id).map((m) => m.id), [ordinary.id, earlierReply.id], 'public channel only shows ordinary messages');
});

test('the latest independent shadow answer to a handoff supplies the notes', async (tCtx) => {
  const client = controlledPlugin();
  const { t, member, topic, file, seal } = await fixture('handoff-controlled', [client.plugin]);
  tCtx.after(() => t.close());

  client.holdNext();
  const asked = await seal();
  assert.equal(asked.mode, 'requested');
  assert.ok(asked.requestId);
  await until(() => !!client.waiting(), 'shadow handoff turn to open');

  const post = (replyTo: string, content: string) => t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: member.id }, replyTo, content,
  }).message;
  post(asked.requestId, '草稿');
  const notes = post(asked.requestId, '完成第一步，下次从第二步继续。');
  assert.equal(notes.visibility, 'shadow');
  assert.equal(existsSync(file), false, 'wait for a successful turn end');
  client.releaseHold('completed', 'NO_REPLY');

  await until(() => !t.a2a.live(topic.id).length && existsSync(file), 'shadow handoff turn to settle');
  assert.equal(t.messages.readBy(asked.requestId)?.id, notes.id);
  assert.equal(readFileSync(file, 'utf8').trim(), notes.content);
  assert.equal(t.instances.session(topic.id, member.id), undefined);
  assert.equal(t.messages.page(topic.id).length, 0);
});

for (const outcome of ['silent', 'canceled'] as const) {
  test(`a ${outcome} shadow handoff keeps the session and allows a fresh request`, async (tCtx) => {
    const client = controlledPlugin();
    const { t, member, topic, file, seal } = await fixture('handoff-controlled', [client.plugin]);
    tCtx.after(() => t.close());

    client.setNextReply('已完成初始调研');
    t.say(topic.id, `${mention('ann')} 开始任务`);
    await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 1, 'initial turn');
    const sessionBefore = t.instances.session(topic.id, member.id);
    assert.ok(sessionBefore);

    if (outcome === 'silent') client.setNextOutcome('silent');
    else client.holdNext();

    const asked = await seal();
    assert.equal(asked.mode, 'requested');
    if (outcome === 'canceled') {
      await until(() => !!client.waiting(), 'shadow request to reach client');
      await t.a2a.stop(topic.id, member.id);
    }
    await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 2, 'shadow turn to settle');
    assert.equal(existsSync(file), false);
    assert.equal(t.instances.session(topic.id, member.id), sessionBefore);

    client.setNextReply('目标：补齐测试。下一步：提交复核。');
    const retry = await seal();
    assert.equal(retry.mode, 'requested');
    assert.notEqual(retry.requestId, asked.requestId);
    await until(() => existsSync(file) && t.instances.session(topic.id, member.id) === undefined, 'retry seal');
    assert.equal(readFileSync(file, 'utf8').trim(), '目标：补齐测试。下一步：提交复核。');
  });
}

test('a failed shadow handoff falls back to silent structured handoff and seals the session', async (tCtx) => {
  const client = controlledPlugin();
  const { t, member, topic, file, seal } = await fixture('handoff-controlled', [client.plugin]);
  tCtx.after(() => t.close());

  t.topics.setSummary(topic.id, '本主题负责验证静默兜底交接。');
  const origin = t.say(topic.id, `${mention('ann')} 请先分析现状`).message;
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 1, 'initial turn');
  await t.host.runtime.get('entry').invoke('plans.note', {
    title: '补齐宿主侧静默兜底',
    topic: topic.id,
    state: 'doing',
    message: origin.id,
  });
  const oldSession = t.instances.session(topic.id, member.id)!;
  assert.ok(oldSession);

  client.setNextOutcome('failed');
  const asked = await seal();
  assert.equal(asked.mode, 'requested');
  await until(() => existsSync(file) && t.instances.session(topic.id, member.id) === undefined, 'fallback seal after failed summary');

  const content = readFileSync(file, 'utf8');
  assert.match(content, /\[宿主自动结构化交接\]/);
  assert.match(content, new RegExp(`上一轮客户端会话：${oldSession}`));
  assert.doesNotMatch(content, /总结阶段上下文溢出/, 'shadow turn raw error body is redacted before persistence');
  assert.match(content, /原会话进度总结失败，由宿主静默封存/);
  assert.match(content, /本主题负责验证静默兜底交接/);
  assert.match(content, /补齐宿主侧静默兜底/);
  assert.match(content, /请先分析现状/);
  assert.deepEqual(t.instances.sessionEnds(topic.id).map(({ sessionId, reason }) => ({ sessionId, reason })), [{ sessionId: oldSession, reason: 'sealed' }]);
});

test('switching adapter silently seals and writes structured handoff injected on next opening', async (tCtx) => {
  const clientA = controlledPlugin('adapter-a');
  const clientB = controlledPlugin('adapter-b');
  const { t, member, topic, file } = await fixture('adapter-a', [clientA.plugin, clientB.plugin]);
  tCtx.after(() => t.close());

  t.topics.setSummary(topic.id, '负责跨客户端切换时的会话交接验证。');
  const firstMsg = t.say(topic.id, `${mention('ann')} 先做一轮设计讨论`).message;
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 1, 'first turn on adapter-a');
  await t.host.runtime.get('entry').invoke('plans.note', {
    title: '切换 adapter 自动交接',
    topic: topic.id,
    state: 'doing',
    message: firstMsg.id,
  });
  const oldSession = t.instances.session(topic.id, member.id)!;
  assert.ok(oldSession);
  const publicCountBefore = t.messages.page(topic.id).length;

  t.members.save({ ...member, adapter: 'adapter-b' });
  await until(() => existsSync(file), 'structured handoff file written on adapter switch');
  assert.equal(t.instances.session(topic.id, member.id), undefined);
  assert.equal(t.messages.page(topic.id).length, publicCountBefore, 'adapter switch does not spam public channel');
  assert.deepEqual(t.instances.sessionEnds(topic.id).map(({ sessionId, reason }) => ({ sessionId, reason })), [{ sessionId: oldSession, reason: 'adapter' }]);

  const notes = readFileSync(file, 'utf8');
  assert.match(notes, /切换客户端（adapter）/);
  assert.match(notes, new RegExp(`上一轮客户端会话：${oldSession}（适配器：adapter-a）`));
  assert.match(notes, /负责跨客户端切换时的会话交接验证/);
  assert.match(notes, /切换 adapter 自动交接/);
  assert.match(notes, /先做一轮设计讨论/);

  t.say(topic.id, `${mention('ann')} 用新客户端继续`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 2, 'opening turn on adapter-b');
  const openingTurn = t.a2a.turns(topic.id)[0]!;
  assert.notEqual(openingTurn.sessionId, oldSession);
  assert.match(openingTurn.inputText, /\[本主题上次记录的进度和下一步\]/);
  assert.match(openingTurn.inputText, new RegExp(`上一轮客户端会话：${oldSession}`));
  assert.match(openingTurn.inputText, /切换 adapter 自动交接/);
  assert.match(openingTurn.inputText, /\[宿主自动结构化交接\]\n- 以下是封存时记录，仅供回顾；当前约束以 summary\.md 为准。/);
  assert.match(openingTurn.inputText, /### 主题摘要节选（\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z，仅供回顾；当前以 summary\.md 为准）\n负责跨客户端切换时的会话交接验证。/);
});

test('switching member account/key silently seals and generates structured handoff without repeating on rename', async (tCtx) => {
  const client = controlledPlugin('account-client');
  const { t, member, topic, file } = await fixture('account-client', [client.plugin]);
  tCtx.after(() => t.close());

  const entry = t.host.runtime.get('entry');
  const keyA = (await entry.invoke('keys.save', { name: 'Key A', protocol: 'openai', apiKey: 'sk-a' })) as { id: string };
  const keyB = (await entry.invoke('keys.save', { name: 'Key B', protocol: 'openai', apiKey: 'sk-b' })) as { id: string };
  t.members.save({ ...member, key: keyA.id });
  t.topics.setSummary(topic.id, '账号切换交接摘要。');

  t.say(topic.id, `${mention('ann')} 用账号 A 工作`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 1, 'turn on key A');
  const oldSession = t.instances.session(topic.id, member.id)!;
  assert.ok(oldSession);

  // Renaming without changing key must keep the session.
  t.members.save({ ...t.members.get(member.id)!, name: 'Ann Renamed' });
  assert.equal(t.instances.session(topic.id, member.id), oldSession);
  assert.equal(existsSync(file), false);

  // Switching to key B silently seals the old session and generates structured handoff.
  t.members.save({ ...t.members.get(member.id)!, key: keyB.id });
  await until(() => existsSync(file), 'structured handoff file written on account switch');
  assert.equal(t.instances.session(topic.id, member.id), undefined);
  assert.deepEqual(t.instances.sessionEnds(topic.id).map(({ sessionId, reason }) => ({ sessionId, reason })), [{ sessionId: oldSession, reason: 'account' }]);
  const participant = t.participants(topic.id).find((item) => item.memberId === member.id)!;
  assert.notEqual(participant.state, 'sealed');
  assert.equal(participant.sessions.find((s) => s.sessionId === oldSession)?.reason, 'account');

  const notes = readFileSync(file, 'utf8');
  assert.match(notes, /切换账号（account）/);
  assert.match(notes, new RegExp(`上一轮客户端会话：${oldSession}`));
  assert.match(notes, /账号切换交接摘要/);

  t.say(topic.id, `${mention('ann')} 用账号 B 续接`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 2, 'opening turn on key B');
  const openingTurn = t.a2a.turns(topic.id)[0]!;
  assert.notEqual(openingTurn.sessionId, oldSession);
  assert.match(openingTurn.inputText, new RegExp(`上一轮客户端会话：${oldSession}`));
});

test('manual seal falls back immediately when the previous turn failed with account quota or when immediate is set', async (tCtx) => {
  const client = controlledPlugin('quota-client');
  const { t, member, topic, file, seal } = await fixture('quota-client', [client.plugin]);
  tCtx.after(() => t.close());

  t.say(topic.id, `${mention('ann')} 第一轮成功`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 1, 'initial turn');
  const oldSession = t.instances.session(topic.id, member.id)!;

  client.setNextError('额度已耗尽', 'account');
  t.say(topic.id, `${mention('ann')} 第二轮撞额度`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 2, 'quota failed turn');
  assert.equal(t.a2a.turns(topic.id)[0]!.failure, 'account');

  const result = await seal();
  assert.equal(result.mode, 'silent');
  assert.equal(result.sessionId, oldSession);
  assert.equal(t.instances.session(topic.id, member.id), undefined);
  assert.equal(t.a2a.turns(topic.id).length, 2, 'no extra doomed turn was sent');
  const notes = readFileSync(file, 'utf8');
  assert.match(notes, /额度已耗尽/);
  assert.match(notes, new RegExp(`上一轮客户端会话：${oldSession}`));

  // Next session works, then explicit immediate: true seals silently without running a summary turn.
  t.say(topic.id, `${mention('ann')} 恢复后继续`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 3, 'recovered turn');
  const secondSession = t.instances.session(topic.id, member.id)!;
  const immediateResult = await seal({ immediate: true });
  assert.equal(immediateResult.mode, 'silent');
  assert.equal(immediateResult.sessionId, secondSession);
  assert.equal(t.instances.session(topic.id, member.id), undefined);
  assert.equal(t.a2a.turns(topic.id).length, 3);
  assert.match(readFileSync(file, 'utf8'), new RegExp(`上一轮客户端会话：${secondSession}`));
});

test('a missing session (SessionGoneError) writes structured handoff before the replacement opening turn reads topic.context', async (tCtx) => {
  const client = controlledPlugin('gone-client');
  const { t, member, topic, file } = await fixture('gone-client', [client.plugin]);
  tCtx.after(() => t.close());

  t.topics.setSummary(topic.id, '会话丢失自动交接验证。');
  t.say(topic.id, `${mention('ann')} 首轮上下文`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 1, 'initial turn');
  const oldSession = t.instances.session(topic.id, member.id)!;
  await t.instances.stop({ topicId: topic.id, memberId: member.id }, { force: false });

  client.goneSessions.add(oldSession);
  t.say(topic.id, `${mention('ann')} 续接丢失的会话`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 2, 'replacement opening turn');

  assert.equal(existsSync(file), true);
  const openingTurn = t.a2a.turns(topic.id)[0]!;
  assert.notEqual(openingTurn.sessionId, oldSession);
  assert.match(openingTurn.inputText, /\[宿主自动结构化交接\]/);
  assert.match(openingTurn.inputText, /原会话已不存在（gone）/);
  assert.match(openingTurn.inputText, new RegExp(`上一轮客户端会话：${oldSession}`));
});

test('handoff_now keeps member-written notes intact when sealing on turn end', async (tCtx) => {
  const { t, member, topic, file } = await fixture('echo');
  tCtx.after(() => t.close());

  t.say(topic.id, `${mention('ann')} 先建立会话`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 1, 'first turn');
  const oldSession = t.instances.session(topic.id, member.id)!;
  assert.ok(oldSession);

  const { message } = t.say(topic.id, `${mention('ann')} 本轮结束前主动交接\n!slow 80`);
  await until(() => t.a2a.live(topic.id).length === 1, 'turn running');
  const customNotes = '目标：完成发布。\n已完成：单测全绿。\n下一步：等待复核合入。';
  const result = await callMemberTool(t, topic.id, member.id, 'handoff_now', { notes: customNotes });
  assert.equal(result.isError, false);
  await until(() => !t.a2a.live(topic.id).length && t.instances.session(topic.id, member.id) === undefined, 'handoff_now seal');

  assert.equal(readFileSync(file, 'utf8').trim(), customNotes, 'member-written notes are not overwritten by structured fallback');
  assert.deepEqual(t.instances.sessionEnds(topic.id).map(({ sessionId, reason }) => ({ sessionId, reason })), [{ sessionId: oldSession, reason: 'sealed' }]);
  assert.ok(t.messages.page(topic.id).some((m) => m.id === message.id));
  assert.equal(t.messages.page(topic.id).some((m) => m.from.kind === 'system'), false, 'handoff_now seal does not spam public system message');
});

test('structured handoff preserves prior member-written notes and replaces only the auto section on repeated fallback', async (tCtx) => {
  const clientA = controlledPlugin('preserve-a');
  const clientB = controlledPlugin('preserve-b');
  const { t, member, topic, file, seal } = await fixture('preserve-a', [clientA.plugin, clientB.plugin]);
  tCtx.after(() => t.close());

  t.say(topic.id, `${mention('ann')} 第一轮`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 1, 'first turn');
  clientA.setNextReply('成员手写核心结论：方案已定稿。');
  await seal();
  await until(() => existsSync(file) && t.instances.session(topic.id, member.id) === undefined, 'member summary sealed');
  assert.equal(readFileSync(file, 'utf8').trim(), '成员手写核心结论：方案已定稿。');

  t.say(topic.id, `${mention('ann')} 第二轮`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 3, 'second session turn');
  const secondSession = t.instances.session(topic.id, member.id)!;
  t.members.save({ ...member, adapter: 'preserve-b' });
  await until(() => readFileSync(file, 'utf8').includes('[宿主自动结构化交接]'), 'structured section appended');
  const afterSwitch = readFileSync(file, 'utf8');
  assert.match(afterSwitch, /^成员手写核心结论：方案已定稿。\n\n---\n\n\[宿主自动结构化交接\]/);
  assert.match(afterSwitch, new RegExp(`上一轮客户端会话：${secondSession}`));

  t.say(topic.id, `${mention('ann')} 第三轮`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 4, 'third session turn');
  const thirdSession = t.instances.session(topic.id, member.id)!;
  await seal({ immediate: true });
  const afterSecondFallback = readFileSync(file, 'utf8');
  assert.equal(afterSecondFallback.split('[宿主自动结构化交接]').length - 1, 1, 'auto section is replaced rather than duplicated');
  assert.match(afterSecondFallback, /^成员手写核心结论：方案已定稿。/);
  assert.match(afterSecondFallback, new RegExp(`上一轮客户端会话：${thirdSession}`));
});

test('switching back to the original adapter or account does not revive an ended session', async (tCtx) => {
  const clientA = controlledPlugin('back-a');
  const clientB = controlledPlugin('back-b');
  const { t, member, topic } = await fixture('back-a', [clientA.plugin, clientB.plugin]);
  tCtx.after(() => t.close());

  const entry = t.host.runtime.get('entry');
  const keyA = (await entry.invoke('keys.save', { name: 'Back A', protocol: 'openai', apiKey: 'sk-back-a' })) as { id: string };
  const keyB = (await entry.invoke('keys.save', { name: 'Back B', protocol: 'openai', apiKey: 'sk-back-b' })) as { id: string };
  t.members.save({ ...member, key: keyA.id });

  t.say(topic.id, `${mention('ann')} 第一轮`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 1, 'first turn');
  const s1 = t.instances.session(topic.id, member.id)!;
  assert.ok(s1);

  // Switch adapter away and right back without running a turn on back-b.
  t.members.save({ ...t.members.get(member.id)!, adapter: 'back-b' });
  t.members.save({ ...t.members.get(member.id)!, adapter: 'back-a' });
  assert.equal(t.instances.session(topic.id, member.id), undefined);
  assert.equal(t.instances.opening(topic.id, member.id), true);

  t.say(topic.id, `${mention('ann')} 切回原客户端后继续`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 2, 'turn after adapter round-trip');
  const s2 = t.instances.session(topic.id, member.id)!;
  assert.notEqual(s2, s1, 'ended session must not be revived when switching back to original adapter');

  // Switch account away and right back without running a turn on keyB.
  t.members.save({ ...t.members.get(member.id)!, key: keyB.id });
  t.members.save({ ...t.members.get(member.id)!, key: keyA.id });
  assert.equal(t.instances.session(topic.id, member.id), undefined);
  assert.equal(t.instances.opening(topic.id, member.id), true);

  t.say(topic.id, `${mention('ann')} 切回原账号后继续`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 3, 'turn after account round-trip');
  const s3 = t.instances.session(topic.id, member.id)!;
  assert.notEqual(s3, s2, 'ended session must not be revived when switching back to original account');
});

test('immediate seal during an active turn retires the live instance so the next turn opens a fresh session', async (tCtx) => {
  const client = controlledPlugin('active-immediate');
  const { t, member, topic, file, seal } = await fixture('active-immediate', [client.plugin]);
  tCtx.after(() => t.close());

  client.holdNext();
  t.say(topic.id, `${mention('ann')} 活动中的长任务`);
  await until(() => !!client.waiting(), 'active turn running');
  const liveSession = t.instances.session(topic.id, member.id)!;
  assert.ok(liveSession);

  const res = await seal({ immediate: true });
  assert.equal(res.mode, 'silent');
  assert.equal(res.sessionId, liveSession);
  assert.equal(t.instances.session(topic.id, member.id), undefined);

  // Release the running turn; the retired instance must stop and never write back the old session.
  client.releaseHold('completed', '活动回合收尾');
  await until(() => !t.a2a.live(topic.id).length && t.instances.list().length === 0, 'retired instance stopped after turn end');
  assert.equal(t.instances.session(topic.id, member.id), undefined);
  assert.equal(existsSync(file), true);

  t.say(topic.id, `${mention('ann')} 封存后的下一轮`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 2, 'next turn on fresh session');
  const nextTurn = t.a2a.turns(topic.id)[0]!;
  assert.notEqual(nextTurn.sessionId, liveSession, 'next turn must open a brand new session instead of reusing the sealed instance');
  assert.match(nextTurn.inputText, new RegExp(`上一轮客户端会话：${liveSession}`));
});

test('a queued shadow handoff request is discarded on adapter/account switch and does not fire in the replacement session', async (tCtx) => {
  const clientA = controlledPlugin('queue-a');
  const clientB = controlledPlugin('queue-b');
  const { t, member, topic, seal } = await fixture('queue-a', [clientA.plugin, clientB.plugin]);
  tCtx.after(() => t.close());

  t.say(topic.id, `${mention('ann')} 首轮建会话`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 1, 'initial turn');

  // Hold a running public turn so the shadow handoff request stays queued.
  clientA.holdNext();
  t.say(topic.id, `${mention('ann')} 占住当前回合`);
  await until(() => !!clientA.waiting(), 'second turn held');
  const queued = await seal();
  assert.equal(queued.mode, 'requested');
  assert.ok(queued.requestId);
  assert.ok(t.a2a.pending({ topicId: topic.id, memberId: member.id }).some((u) => u.messageId === queued.requestId));

  // Switch adapter before the queued shadow request can run.
  t.members.save({ ...t.members.get(member.id)!, adapter: 'queue-b' });
  await until(() => !t.a2a.live(topic.id).length, 'old turn canceled on adapter switch');
  assert.equal(t.a2a.pending({ topicId: topic.id, memberId: member.id }).length, 0, 'queued shadow request was cleared');
  assert.ok(t.messages.stored(queued.requestId, { includeDeleted: true })?.deletedAt !== undefined);

  // Give the replacement session a real prompt and ensure no extra shadow handoff turn runs.
  const turnsBefore = t.a2a.turns(topic.id).length;
  t.say(topic.id, `${mention('ann')} 替换客户端后的正常消息`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === turnsBefore + 1, 'exactly one turn in replacement session');
  assert.equal(t.a2a.turns(topic.id)[0]!.inputText.includes('当前客户端会话即将封存'), false);
  assert.equal(t.a2a.turns(topic.id).length, turnsBefore + 1);
});

test('structured handoff respects floor isolation and message visibility on disk and on opening injection', async (tCtx) => {
  const clientA = controlledPlugin('scope-a');
  const clientB = controlledPlugin('scope-b');
  const { t, member, topic, file } = await fixture('scope-a', [clientA.plugin, clientB.plugin]);
  tCtx.after(() => t.close());

  const mainMsg = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [member.id], content: '@ann 主线公开任务' }).message;
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 1, 'main turn');

  const floorA = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '楼A主题' });
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [member.id], replyTo: floorA.id, content: '@ann 楼A公开任务' });
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 2, 'floor A turn');

  const floorB = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '楼B主题' });
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [member.id], replyTo: floorB.id, content: '@ann 楼B机密细节' });
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 3, 'floor B turn');

  const scopedPrivate = t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [member.id],
    visibility: [member.id, 'owner'], content: '@ann 仅成员可见私密指令',
  }).message;
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 4, 'scoped private turn');

  // Switch adapter to trigger structured handoff.
  t.members.save({ ...t.members.get(member.id)!, adapter: 'scope-b' });
  await until(() => existsSync(file), 'structured handoff written');
  const persisted = readFileSync(file, 'utf8');
  assert.doesNotMatch(persisted, /仅成员可见私密指令/, 'scoped private messages are never persisted to the shared handoff file');
  assert.match(persisted, /主线公开任务/);

  // Reopen in public Floor A: must include Floor A, must NOT leak Floor B or private scoped message.
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [member.id], replyTo: floorA.id, content: '@ann 楼A继续' });
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 5, 'reopen in floor A');
  const floorAInput = t.a2a.turns(topic.id)[0]!.inputText;
  assert.match(floorAInput, /\[宿主自动结构化交接\]/);
  assert.match(floorAInput, /楼A公开任务/);
  assert.doesNotMatch(floorAInput, /楼B机密细节/, 'floor B must not leak into floor A opening');
  assert.doesNotMatch(floorAInput, /仅成员可见私密指令/, 'private message must not leak into public floor A opening');

  // Switch back to scope-a, then reopen on the public main line: must include main line, must NOT leak Floor B or private message.
  t.members.save({ ...t.members.get(member.id)!, adapter: 'scope-a' });
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [member.id], content: '@ann 主线继续' });
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 6, 'reopen on main line');
  const mainInput = t.a2a.turns(topic.id)[0]!.inputText;
  assert.match(mainInput, new RegExp(mainMsg.id));
  assert.doesNotMatch(mainInput, /楼B机密细节/, 'floor B must not leak into main line opening');
  assert.doesNotMatch(mainInput, /仅成员可见私密指令/, 'private message must not leak into public main line opening');

  // Switch again and reopen inside the same private-scoped floor: private message is allowed in its own visibility scope.
  t.members.save({ ...t.members.get(member.id)!, adapter: 'scope-b' });
  t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [member.id],
    replyTo: scopedPrivate.id, visibility: [member.id, 'owner'], content: '@ann 私密楼继续',
  });
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 7, 'reopen in scoped private floor');
  const privateInput = t.a2a.turns(topic.id)[0]!.inputText;
  assert.match(privateInput, /仅成员可见私密指令/, 'same-floor same-visibility private message is available inside its own scoped turn');
  assert.doesNotMatch(privateInput, /楼B机密细节/, 'floor B still does not leak into the private floor');
});

test('manual seal hitting SessionGoneError does not register an empty replacement session and next turn gets handoff notes', async (tCtx) => {
  const client = controlledPlugin('seal-gone');
  const { t, member, topic, file, seal } = await fixture('seal-gone', [client.plugin]);
  tCtx.after(() => t.close());

  t.topics.setSummary(topic.id, '验证手动封存撞 SessionGoneError 不落空会话。');
  t.say(topic.id, `${mention('ann')} 第一轮建会话`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 1, 'initial turn');
  const s1 = t.instances.session(topic.id, member.id)!;
  assert.ok(s1);
  await t.instances.stop({ topicId: topic.id, memberId: member.id }, { force: false });

  client.goneSessions.add(s1);
  const res = await seal();
  assert.equal(res.mode, 'requested');
  assert.ok(res.requestId);
  await until(() => existsSync(file) && !t.a2a.live(topic.id).length, 'gone handoff written and shadow turn settled');

  assert.equal(t.instances.session(topic.id, member.id), undefined, 'no empty replacement session is registered');
  assert.equal(t.instances.opening(topic.id, member.id), true, 'next normal delivery will open fresh');
  assert.equal(t.instances.list().length, 0, 'no idle empty instance left running');
  assert.ok(t.messages.stored(res.requestId, { includeDeleted: true })?.deletedAt !== undefined, 'shadow request was withdrawn');
  assert.equal(client.startedInputs.length, 1, 'did not start an extra empty session for the canceled shadow request');

  t.say(topic.id, `${mention('ann')} 下一条正常消息`);
  await until(() => !t.a2a.live(topic.id).length && t.instances.session(topic.id, member.id) !== undefined, 'normal turn opens fresh session');
  const nextTurn = t.a2a.turns(topic.id)[0]!;
  assert.notEqual(nextTurn.sessionId, s1);
  assert.match(nextTurn.inputText, /\[本主题上次记录的进度和下一步\]/);
  assert.match(nextTurn.inputText, new RegExp(`上一轮客户端会话：${s1}`));
  assert.match(nextTurn.inputText, /原会话已不存在（gone）/);
});

test('silent fallback redacts scoped failure notes on disk and filters public failure notes by floor on opening', async (tCtx) => {
  const client = controlledPlugin('fail-scope');
  const { t, member, topic, file, seal } = await fixture('fail-scope', [client.plugin]);
  tCtx.after(() => t.close());

  t.say(topic.id, `${mention('ann')} 首轮建会话`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 1, 'initial turn');

  // 1. Account failure on a scoped private turn: error body must not be persisted or leaked to public opening.
  client.setNextError('SECRET_SCOPED_QUOTA_ERR', 'account');
  t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [member.id],
    visibility: [member.id, 'owner'], content: '@ann 私密回合撞额度',
  });
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 2, 'scoped failed turn');

  const resScoped = await seal();
  assert.equal(resScoped.mode, 'silent');
  const persistedScoped = readFileSync(file, 'utf8');
  assert.doesNotMatch(persistedScoped, /SECRET_SCOPED_QUOTA_ERR/, 'scoped turn error body must never be persisted');
  assert.match(persistedScoped, /原会话账号或额度不可用/);

  t.say(topic.id, `${mention('ann')} 公开主线重开`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 3, 'public reopen');
  assert.doesNotMatch(t.a2a.turns(topic.id)[0]!.inputText, /SECRET_SCOPED_QUOTA_ERR/);

  // 2. Account failure on public Floor A: must not leak into public Floor B opening, while allowed in Floor A.
  const floorA = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '楼A主题' });
  const floorB = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '楼B主题' });
  client.setNextError('FLOOR_A_ACCOUNT_ERR', 'account');
  t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [member.id],
    replyTo: floorA.id, content: '@ann 楼A撞额度',
  });
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 4, 'floor A failed turn');

  const resFloorA = await seal();
  assert.equal(resFloorA.mode, 'silent');
  assert.match(readFileSync(file, 'utf8'), /FLOOR_A_ACCOUNT_ERR/);

  t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [member.id],
    replyTo: floorB.id, content: '@ann 楼B重开',
  });
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 5, 'floor B reopen');
  assert.doesNotMatch(t.a2a.turns(topic.id)[0]!.inputText, /FLOOR_A_ACCOUNT_ERR/, 'Floor A failure note must not leak into Floor B opening');
});

test('deleting the trigger during opening start hands the shared instance cleanly to a waiting next delivery with opening context', async (tCtx) => {
  const client = controlledPlugin('concurrent-open');
  const { t, member, topic, seal } = await fixture('concurrent-open', [client.plugin]);
  tCtx.after(() => t.close());

  t.topics.setSummary(topic.id, '并发首轮交接验证摘要。');
  t.say(topic.id, `${mention('ann')} 首轮建会话`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 1, 'initial turn');
  const s1 = t.instances.session(topic.id, member.id)!;
  await seal({ immediate: true });
  assert.equal(t.instances.session(topic.id, member.id), undefined);

  // Pause the fresh instance start, delete m1 while starting, then enqueue m2 waiting on the same starting handle.
  client.pauseStart();
  const m1 = t.say(topic.id, `${mention('ann')} 第一条待删消息`).message;
  await until(() => client.startCount() === 2, 'opening start in flight');
  t.messages.remove(m1.id, 'owner');
  await until(() => !t.a2a.live(topic.id).length, 'm1 turn canceled synchronously');

  t.say(topic.id, `${mention('ann')} 第二条紧随消息`);
  await until(() => t.a2a.live(topic.id).length === 1, 'm2 turn waiting on the same starting instance');
  client.releaseStart();

  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).some((turn) => turn.inputText.includes('第二条紧随消息') && turn.status !== 'running'), 'm2 turn settled');
  const m2Turn = t.a2a.turns(topic.id).find((turn) => turn.inputText.includes('第二条紧随消息'))!;
  assert.equal(m2Turn.status, 'completed', m2Turn.error ?? undefined);
  assert.notEqual(m2Turn.sessionId, s1);
  assert.match(m2Turn.inputText, /\[本主题上次记录的进度和下一步\]/, 'waiting delivery still receives opening handoff context');
  assert.match(m2Turn.inputText, new RegExp(`上一轮客户端会话：${s1}`));
});

test('deleting every source message of a multi-message preparing turn cancels it synchronously and leaves no empty session', async (tCtx) => {
  const client = controlledPlugin('multi-delete');
  const { t, member, topic } = await fixture('multi-delete', [client.plugin]);
  tCtx.after(() => t.close());

  client.pauseStart();
  t.a2a.hold(true);
  const m1 = t.say(topic.id, `${mention('ann')} 批消息一`).message;
  const m2 = t.say(topic.id, `${mention('ann')} 批消息二`).message;
  t.a2a.hold(false);
  await until(() => client.startCount() === 1 && t.a2a.live(topic.id).length === 1, 'batched opening start in flight');

  t.messages.remove(m1.id, 'owner');
  assert.equal(t.a2a.live(topic.id).length, 1, 'deleting only one of two triggers keeps the preparing turn alive');

  t.messages.remove(m2.id, 'owner');
  assert.equal(t.a2a.live(topic.id).length, 0, 'deleting the last remaining trigger cancels the preparing turn synchronously');

  client.releaseStart();
  await until(() => t.instances.list().length === 0, 'unused opening instance reclaimed');
  assert.equal(t.instances.session(topic.id, member.id), undefined, 'no empty session left registered');
  assert.equal(t.instances.opening(topic.id, member.id), true);
});

test('a waiting normal delivery still opens a fresh session with handoff notes when a canceled shadow seal hits SessionGoneError', async (tCtx) => {
  const client = controlledPlugin('gone-concurrent');
  const { t, member, topic, seal } = await fixture('gone-concurrent', [client.plugin]);
  tCtx.after(() => t.close());

  t.topics.setSummary(topic.id, '并发 SessionGone 交接摘要。');
  t.say(topic.id, `${mention('ann')} 首轮建会话`);
  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).length === 1, 'initial turn');
  const oldSession = t.instances.session(topic.id, member.id)!;
  await t.instances.stop({ topicId: topic.id, memberId: member.id }, { force: false });

  client.goneSessions.add(oldSession);
  client.pauseStart();
  await seal();
  await until(() => client.startCount() === 2, 'shadow resume start in flight');

  // Enqueue a normal user turn while the shadow resume is in flight; when SessionGoneError cancels the shadow turn,
  // the waiting normal delivery must still proceed to open a fresh session with structured handoff notes.
  t.say(topic.id, `${mention('ann')} 并发到达的正常消息`);
  client.releaseStart();

  await until(() => !t.a2a.live(topic.id).length && t.a2a.turns(topic.id).some((turn) => turn.inputText.includes('并发到达的正常消息') && turn.status !== 'running'), 'waiting normal delivery settled');
  const normalTurn = t.a2a.turns(topic.id).find((turn) => turn.inputText.includes('并发到达的正常消息'))!;
  assert.equal(normalTurn.status, 'completed', normalTurn.error ?? undefined);
  assert.notEqual(normalTurn.sessionId, oldSession);
  assert.match(normalTurn.inputText, /\[本主题上次记录的进度和下一步\]/);
  assert.match(normalTurn.inputText, new RegExp(`上一轮客户端会话：${oldSession}`));
});
