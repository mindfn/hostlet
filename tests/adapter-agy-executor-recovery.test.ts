import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Adapter, Instance, InstanceContext, InstanceEvent, Member } from 'hostlet/sdk';
import { OWNER_ID, TurnFailureError } from 'hostlet/sdk';
import {
  AGY_STARTUP_RETRY_DELAYS_MS, openAgyWithMcpRecovery, takeAgyMcpStartupRetry,
} from '../src/plugins/adapter-agy/mcp-recovery.ts';
import {
  AGY_INLINE_MEDIA_BUDGET_ERROR, agyExperimentsFailure, agyModelsFailure, agySessionFailure,
  agyStartupFailure, isAgyInlineMediaBudgetError, needsAgyInstanceRestart, withAgyExecutorRecovery,
} from '../src/plugins/adapter-agy/terminal.ts';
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
const modelsRequestFailure = (host: string, detail: string) =>
  `Failed to poll FetchAvailableModels: Post "https://${host}/v1internal:fetchAvailableModels": ${detail}`;
const loadCodeAssistFailure = (host: string, detail: string) =>
  `Failed to poll FetchAvailableModels: failed to get load code assist response: Post "https://${host}/v1internal:loadCodeAssist": ${detail}`;

test('agy reads post-login discovery and model-catalog errors without interpreting non-transient causes', () => {
  const log = join(testDirectory('hostlet-agy-experiments-log-'), 'agy.log');
  const oauth = 'I1126 04:50:05.051528     384 server_oauth.go:226] OAuth: authenticated successfully as fixture\n';
  const line = (message: string) => `E1126 04:50:05.051529     384 errorreport.go:282] ${message}\n`;
  const serverLine = (message: string) => `E1126 04:50:05.051530     384 server.go:947] ${message}\n`;
  const advertised = (count: number) =>
    `I1126 04:50:05.051531     384 session_handlers.go:403] Advertising available models to client: current=gemini-4-neon-high, count=${count}\n`;
  const request = requestFailure('code.example', 'request failed');
  const modelsReq = modelsRequestFailure('code.example', 'EOF');
  const lcaReq = loadCodeAssistFailure('code.example', 'net/http: TLS handshake timeout');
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
  for (const message of [
    unavailable,
    'Failed to poll ListExperiments: HTTP 502: bad gateway',
    'Failed to poll ListExperiments: context deadline exceeded',
  ]) {
    writeFileSync(log, oauth + line(message));
    assert.equal(agyExperimentsFailure(log), message);
  }
  writeFileSync(log, oauth + line(unavailable) + line(request));
  assert.equal(agyExperimentsFailure(log), request);

  // Model-catalog failures (fetchAvailableModels & loadCodeAssist)
  for (const text of [
    line(modelsReq), line(modelsReq) + oauth,
    oauth + line('Failed to poll FetchAvailableModels: error getting token source: You are not logged into Antigravity.'),
    oauth + line('Failed to poll FetchAvailableModels: PERMISSION_DENIED (code 403): denied'),
    oauth + line('Failed to poll FetchAvailableModels: RESOURCE_EXHAUSTED (code 429): limited'),
    oauth + line(modelsReq.replace('fetchAvailableModels', 'listExperiments')),
    oauth + line(modelsReq) + advertised(23),
    oauth + serverLine('failed to get model config: PERMISSION_DENIED (code 403): denied'),
  ]) {
    writeFileSync(log, text);
    assert.equal(agyModelsFailure(log), undefined, text);
  }
  for (const message of [
    modelsReq,
    lcaReq,
    'Failed to poll FetchAvailableModels: UNAVAILABLE (code 503): service unavailable',
    'Failed to poll FetchAvailableModels: failed to get load code assist response: context deadline exceeded',
  ]) {
    writeFileSync(log, oauth + line(message));
    assert.equal(agyModelsFailure(log), message);
  }
  // count=0 does not suppress a model-catalog failure.
  writeFileSync(log, oauth + line(modelsReq) + advertised(0));
  assert.equal(agyModelsFailure(log), modelsReq);
  // Falls back to server.go model-config error when errorreport poll line is absent.
  const serverModelErr = 'failed to get model config: failed to get load code assist response: Post "https://code.example/v1internal:loadCodeAssist": EOF';
  writeFileSync(log, oauth + serverLine(serverModelErr));
  assert.equal(agyModelsFailure(log), serverModelErr);

  // Combined startup check: models always checked, experiments gated by checkExperiments.
  writeFileSync(log, oauth + line(request));
  assert.equal(agyStartupFailure(log, { checkExperiments: true }), request);
  assert.equal(agyStartupFailure(log, { checkExperiments: false }), undefined);
  writeFileSync(log, oauth + line(modelsReq));
  assert.equal(agyStartupFailure(log, { checkExperiments: false }), modelsReq);
});

test('openAgyWithMcpRecovery retries with spaced backoff, reports final error, and aborts backoff on stop', async () => {
  const logs: string[] = [];
  const ctx = fakeContext([], logs);
  const startInput = { cwd: '.', opening: true, mcpServers: [], options: {} };

  // Recovers on 3rd attempt (even with empty mcpServers) and delegates send/append to the healthy attempt.
  let attempts = 0;
  let stops = 0;
  const sent: string[] = [];
  const recovering = openAgyWithMcpRecovery(ctx, () => {
    const num = ++attempts;
    return {
      instance: {
        pid: 1000 + num,
        async start() { return `ses-${num}`; },
        send(input) { sent.push(`${num}:${input.turnId}`); },
        async append() {},
        async interrupt() {},
        answer() {},
        async stop() { stops++; },
      },
      startupFailure: () => num < 3 ? `attempt-${num}-eof` : undefined,
    };
  }, [5, 5, 5]);
  const sid = await recovering.start(startInput);
  assert.equal(sid, 'ses-3');
  assert.equal(attempts, 3);
  assert.equal(stops, 2);
  assert.equal(recovering.pid, 1003);
  recovering.send({ turnId: 't1', text: 'hi', attachments: [] });
  assert.deepEqual(sent, ['3:t1']);

  // Exhausting all retries throws the final attempt's exact upstream error.
  let failAttempts = 0;
  const exhausted = openAgyWithMcpRecovery(ctx, () => {
    const num = ++failAttempts;
    return {
      instance: {
        pid: 2000 + num,
        async start() { return `ses-${num}`; },
        send() {},
        async interrupt() {},
        answer() {},
        async stop() {},
      },
      startupFailure: () => `attempt-${num}-eof`,
    };
  }, [5, 5, 5]);
  await assert.rejects(exhausted.start(startInput), /attempt-4-eof/);
  assert.equal(failAttempts, 4);

  // Calling stop() during backoff cancels the timer immediately without opening another process.
  let abortAttempts = 0;
  const aborting = openAgyWithMcpRecovery(ctx, () => {
    const num = ++abortAttempts;
    return {
      instance: {
        pid: 3000 + num,
        async start() { return `ses-${num}`; },
        send() {},
        async interrupt() {},
        answer() {},
        async stop() {},
      },
      startupFailure: () => 'transient-eof',
    };
  }, [60_000]);
  const t0 = Date.now();
  const starting = aborting.start(startInput);
  await until(() => logs.some((line) => line.includes('transient-eof')), 'backoff wait to begin');
  await aborting.stop({ force: true });
  await starting;
  assert.ok(Date.now() - t0 < 2000, 'stop() must abort backoff wait immediately');
  assert.equal(abortAttempts, 1);
});

test('takeAgyMcpStartupRetry reopens cached MCP once, lets a second hang through, and preserves model failures', () => {
  const cached = { reopened: false };
  assert.equal(takeAgyMcpStartupRetry(cached, undefined, 'cached MCP pending'), 'cached MCP pending');
  assert.equal(cached.reopened, true);
  assert.equal(takeAgyMcpStartupRetry(cached, undefined, 'cached MCP pending'), undefined);

  const cold = { reopened: false };
  assert.equal(takeAgyMcpStartupRetry(cold, undefined, undefined), undefined);
  assert.equal(cold.reopened, false);

  const model = { reopened: false };
  assert.equal(takeAgyMcpStartupRetry(model, 'model catalog unavailable', 'cached MCP pending'), 'model catalog unavailable');
  assert.equal(model.reopened, false);
});

test('openAgyWithMcpRecovery dispatches after one cached MCP reopen whether the retry becomes ready or stays pending', async () => {
  for (const retryStillPending of [false, true]) {
    const ctx = fakeContext([], []);
    const state = { reopened: false };
    const sent: string[] = [];
    let attempts = 0;
    const recovering = openAgyWithMcpRecovery(ctx, () => {
      const attempt = ++attempts;
      return {
        instance: {
          pid: 4_000 + attempt,
          async start() { return `session-${attempt}`; },
          send(input) { sent.push(`${attempt}:${input.turnId}`); },
          async interrupt() {},
          answer() {},
          async stop() {},
        },
        startupFailure: () => takeAgyMcpStartupRetry(
          state,
          undefined,
          attempt === 1 || (retryStillPending && attempt === 2) ? 'cached MCP pending' : undefined,
        ),
      };
    }, [1, 1, 1]);
    assert.equal(await recovering.start({ cwd: '.', opening: true, mcpServers: [], options: {} }), 'session-2');
    recovering.send({ turnId: retryStillPending ? 'still-pending' : 'ready', text: 'prompt', attachments: [] });
    assert.deepEqual(sent, [`2:${retryStillPending ? 'still-pending' : 'ready'}`]);
  }

  const modelState = { reopened: false };
  const modelCtx = fakeContext([], []);
  let modelAttempts = 0;
  const modelFailure = openAgyWithMcpRecovery(modelCtx, () => {
    const attempt = ++modelAttempts;
    return {
      instance: {
        pid: 5_000 + attempt,
        async start() { return `model-session-${attempt}`; },
        send() {},
        async interrupt() {},
        answer() {},
        async stop() {},
      },
      startupFailure: () => takeAgyMcpStartupRetry(modelState, `model-${attempt}`, undefined),
    };
  }, [1, 1, 1]);
  await assert.rejects(modelFailure.start({ cwd: '.', opening: true, mcpServers: [], options: {} }), /model-4/);
  assert.equal(modelAttempts, 4);
});

test('agy retries startup failures across bounded attempts and preserves the same session on exhaustion', async () => {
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

    // Two transient startup failures (FetchAvailableModels + ListExperiments) recover automatically on the 3rd attempt.
    writeFileSync(faultFile, JSON.stringify([modelsRequestFailure('first.example', 'EOF'), unavailable]));
    say('restored-turn');
    await until(() => turns().length === 2 && turns()[0]?.status === 'completed', 'automatic resume recovery', 15_000);
    const attempts = loads();
    assert.deepEqual(attempts.map((attempt) => attempt.sessionId), [sessionId, sessionId, sessionId]);
    assert.equal(new Set(attempts.map((attempt) => attempt.pid)).size, 3);
    assert.equal(turns()[0]!.sessionId, sessionId);
    assert.equal(store.read()[sessionId]!.heard.length, 2);
    assert.match(store.read()[sessionId]!.heard[0]!, /original-history/);
    assert.match(store.read()[sessionId]!.heard[1]!, /restored-turn/);
    await stop();

    // Exhausting all startup attempts reports the final verbatim error without dispatching or sealing.
    const totalAttempts = AGY_STARTUP_RETRY_DELAYS_MS.length + 1;
    const finalError = loadCodeAssistFailure('final.example', 'EOF');
    writeFileSync(faultFile, JSON.stringify([
      requestFailure('first.example', 'EOF'),
      modelsRequestFailure('second.example', 'EOF'),
      requestFailure('third.example', 'EOF'),
      finalError,
    ]));
    say('retry-this-turn');
    await until(() => turns().length === 3 && turns()[0]?.status === 'failed', 'bounded startup retries', 20_000);
    const [failed] = turns();
    assert.equal(failed!.error, finalError);
    assert.equal(failed!.failure, undefined);
    assert.equal(failed!.dispatchedAt, null);
    assert.equal(host.instances.session(topic.id, member.id), sessionId);
    assert.equal(store.read()[sessionId]!.heard.length, 2);
    assert.deepEqual(loads().map((attempt) => attempt.sessionId), Array(3 + totalAttempts).fill(sessionId));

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

test('agy retries startup failures for a new session and reports the final i/o timeout after exhaustion', async () => {
  const storeFile = join(testDirectory('hostlet-agy-opening-store-'), 'sessions.db');
  const store = sessionStore(storeFile);
  const faultFile = `${storeFile}.experiments-unavailable`;
  writeFileSync(faultFile, JSON.stringify([modelsRequestFailure('first.example', 'EOF')]));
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
    await until(() => turns()[0]?.status === 'completed', 'first prompt on a fresh process', 15_000);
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
    const totalAttempts = AGY_STARTUP_RETRY_DELAYS_MS.length + 1;
    const finalError = requestFailure('final.example', 'i/o timeout');
    writeFileSync(faultFile, JSON.stringify([
      ...Array(totalAttempts - 1).fill(requestFailure('earlier.example', 'i/o timeout')),
      finalError,
    ]));
    say('first-prompt-after-handoff');
    await until(() => turns().length === 2 && turns()[0]?.status === 'failed', 'exhausted starts after sealing', 20_000);
    const [failed] = turns();
    assert.equal(failed!.error, finalError);
    assert.equal(failed!.failure, undefined);
    assert.equal(failed!.dispatchedAt, null);
    assert.equal(host.instances.session(topic.id, member.id), undefined);
    const failedStarts = agyStartups(storeFile).slice(2);
    assert.deepEqual(failedStarts.map((attempt) => attempt.method), Array(totalAttempts).fill('session/new'));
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

test('agy classifies inline media budget exceeded as a session failure across log and RPC channels', async () => {
  const media = 'mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824';
  const realError = `agent executor error: generating and executing: resolving message[130] media: ${media}`;
  const quoted404 = `agent executor error: generating and executing: Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: ["Example: ${media}"]`;
  assert.equal(isAgyInlineMediaBudgetError(realError), true);
  assert.equal(isAgyInlineMediaBudgetError(media), true);
  assert.equal(isAgyInlineMediaBudgetError(quoted404), false);
  assert.equal(isAgyInlineMediaBudgetError(`command returned: ${media}`), false);
  assert.equal(isAgyInlineMediaBudgetError(`Authentication required. Diagnostic: ${media}`), false);
  assert.equal(isAgyInlineMediaBudgetError('failed to construct executor: plan model not specified'), false);
  assert.equal(isAgyInlineMediaBudgetError('agent executor error: transport error (Unavailable, HTTP 503)'), false);
  assert.equal(isAgyInlineMediaBudgetError(undefined), false);

  assert.equal(agySessionFailure({}, { code: -32603, message: realError }), true);
  assert.equal(agySessionFailure({ details: realError }, { code: -32603, message: 'Internal error' }), true);
  assert.equal(agySessionFailure({ error: { message: realError } }, { code: -32603, message: 'Internal error' }), true);
  assert.equal(agySessionFailure({ details: quoted404 }, { code: -32603, message: 'Internal error' }), false);
  assert.equal(agySessionFailure({ details: 'HTTP 503 unavailable' }, { code: -32603, message: 'service unavailable' }), false);

  // Wrapper formats confirmed failure: 'session' (even when RPC message is generic 'Internal error')
  // and never overrides ACP's unclassified (command) or account (-32000) classifications.
  const { adapter, emit } = makeFakeAdapter();
  const events: InstanceEvent[] = [];
  const logs: string[] = [];
  const recycled: string[] = [];
  const wrapped = withAgyExecutorRecovery(adapter, (_scope, reason) => { recycled.push(reason); });
  wrapped.open(fakeContext(events, logs));
  emit({ type: 'turn_end', turn: 'turn_media', outcome: 'failed', error: 'Internal error', failure: 'session' });
  emit({ type: 'turn_end', turn: 'turn_cmd', outcome: 'failed', error: `command returned: ${media}` });
  emit({ type: 'turn_end', turn: 'turn_auth', outcome: 'failed', error: `Authentication required. Diagnostic: ${media}` });
  assert.equal(recycled.length, 0);
  assert.deepEqual(events, [
    { type: 'turn_end', turn: 'turn_media', outcome: 'failed', error: AGY_INLINE_MEDIA_BUDGET_ERROR, failure: 'session' },
    { type: 'turn_end', turn: 'turn_cmd', outcome: 'failed', error: `command returned: ${media}` },
    { type: 'turn_end', turn: 'turn_auth', outcome: 'failed', error: `Authentication required. Diagnostic: ${media}` },
  ]);

  // Start-time TurnFailureError('session') with generic 'Internal error' is also rewritten to the 24 MiB explanation.
  const failingStartAdapter: Adapter = {
    ...adapter,
    open(ctx) {
      const inner = adapter.open(ctx);
      return {
        ...inner,
        async start() { throw new TurnFailureError('session', new Error('Internal error')); },
      };
    },
  };
  const wrappedStart = withAgyExecutorRecovery(failingStartAdapter, () => { recycled.push('unexpected'); });
  const instance = wrappedStart.open(fakeContext(events, logs));
  await assert.rejects(
    instance.start({ cwd: '.', opening: true, mcpServers: [], options: {} }),
    (error: unknown) => error instanceof TurnFailureError && error.failure === 'session' && error.message === AGY_INLINE_MEDIA_BUDGET_ERROR,
  );
  assert.equal(recycled.length, 0);
});

test('agy respects ACP command/auth/quoted-404 errors and formats RPC details/result/load session failures with old sessionId', async () => {
  const dir = testDirectory('hostlet-agy-rpc-media-');
  const peerScript = join(dir, 'peer.mjs');
  const media = 'mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824';
  const real = `agent executor error: generating and executing: resolving message[130] media: ${media}`;
  const quoted = `agent executor error: generating and executing: Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: ["Example: ${media}"]`;
  writeFileSync(peerScript, `
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
const mode = process.argv[2];
const real = ${JSON.stringify(real)};
const media = ${JSON.stringify(media)};
const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\\n');
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (method === 'session/new') send({ id, result: { sessionId: randomUUID() } });
  else if (method === 'session/prompt' && mode.startsWith('load')) {
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
    send({ id, result: { stopReason: 'end_turn' } });
  } else if (method === 'session/load' || method === 'session/prompt') {
    const error = { code: -32603, message: 'Internal error' };
    if (mode === 'command') Object.assign(error, { message: 'command returned: ' + media, data: { service: 'command' } });
    else if (mode === 'auth') Object.assign(error, { code: -32000, message: 'Authentication required. Diagnostic: ' + media, data: { details: real } });
    else if (mode === 'result') error.data = { error: { message: real } };
    else if (mode.endsWith('details')) error.data = { details: real };
    else error.message = real;
    send(mode === 'result' ? { id, result: { stopReason: 'error', error } } : { id, error });
  } else if (id !== undefined) send({ id, result: {} });
}
`);
  const modes = ['log-quoted', 'details', 'result', 'command', 'auth', 'load', 'load-details'] as const;
  for (const mode of modes) {
    const storeFile = join(dir, `${mode}.db`);
    process.env.FAKE_ACP_STORE = storeFile;
    const command = mode === 'log-quoted'
      ? fakeAgyCommand()
      : `"${process.execPath}" "${peerScript}" ${mode}`;
    const t = await testHost();
    try {
      const m = t.members.save({ name: `Agy ${mode}`, handle: `agy-${mode}`, adapter: 'agy', options: { command } });
      const topic = t.topics.create({ title: `agy ${mode}` }).id;
      let seed: string | undefined;
      if (mode === 'log-quoted' || mode.startsWith('load')) {
        t.say(topic, `${mention(m.handle)} seed`);
        await until(() => t.a2a.turns(topic)[0]?.status === 'completed', `${mode} seed`);
        seed = t.a2a.turns(topic)[0]!.sessionId!;
        if (mode.startsWith('load')) await t.instances.stop({ topicId: topic, memberId: m.id }, { force: false });
      }
      t.say(topic, mode === 'log-quoted' ? `${mention(m.handle)} test\n!agy-report ${JSON.stringify(quoted)}` : `${mention(m.handle)} test`);
      await until(() => t.a2a.turns(topic)[0]?.status === 'failed', `${mode} fails`);
      const [turn] = t.a2a.turns(topic);
      const sid = seed ?? turn!.sessionId!;
      const notices = await (await fetch(`${t.host.url}/api/notices`)).json() as { key?: string; text?: string }[];
      const notice = notices.find((n) => n.key === `member-health:${turn!.replyId}`)?.text;
      if (mode === 'log-quoted' || mode === 'command' || mode === 'auth') {
        assert.equal(turn!.failure, undefined, mode);
        assert.equal(t.instances.session(topic, m.id), sid, `${mode} must keep session binding`);
        assert.deepEqual(t.instances.sessionEnds(topic), [], `${mode} must not seal`);
      } else {
        assert.equal(turn!.failure, 'session', mode);
        assert.equal(turn!.sessionId, sid, `${mode} failed turn keeps old sessionId`);
        assert.ok(t.a2a.turns(topic, { sessionId: sid }).some((item) => item.id === turn!.id), `${mode} findable by old sessionId`);
        assert.equal(t.instances.session(topic, m.id), undefined, `${mode} auto-sealed`);
        assert.deepEqual(t.instances.sessionEnds(topic).map((e) => e.reason), ['session'], mode);
        assert.match(turn!.error!, /24 MiB/, mode);
        assert.match(notice ?? '', /24 MiB/, mode);
        if (mode.startsWith('load')) assert.equal(turn!.dispatchedAt, null, `${mode} remains undispatched`);
      }
    } finally {
      await t.close();
      delete process.env.FAKE_ACP_STORE;
    }
  }
});

test('agy inline media budget exceeded auto-seals the session, raises one member-health notice, and retries in a new session', async () => {
  const storeFile = join(testDirectory('hostlet-agy-media-budget-store-'), 'sessions.db');
  const store = sessionStore(storeFile);
  process.env.FAKE_ACP_STORE = storeFile;
  const t = await testHost();
  try {
    const member = t.members.save({
      name: 'Gemini Media', handle: 'gemini-media', adapter: 'agy', options: { command: fakeAgyCommand() },
    });
    const topic = t.topics.create({ title: 'agy inline media budget exceeded' });
    const pidOf = () => t.instances.list().find((entry) => entry.topicId === topic.id && entry.memberId === member.id)?.pid;

    t.say(topic.id, `${mention(member.handle)} step 1`);
    await until(() => t.a2a.turns(topic.id)[0]?.status === 'completed', 'initial agy turn');
    const [turn1] = t.a2a.turns(topic.id);
    const oldSessionId = turn1!.sessionId!;
    const oldPid = pidOf();
    assert.ok(oldSessionId);
    assert.ok(oldPid);

    const mediaBudgetError = 'agent executor error: generating and executing: resolving message[130] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824';
    t.say(topic.id, `${mention(member.handle)} inspect video\n!agy-report-after-first ${JSON.stringify(mediaBudgetError)}`);
    await until(() => t.a2a.turns(topic.id).length === 2 && t.a2a.turns(topic.id)[0]?.status === 'failed', 'media budget turn to fail');
    const [failed] = t.a2a.turns(topic.id);
    assert.equal(failed!.sessionId, oldSessionId, 'failed turn keeps old sessionId for history lookup');
    assert.equal(failed!.failure, 'session');
    assert.ok(failed!.error?.includes(AGY_INLINE_MEDIA_BUDGET_ERROR));
    assert.match(failed!.error!, /宿主已自动封存原会话/);

    // Session is sealed automatically and old process is retired.
    assert.equal(t.instances.session(topic.id, member.id), undefined);
    await until(() => pidOf() === undefined, 'old agy process stopped after auto-seal');
    const ends = t.instances.sessionEnds(topic.id);
    assert.ok(ends.some((end) => end.memberId === member.id && end.sessionId === oldSessionId && end.reason === 'session'));
    const [participant] = t.participants(topic.id);
    assert.equal(participant!.state, 'sealed');
    assert.equal(participant!.sessionId, null);
    assert.equal(participant!.sessions.find((s) => s.sessionId === oldSessionId)?.reason, 'session');

    // A session failure is a failed turn like any other: one member-health notice with Retry.
    const notices = await (await fetch(`${t.host.url}/api/notices`)).json() as { key?: string; text?: string; actions?: { method?: string; path?: string; body?: { attempts?: { replyId: string; turnId: string }[] } }[] }[];
    const failureNotice = notices.find((notice) => notice.key === `member-health:${failed!.replyId}`);
    assert.ok(failureNotice, 'member-health should send an inbox notice for the session failure');
    assert.ok(failureNotice!.text?.replace(/\\/g, '').includes(AGY_INLINE_MEDIA_BUDGET_ERROR));
    assert.ok(failureNotice!.actions?.some((item) => item.method === 'POST' && item.path?.endsWith('/retry')
      && item.body?.attempts?.[0]?.replyId === failed!.replyId && item.body.attempts[0].turnId === failed!.id), 'notice should offer Retry action');
    const health = t.host.runtime.get('memberHealth').status(member.id, OWNER_ID);
    assert.equal(health.state, 'failed');

    // Retrying enters a brand-new session with opening ④ referencing the sealed session and reason.
    assert.equal(t.a2a.retry(topic.id, failed!.replyId, failed!.id).mode, 'replay');
    await until(() => t.a2a.turns(topic.id)[0]?.status === 'completed', 'retry completes in fresh session');
    const [retried] = t.a2a.turns(topic.id);
    assert.ok(retried!.sessionId);
    assert.notEqual(retried!.sessionId, oldSessionId);
    const newHeard = store.read()[retried!.sessionId!]!.heard[0]!;
    assert.ok(newHeard.includes(oldSessionId), 'fresh session opening should reference old sessionId');
    assert.match(newHeard, /会话不可继续，已自动封存（session）/);
  } finally {
    await t.close();
    delete process.env.FAKE_ACP_STORE;
  }
});
