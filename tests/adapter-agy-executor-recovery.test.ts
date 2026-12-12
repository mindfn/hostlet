import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Adapter, Instance, InstanceContext, InstanceEvent, Member } from 'hostlet/sdk';
import { agyExperimentsFailure, needsAgyInstanceRestart, withAgyExecutorRecovery } from '../src/plugins/adapter-agy/terminal.ts';
import { sessionStore } from './fixtures/acp-sessions.ts';
import { mention, testDirectory, testHost, until } from './helpers.ts';

const fakeScript = fileURLToPath(new URL('./fake-acp.ts', import.meta.url));

function fakeAgyCommand(...fixtureArgs: string[]) {
  const windows = process.platform === 'win32';
  const path = join(testDirectory('hostlet-agy-recovery-exec-'), windows ? 'agy.cmd' : 'agy');
  const args = [process.execPath, fakeScript, ...fixtureArgs];
  const line = windows
    ? `@echo off\r\n${args.map((arg) => `"${arg}"`).join(' ')} --fixture-agy %*\r\n`
    : `#!/bin/sh\nexec ${args.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(' ')} --fixture-agy "$@"\n`;
  writeFileSync(path, line, { mode: 0o755 });
  return `"${path}" acp`;
}

function agyStartups(storeFile: string) {
  return readFileSync(`${storeFile}.startups`, 'utf8').trim().split('\n')
    .map((line) => JSON.parse(line) as { method: string; sessionId: string; pid: number });
}

const unavailable = 'Failed to poll ListExperiments: UNAVAILABLE (code 503): service unavailable';
const requestFailure = (host: string, detail: string) =>
  `Failed to poll ListExperiments: Post "https://${host}/v1internal:listExperiments": ${detail}`;

test('agy reads the last post-login discovery request error without interpreting its cause', () => {
  const log = join(testDirectory('hostlet-agy-experiments-log-'), 'agy.log');
  const oauth = 'I1126 04:50:05.051528     384 server_oauth.go:226] OAuth: authenticated successfully as fixture\n';
  const line = (message: string) => `E1126 04:50:05.051529     384 errorreport.go:282] ${message}\n`;
  const request = requestFailure('code.example', 'request failed');
  for (const text of [
    line(request), line(unavailable) + oauth,
    oauth + line('Failed to poll ListExperiments: error getting token source: You are not logged into Antigravity.'),
    oauth + line('Failed to poll ListExperiments: PERMISSION_DENIED (code 403): denied'),
    oauth + line('Failed to poll ListExperiments: PERMISSION_DENIED (code 403): example HTTP 503'),
    oauth + line('Failed to poll ListExperiments: RESOURCE_EXHAUSTED (code 429): limited'),
    oauth + line(request.replace('listExperiments', 'fetchAvailableModels')),
  ]) {
    writeFileSync(log, text);
    assert.equal(agyExperimentsFailure(log), undefined, text);
  }
  for (const message of [unavailable, 'Failed to poll ListExperiments: HTTP 502: bad gateway']) {
    writeFileSync(log, oauth + line(message));
    assert.equal(agyExperimentsFailure(log), message);
  }
  writeFileSync(log, oauth + line(unavailable) + line(request));
  assert.equal(agyExperimentsFailure(log), request);
});

test('agy reloads the same session once and reports the second EOF before dispatch', async () => {
  const storeFile = join(testDirectory('hostlet-agy-resume-store-'), 'sessions.db');
  const store = sessionStore(storeFile);
  const faultFile = `${storeFile}.experiments-unavailable`;
  writeFileSync(faultFile, '[]');
  process.env.FAKE_ACP_STORE = storeFile;
  const host = await testHost();
  try {
    const member = host.members.save({
      name: 'Gemini MCP', handle: 'gemini-mcp', adapter: 'agy', options: { command: fakeAgyCommand('--fixture-agy-experiments') },
    });
    const topic = host.topics.create({ title: 'Gemini MCP resume' });
    const scope = { topicId: topic.id, memberId: member.id };
    const turns = () => host.a2a.turns(topic.id);
    const loads = () => agyStartups(storeFile).filter((attempt) => attempt.method === 'session/load');
    const say = (text: string) => host.say(topic.id, `${mention(member.handle)} ${text}`);
    const stop = () => host.instances.stop(scope, { force: false, reason: 'exercise a saved session' });

    say('original-history');
    await until(() => turns()[0]?.status === 'completed', 'initial turn');
    const sessionId = turns()[0]!.sessionId!;
    assert.ok(sessionId);
    await stop();

    writeFileSync(faultFile, JSON.stringify([unavailable]));
    say('restored-turn');
    await until(() => turns().length === 2 && turns()[0]?.status === 'completed', 'automatic resume recovery');
    const attempts = loads();
    assert.deepEqual(attempts.map((attempt) => attempt.sessionId), [sessionId, sessionId]);
    assert.notEqual(attempts[0]!.pid, attempts[1]!.pid);
    assert.equal(turns()[0]!.sessionId, sessionId);
    assert.equal(store.read()[sessionId]!.heard.length, 2);
    assert.match(store.read()[sessionId]!.heard[0]!, /original-history/);
    assert.match(store.read()[sessionId]!.heard[1]!, /restored-turn/);
    await stop();

    const second = requestFailure('second.example', 'EOF');
    writeFileSync(faultFile, JSON.stringify([requestFailure('first.example', 'EOF'), second]));
    say('retry-this-turn');
    await until(() => turns().length === 3 && turns()[0]?.status === 'failed', 'bounded startup retries');
    const [failed] = turns();
    assert.equal(failed!.error, second);
    assert.equal(failed!.failure, undefined);
    assert.equal(failed!.retryAt, undefined);
    assert.equal(failed!.dispatchedAt, null);
    assert.equal(host.instances.session(topic.id, member.id), sessionId);
    assert.equal(store.read()[sessionId]!.heard.length, 2);
    assert.deepEqual(loads().map((attempt) => attempt.sessionId), Array(4).fill(sessionId));

    host.a2a.retry(topic.id, failed!.replyId, failed!.id);
    await until(() => turns()[0]?.status === 'completed', 'retry after local service recovery');
    assert.equal(turns()[0]!.replyId, failed!.replyId);
    assert.equal(turns()[0]!.sessionId, sessionId);
    assert.equal(store.read()[sessionId]!.heard.length, 3);
    assert.match(store.read()[sessionId]!.heard[2]!, /retry-this-turn/);
  } finally {
    await host.close();
    delete process.env.FAKE_ACP_STORE;
  }
});

test('agy retries MCP discovery once for a new session and reports the second i/o timeout', async () => {
  const storeFile = join(testDirectory('hostlet-agy-opening-store-'), 'sessions.db');
  const store = sessionStore(storeFile);
  const faultFile = `${storeFile}.experiments-unavailable`;
  writeFileSync(faultFile, JSON.stringify([unavailable]));
  process.env.FAKE_ACP_STORE = storeFile;
  const host = await testHost();
  try {
    const member = host.members.save({
      name: 'Gemini MCP', handle: 'gemini-mcp', adapter: 'agy', options: { command: fakeAgyCommand('--fixture-agy-experiments') },
    });
    const topic = host.topics.create({ title: 'Gemini MCP opening' });
    const turns = () => host.a2a.turns(topic.id);
    const say = (text: string) => host.say(topic.id, `${mention(member.handle)} ${text}`);

    say('first-prompt');
    await until(() => turns()[0]?.status === 'completed', 'first prompt on a fresh process');
    const attempts = agyStartups(storeFile);
    assert.deepEqual(attempts.map((attempt) => attempt.method), ['session/new', 'session/new']);
    const [discarded, opened] = attempts;
    assert.notEqual(discarded!.pid, opened!.pid);
    assert.notEqual(discarded!.sessionId, opened!.sessionId);
    assert.equal(turns()[0]!.sessionId, opened!.sessionId);
    assert.equal(host.instances.session(topic.id, member.id), opened!.sessionId);
    assert.deepEqual(store.read()[discarded!.sessionId]!.heard, []);
    assert.equal(store.read()[opened!.sessionId]!.heard.length, 1);

    await host.instances.seal(topic.id, member.id);
    const second = requestFailure('second.example', 'i/o timeout');
    writeFileSync(faultFile, JSON.stringify([requestFailure('first.example', 'i/o timeout'), second]));
    say('first-prompt-after-handoff');
    await until(() => turns().length === 2 && turns()[0]?.status === 'failed', 'two failed starts after sealing');
    const [failed] = turns();
    assert.equal(failed!.error, second);
    assert.equal(failed!.failure, undefined);
    assert.equal(failed!.retryAt, undefined);
    assert.equal(failed!.dispatchedAt, null);
    assert.equal(host.instances.session(topic.id, member.id), undefined);
    const failedStarts = agyStartups(storeFile).slice(2);
    assert.deepEqual(failedStarts.map((attempt) => attempt.method), ['session/new', 'session/new']);
    for (const attempt of failedStarts) assert.deepEqual(store.read()[attempt.sessionId]!.heard, []);

    host.a2a.retry(topic.id, failed!.replyId, failed!.id);
    await until(() => turns()[0]?.status === 'completed', 'first prompt after service recovery');
    const resumed = turns()[0]!;
    const latest = agyStartups(storeFile).at(-1)!;
    assert.equal(resumed.replyId, failed!.replyId);
    assert.equal(resumed.sessionId, latest.sessionId);
    assert.equal(latest.method, 'session/new');
    assert.notEqual(resumed.sessionId, opened!.sessionId);
    assert.equal(store.read()[latest.sessionId]!.heard.length, 1);
    assert.match(store.read()[latest.sessionId]!.heard[0]!, /first-prompt-after-handoff/);
  } finally {
    await host.close();
    delete process.env.FAKE_ACP_STORE;
  }
});

function makeFakeAdapter(): {
  adapter: Adapter;
  emit: (event: InstanceEvent) => void;
  stopCalls: { force: boolean }[];
} {
  let listener: ((event: InstanceEvent) => void) | undefined;
  const stopCalls: { force: boolean }[] = [];
  const adapter: Adapter = {
    title: 'Gemini',
    icon: '/clients/agy.svg',
    append: true,
    applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
    open(ctx: InstanceContext): Instance {
      listener = ctx.emit;
      return {
        pid: 4242,
        async start() { return 'ses_test'; },
        send() {},
        async append() {},
        async interrupt() {},
        answer() {},
        async stop(opts) { stopCalls.push(opts); },
      };
    },
  };
  return {
    adapter,
    emit(event) { listener?.(event); },
    stopCalls,
  };
}

function fakeContext(events: InstanceEvent[], logs: string[]): InstanceContext {
  const member: Member = {
    id: 'mem_test', name: 'Wasat', handle: 'wasat', adapter: 'agy', kind: 'agent', enabled: true, options: {},
  };
  return {
    topicId: 'top_test',
    member,
    emit: (event) => events.push(event),
    log: (msg) => logs.push(msg),
  };
}

test('needsAgyInstanceRestart matches only unrecoverable in-process model-state executor failures', () => {
  assert.equal(needsAgyInstanceRestart('failed to construct executor: plan model not specified; you must specify a valid model'), true);
  assert.equal(needsAgyInstanceRestart('failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found'), true);
  assert.equal(needsAgyInstanceRestart('failed to construct executor'), false);
  assert.equal(needsAgyInstanceRestart('agent executor error: generating and executing: request failed: EOF'), false);
  assert.equal(needsAgyInstanceRestart('agent executor error: generating and executing: transport error (Unavailable, HTTP 503): Service unavailable.'), false);
  assert.equal(needsAgyInstanceRestart('Gemini 本轮执行失败'), false);
  assert.equal(needsAgyInstanceRestart(undefined), false);
});

test('withAgyExecutorRecovery recycles the instance after turn_end settles and ignores ordinary failures', async () => {
  const { adapter, emit } = makeFakeAdapter();
  const events: InstanceEvent[] = [];
  const logs: string[] = [];
  const order: string[] = [];
  const recycled: { scope: { topicId: string; memberId: string }; reason: string }[] = [];

  const wrapped = withAgyExecutorRecovery(adapter, (scope, reason) => {
    order.push('stopInstance');
    recycled.push({ scope, reason });
  });
  assert.equal(wrapped.icon, '/clients/agy.svg');
  assert.equal(wrapped.append, true);

  const ctx = fakeContext(events, logs);
  const trackedCtx: InstanceContext = {
    ...ctx,
    emit(event) {
      order.push(`emit:${event.type}`);
      ctx.emit(event);
    },
  };
  const instance = wrapped.open(trackedCtx);
  assert.equal(instance.pid, 4242);
  assert.equal(typeof instance.append, 'function');

  // Ordinary failures and completed turns do not trigger instance recycling.
  emit({ type: 'turn_end', turn: 't1', outcome: 'completed' });
  emit({ type: 'turn_end', turn: 't2', outcome: 'failed', error: 'agent executor error: transport error (Unavailable, HTTP 503): Service unavailable.' });
  emit({ type: 'turn_end', turn: 't3', outcome: 'failed', error: 'failed to construct executor' });
  assert.equal(recycled.length, 0);

  // Unrecoverable model-state executor failure emits turn_end first, then recycles the instance once.
  emit({
    type: 'turn_end',
    turn: 't4',
    outcome: 'failed',
    error: 'failed to construct executor: plan model not specified; you must specify a valid model',
  });
  assert.equal(recycled.length, 1);
  assert.deepEqual(recycled[0]!.scope, { topicId: 'top_test', memberId: 'mem_test' });
  assert.deepEqual(order.slice(-2), ['emit:turn_end', 'stopInstance']);

  // Duplicate failures on an already-stopped instance do not double-stop.
  emit({
    type: 'turn_end',
    turn: 't5',
    outcome: 'failed',
    error: 'failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found',
  });
  assert.equal(recycled.length, 1);

  // Rejection from stopInstance is caught and logged instead of becoming unhandled.
  const failing = makeFakeAdapter();
  const failLogs: string[] = [];
  const wrappedFail = withAgyExecutorRecovery(failing.adapter, async () => {
    throw new Error('stop boom');
  });
  wrappedFail.open(fakeContext([], failLogs));
  failing.emit({
    type: 'turn_end',
    turn: 't6',
    outcome: 'failed',
    error: 'failed to construct executor: plan model not specified; you must specify a valid model',
  });
  await until(() => failLogs.length === 1, 'stop error to be logged');
  assert.match(failLogs[0]!, /stop boom/);
});

test('agy recycles the process on plan-model-missing and mid-session unknown-model errors while resuming the same session ID', async () => {
  const storeRoot = testDirectory('hostlet-agy-recovery-store-');
  const storeFile = join(storeRoot, 'sessions.db');
  const store = sessionStore(storeFile);
  process.env.FAKE_ACP_STORE = storeFile;

  const t = await testHost();
  try {
    const plugin = t.host.runtime.list().find((entry) => entry.name === 'adapter-agy');
    assert.equal(plugin?.icon, '/clients/agy.svg');

    // Case 1: First-turn plan model not specified -> process recycled, session preserved, retry spawns a new PID and resumes the exact same sessionId.
    const firstMember = t.members.save({
      name: 'Gemini First', handle: 'gemini-first', adapter: 'agy', options: { command: fakeAgyCommand() },
    });
    const firstTopic = t.topics.create({ title: 'agy first-turn plan model missing' });
    const pidOf = (topicId: string, memberId: string) =>
      t.instances.list().find((entry) => entry.topicId === topicId && entry.memberId === memberId)?.pid;

    const planError = 'failed to construct executor: plan model not specified; you must specify a valid model';
    t.say(firstTopic.id, `${mention(firstMember.handle)} initial question\n!agy-report ${JSON.stringify(planError)}`);
    await until(() => t.a2a.turns(firstTopic.id)[0]?.status === 'failed', 'first turn to fail');
    const [failedFirst] = t.a2a.turns(firstTopic.id);
    assert.equal(failedFirst!.error, planError);
    assert.equal(failedFirst!.failure, undefined);
    assert.ok(failedFirst!.sessionId);

    // The broken process is automatically stopped, while the saved session ID stays intact for resume.
    await until(() => pidOf(firstTopic.id, firstMember.id) === undefined, 'unhealthy agy process to be recycled');
    assert.equal(t.instances.session(firstTopic.id, firstMember.id), failedFirst!.sessionId);

    assert.equal(t.a2a.retry(firstTopic.id, failedFirst!.replyId, failedFirst!.id).mode, 'continue');
    await until(() => t.a2a.turns(firstTopic.id)[0]?.status === 'completed', 'retry to complete on fresh process');
    const [resumedFirst] = t.a2a.turns(firstTopic.id);
    assert.equal(resumedFirst!.sessionId, failedFirst!.sessionId);
    assert.ok(pidOf(firstTopic.id, firstMember.id) !== undefined);
    assert.match(store.read()[resumedFirst!.sessionId!]!.heard.at(-1)!, /\[系统\] 上一轮未能完成/);

    // Case 2: Mid-session unknown model key -> process recycled, prior conversation history & session ID preserved on retry.
    const midMember = t.members.save({
      name: 'Gemini Mid', handle: 'gemini-mid', adapter: 'agy', options: { command: fakeAgyCommand() },
    });
    const midTopic = t.topics.create({ title: 'agy mid-session unknown model key' });
    t.say(midTopic.id, `${mention(midMember.handle)} remember token ALPHA-42`);
    await until(() => t.a2a.turns(midTopic.id)[0]?.status === 'completed', 'turn 1 to complete');
    const [turn1] = t.a2a.turns(midTopic.id);
    const originalPid = pidOf(midTopic.id, midMember.id);
    assert.ok(originalPid);
    assert.ok(turn1!.sessionId);

    const unknownModelError = 'failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found';
    t.say(midTopic.id, `${mention(midMember.handle)} continue work\n!agy-report ${JSON.stringify(unknownModelError)}`);
    await until(() => t.a2a.turns(midTopic.id).length === 2 && t.a2a.turns(midTopic.id)[0]?.status === 'failed', 'turn 2 to fail');
    const [failedMid] = t.a2a.turns(midTopic.id);
    assert.equal(failedMid!.sessionId, turn1!.sessionId);
    assert.equal(failedMid!.error, unknownModelError);
    assert.equal(failedMid!.failure, undefined);

    await until(() => pidOf(midTopic.id, midMember.id) === undefined, 'mid-session broken process to be recycled');
    assert.equal(t.instances.session(midTopic.id, midMember.id), turn1!.sessionId);

    assert.equal(t.a2a.retry(midTopic.id, failedMid!.replyId, failedMid!.id).mode, 'continue');
    await until(() => t.a2a.turns(midTopic.id)[0]?.status === 'completed', 'mid-session retry to complete');
    const [resumedMid] = t.a2a.turns(midTopic.id);
    const recoveredPid = pidOf(midTopic.id, midMember.id);
    assert.ok(recoveredPid);
    assert.notEqual(recoveredPid, originalPid);
    assert.equal(resumedMid!.sessionId, turn1!.sessionId);
    const heard = store.read()[turn1!.sessionId!]!.heard;
    assert.ok(heard.some((entry) => entry.includes('ALPHA-42')), 'prior session history must remain intact');

    // Case 2b: Repeated model-state failures while upstream is still down keep preserving the same sessionId without creating a new session.
    const repeatPlanError = 'failed to construct executor: plan model not specified; you must specify a valid model';
    t.say(midTopic.id, `${mention(midMember.handle)} still outage\n!agy-report ${JSON.stringify(repeatPlanError)}`);
    await until(() => t.a2a.turns(midTopic.id).length === 4 && t.a2a.turns(midTopic.id)[0]?.status === 'failed', 'repeated outage turn to fail');
    const [failedRepeat] = t.a2a.turns(midTopic.id);
    assert.equal(failedRepeat!.sessionId, turn1!.sessionId);
    await until(() => pidOf(midTopic.id, midMember.id) === undefined, 'process recycled again on second outage');
    assert.equal(t.instances.session(midTopic.id, midMember.id), turn1!.sessionId);

    assert.equal(t.a2a.retry(midTopic.id, failedRepeat!.replyId, failedRepeat!.id).mode, 'continue');
    await until(() => t.a2a.turns(midTopic.id).length === 5 && t.a2a.turns(midTopic.id)[0]?.status === 'completed', 'second recovery retry to complete');
    const pidAfterRepeat = pidOf(midTopic.id, midMember.id);
    assert.ok(pidAfterRepeat);
    assert.notEqual(pidAfterRepeat, recoveredPid);
    assert.equal(t.a2a.turns(midTopic.id)[0]!.sessionId, turn1!.sessionId);

    // Case 3: Ordinary mid-session transport 503 does NOT tear down the healthy process.
    const transportError = 'agent executor error: generating and executing: transport error (Unavailable, HTTP 503): Service unavailable.';
    t.say(midTopic.id, `${mention(midMember.handle)} transient 503\n!agy-report ${JSON.stringify(transportError)}`);
    await until(() => t.a2a.turns(midTopic.id).length === 6 && t.a2a.turns(midTopic.id)[0]?.status === 'failed', 'transient 503 turn to fail');
    const [failed503] = t.a2a.turns(midTopic.id);
    assert.equal(failed503!.error, transportError);
    assert.equal(failed503!.failure, undefined);
    assert.equal(pidOf(midTopic.id, midMember.id), pidAfterRepeat);
    assert.equal(t.a2a.retry(midTopic.id, failed503!.replyId, failed503!.id).mode, 'continue');
    await until(() => t.a2a.turns(midTopic.id).length === 7 && t.a2a.turns(midTopic.id)[0]?.status === 'completed', 'transient 503 retry to complete');
    assert.equal(pidOf(midTopic.id, midMember.id), pidAfterRepeat);
    assert.equal(t.a2a.turns(midTopic.id)[0]!.sessionId, turn1!.sessionId);
  } finally {
    await t.close();
  }
});
