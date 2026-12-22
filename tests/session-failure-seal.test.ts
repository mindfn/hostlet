import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import type { Adapter, Instance, InstanceContext, Plugin, StartInput, TurnFailure, TurnInput } from 'hostlet/sdk';
import { TurnFailureError } from 'hostlet/sdk';
import { mention, testHost, until } from './helpers.ts';

interface TurnStep {
  mode: 'complete' | 'fail-session' | 'fail-session-sync';
  text?: string;
  error?: string;
}

function controllableSessionAdapter() {
  let nextSession = 1;
  const startPlan: Array<'ok' | 'fail-session'> = [];
  const turnPlan: TurnStep[] = [];
  const openings: { sessionId: string; opening: boolean }[] = [];
  const received: { sessionId: string; turnId: string; text: string }[] = [];
  const stoppedSessions: string[] = [];
  let active: {
    sessionId: string;
    turnId?: string;
    emit: InstanceContext['emit'];
  } | undefined;

  const plugin: Plugin = {
    name: 'session-failure-test-adapter',
    start(ctx) {
      const adapter: Adapter = {
        title: 'Session Failure Test',
        applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
        async sessions() {
          return [{ id: 'ext-ses-1', title: 'External session', cwd: '.', updatedAt: Date.now() }];
        },
        open(instanceCtx): Instance {
          let sid = '';
          return {
            async start(input: StartInput) {
              const step = startPlan.shift() ?? 'ok';
              if (step === 'fail-session') {
                throw new TurnFailureError('session', new Error('client rejected session on load'));
              }
              sid = input.sessionId ?? `ses_${nextSession++}`;
              openings.push({ sessionId: sid, opening: input.opening });
              active = { sessionId: sid, emit: instanceCtx.emit };
              return sid;
            },
            send(input: TurnInput) {
              received.push({ sessionId: sid, turnId: input.turnId, text: input.text });
              if (active?.sessionId === sid) active.turnId = input.turnId;
              const step = turnPlan.shift();
              if (!step) return; // controlled manually via emitEnd()
              if (step.mode === 'fail-session-sync') {
                instanceCtx.emit({
                  type: 'turn_end', turn: input.turnId, outcome: 'failed',
                  error: step.error ?? 'sync session unusable', failure: 'session',
                });
                return;
              }
              setImmediate(() => {
                if (step.mode === 'complete') {
                  instanceCtx.emit({ type: 'text', turn: input.turnId, delta: step.text ?? 'ok' });
                  instanceCtx.emit({ type: 'turn_end', turn: input.turnId, outcome: 'completed' });
                } else {
                  instanceCtx.emit({
                    type: 'turn_end', turn: input.turnId, outcome: 'failed',
                    error: step.error ?? 'async session unusable', failure: 'session',
                  });
                }
              });
            },
            async interrupt() {},
            answer() {},
            async stop() {
              stoppedSessions.push(sid);
              if (active?.sessionId === sid) active = undefined;
            },
          };
        },
      };
      ctx.implement('adapter', { name: 'session-failure-test', adapter });
    },
  };

  return {
    plugin,
    startPlan,
    turnPlan,
    openings,
    received,
    stoppedSessions,
    emitEnd(outcome: 'completed' | 'failed', opts?: { text?: string; error?: string; failure?: TurnFailure }) {
      assert.ok(active?.turnId, 'expected an active turn');
      const turn = active.turnId;
      if (outcome === 'completed' && opts?.text) active.emit({ type: 'text', turn, delta: opts.text });
      active.emit({ type: 'turn_end', turn, outcome, error: opts?.error, failure: opts?.failure });
    },
  };
}

test('queued message after failure: session does not reuse the dead session and opens a fresh session with handoff resume', async () => {
  const client = controllableSessionAdapter();
  const t = await testHost(undefined, [client.plugin]);
  try {
    const dev = t.members.save({ name: 'Dev', handle: 'dev', adapter: 'session-failure-test' });
    const topic = t.topics.create({ title: 'Queued message after session failure' });

    // Turn 1 establishes ses_1.
    client.turnPlan.push({ mode: 'complete', text: 'first reply' });
    t.say(topic.id, `${mention('dev')} turn 1`);
    await until(() => t.a2a.turns(topic.id)[0]?.status === 'completed', 'turn 1 completes');
    assert.equal(t.instances.session(topic.id, dev.id), 'ses_1');

    // Turn 2 starts and stays in flight while turn 3 is queued.
    t.say(topic.id, `${mention('dev')} turn 2 will blow session`);
    await until(() => client.received.length === 2, 'turn 2 dispatched');
    client.turnPlan.push({ mode: 'complete', text: 'turn 3 on fresh session' });
    t.say(topic.id, `${mention('dev')} turn 3 queued`);

    // End turn 2 with failure: 'session'.
    client.emitEnd('failed', { error: 'session limit reached', failure: 'session' });

    // Queued turn 3 must run on ses_2 with opening ④ resume referencing ses_1 (session).
    await until(() => t.a2a.turns(topic.id).length === 3 && t.a2a.turns(topic.id)[0]?.status === 'completed', 'turn 3 completes on ses_2');
    const [turn3, turn2] = t.a2a.turns(topic.id);
    assert.equal(turn2!.status, 'failed');
    assert.equal(turn2!.sessionId, 'ses_1');
    assert.equal(turn2!.failure, 'session');
    assert.equal(turn3!.sessionId, 'ses_2');
    assert.ok(client.stoppedSessions.includes('ses_1'), 'ses_1 instance must be stopped');
    assert.ok(t.instances.sessionEnds(topic.id).some((e) => e.sessionId === 'ses_1' && e.reason === 'session'));
    const turn3Input = client.received.find((r) => r.sessionId === 'ses_2')!.text;
    assert.ok(turn3Input.includes('ses_1'));
    assert.match(turn3Input, /会话不可继续，已自动封存（session）/);
  } finally {
    await t.close();
  }
});

test('first-delivery external adopted session is preserved on failure: session (sync & async), and auto-seals only after a completed turn', async () => {
  const client = controllableSessionAdapter();
  const t = await testHost(undefined, [client.plugin]);
  try {
    const dev = t.members.save({ name: 'Dev', handle: 'dev', adapter: 'session-failure-test' });
    const topic = t.topics.create({ title: 'Adopted session guard' });

    await t.instances.adopt(topic.id, dev.id, 'ext-ses-1');
    assert.equal(t.instances.topicSessions(topic.id)[0]?.adopted, true);

    // 1. Synchronous turn_end(failed, failure: 'session') on first delivery -> NOT sealed, adopted stays true.
    client.turnPlan.push({ mode: 'fail-session-sync', error: 'media limit hit' });
    t.say(topic.id, `${mention('dev')} first adopted turn`);
    await until(() => t.a2a.turns(topic.id)[0]?.status === 'failed', 'first adopted turn fails synchronously');
    const [syncFailed] = t.a2a.turns(topic.id);
    assert.equal(syncFailed!.sessionId, 'ext-ses-1');
    assert.equal(syncFailed!.failure, 'session');
    assert.match(syncFailed!.error!, /外部接管会话/);
    assert.doesNotMatch(syncFailed!.error!, /宿主已自动封存原会话/);
    assert.equal(t.instances.session(topic.id, dev.id), 'ext-ses-1');
    assert.equal(t.instances.topicSessions(topic.id)[0]?.adopted, true);
    assert.equal(t.instances.topicSessions(topic.id)[0]?.sealed, false);
    assert.equal(t.instances.sessionEnds(topic.id).length, 0);

    // 2. Async failure on retry while still uncompleted adopted session -> STILL NOT sealed.
    client.turnPlan.push({ mode: 'fail-session', error: 'still over limit' });
    t.a2a.retry(topic.id, syncFailed!.replyId, syncFailed!.id);
    await until(() => t.a2a.turns(topic.id).length === 2 && t.a2a.turns(topic.id)[0]?.status === 'failed', 'async adopted retry fails');
    const [asyncFailed] = t.a2a.turns(topic.id);
    assert.equal(asyncFailed!.sessionId, 'ext-ses-1');
    assert.match(asyncFailed!.error!, /外部接管会话/);
    assert.equal(t.instances.session(topic.id, dev.id), 'ext-ses-1');
    assert.equal(t.instances.topicSessions(topic.id)[0]?.adopted, true);
    assert.equal(t.instances.sessionEnds(topic.id).length, 0);

    // 3. Once a turn succeeds on the adopted session, adopted becomes false; a later session failure DOES auto-seal.
    client.turnPlan.push({ mode: 'complete', text: 'adopted works now' });
    t.a2a.retry(topic.id, asyncFailed!.replyId, asyncFailed!.id);
    await until(() => t.a2a.turns(topic.id).length === 3 && t.a2a.turns(topic.id)[0]?.status === 'completed', 'adopted turn completes');
    assert.equal(t.instances.topicSessions(topic.id)[0]?.adopted, false);

    client.turnPlan.push({ mode: 'fail-session', error: 'later limit hit' });
    t.say(topic.id, `${mention('dev')} later turn hits limit`);
    await until(() => t.a2a.turns(topic.id).length === 4 && t.a2a.turns(topic.id)[0]?.status === 'failed', 'later turn fails');
    const [laterFailed] = t.a2a.turns(topic.id);
    assert.equal(laterFailed!.sessionId, 'ext-ses-1');
    assert.match(laterFailed!.error!, /宿主已自动封存原会话/);
    assert.equal(t.instances.session(topic.id, dev.id), undefined);
    assert.equal(t.instances.topicSessions(topic.id)[0]?.sealed, true);
    assert.ok(t.instances.sessionEnds(topic.id).some((e) => e.sessionId === 'ext-ses-1' && e.reason === 'session'));
  } finally {
    await t.close();
  }
});

test('start-time TurnFailureError(session) seals normal sessions and preserves adopted sessions', async () => {
  const client = controllableSessionAdapter();
  const t = await testHost(undefined, [client.plugin]);
  try {
    const dev = t.members.save({ name: 'Dev', handle: 'dev', adapter: 'session-failure-test' });
    const normalTopic = t.topics.create({ title: 'Start-time session failure normal' });

    client.turnPlan.push({ mode: 'complete', text: 'seed' });
    t.say(normalTopic.id, `${mention('dev')} seed`);
    await until(() => t.a2a.turns(normalTopic.id)[0]?.status === 'completed', 'seed completes');
    const oldSessionId = t.instances.session(normalTopic.id, dev.id)!;
    await t.instances.stop({ topicId: normalTopic.id, memberId: dev.id }, { force: false });

    client.startPlan.push('fail-session');
    t.say(normalTopic.id, `${mention('dev')} load fails`);
    await until(() => t.a2a.turns(normalTopic.id).length === 2 && t.a2a.turns(normalTopic.id)[0]?.status === 'failed', 'start fails');
    const [failedStart] = t.a2a.turns(normalTopic.id);
    assert.equal(failedStart!.failure, 'session');
    assert.equal(failedStart!.dispatchedAt, null);
    assert.equal(failedStart!.sessionId, oldSessionId);
    assert.ok(t.a2a.turns(normalTopic.id, { sessionId: oldSessionId }).some((item) => item.id === failedStart!.id));
    assert.match(failedStart!.error!, /宿主已自动封存原会话/);
    assert.equal(t.instances.session(normalTopic.id, dev.id), undefined);
    assert.ok(t.instances.sessionEnds(normalTopic.id).some((e) => e.sessionId === oldSessionId && e.reason === 'session'));

    // Adopted session failing at start stays bound and preserves sessionId.
    const adoptedTopic = t.topics.create({ title: 'Start-time session failure adopted' });
    await t.instances.adopt(adoptedTopic.id, dev.id, 'ext-ses-1');
    await t.instances.stop({ topicId: adoptedTopic.id, memberId: dev.id }, { force: false });
    client.startPlan.push('fail-session');
    t.say(adoptedTopic.id, `${mention('dev')} adopted load fails`);
    await until(() => t.a2a.turns(adoptedTopic.id)[0]?.status === 'failed', 'adopted start fails');
    const [adoptedFailed] = t.a2a.turns(adoptedTopic.id);
    assert.equal(adoptedFailed!.failure, 'session');
    assert.equal(adoptedFailed!.dispatchedAt, null);
    assert.equal(adoptedFailed!.sessionId, 'ext-ses-1');
    assert.match(adoptedFailed!.error!, /外部接管会话/);
    assert.equal(t.instances.session(adoptedTopic.id, dev.id), 'ext-ses-1');
    assert.equal(t.instances.topicSessions(adoptedTopic.id)[0]?.adopted, true);
    assert.equal(t.instances.sessionEnds(adoptedTopic.id).length, 0);
  } finally {
    await t.close();
  }
});

test('manual seal during an active turn is not overwritten by a subsequent failure: session', async () => {
  const client = controllableSessionAdapter();
  const t = await testHost(undefined, [client.plugin]);
  try {
    const dev = t.members.save({ name: 'Dev', handle: 'dev', adapter: 'session-failure-test' });
    const topic = t.topics.create({ title: 'Manual seal precedence' });

    t.say(topic.id, `${mention('dev')} long turn`);
    await until(() => client.received.length === 1, 'turn dispatched');
    const sesId = t.instances.session(topic.id, dev.id)!;

    // Manually seal while turn is running.
    await t.instances.seal(topic.id, dev.id, 'sealed');
    assert.ok(t.instances.sessionEnds(topic.id).some((e) => e.sessionId === sesId && e.reason === 'sealed'));

    // Now the in-flight turn ends with failure: 'session'.
    client.emitEnd('failed', { error: 'late session failure', failure: 'session' });
    await until(() => t.a2a.turns(topic.id)[0]?.status === 'failed', 'turn fails');

    const end = t.instances.sessionEnds(topic.id).find((e) => e.sessionId === sesId);
    assert.equal(end?.reason, 'sealed', 'manual sealed reason must not be overwritten');
    assert.doesNotMatch(t.a2a.turns(topic.id)[0]!.error!, /宿主已自动封存原会话/);
  } finally {
    await t.close();
  }
});

test('manual seal during first adopted turn does not report kept-binding hint on late failure: session', async () => {
  const client = controllableSessionAdapter();
  const t = await testHost(undefined, [client.plugin]);
  try {
    const dev = t.members.save({ name: 'Dev', handle: 'dev', adapter: 'session-failure-test' });
    const topic = t.topics.create({ title: 'Manual seal during first adopted turn' });

    await t.instances.adopt(topic.id, dev.id, 'ext-ses-1');
    t.say(topic.id, `${mention('dev')} first adopted turn`);
    await until(() => client.received.length === 1, 'first adopted turn dispatched');

    // Manually seal while the first adopted turn is in flight.
    await t.instances.seal(topic.id, dev.id, 'sealed');
    client.emitEnd('failed', { error: 'late adopted failure', failure: 'session' });
    await until(() => t.a2a.turns(topic.id)[0]?.status === 'failed', 'late failure settles');

    const [turn] = t.a2a.turns(topic.id);
    assert.equal(t.instances.session(topic.id, dev.id), undefined);
    assert.deepEqual(t.instances.sessionEnds(topic.id).map((e) => e.reason), ['sealed']);
    assert.doesNotMatch(turn!.error!, /保留绑定|请手动封存/);
    const notices = await (await fetch(`${t.host.url}/api/notices`)).json() as { key?: string; text?: string }[];
    const notice = notices.find((n) => n.key === `member-health:${turn!.replyId}`)?.text ?? '';
    assert.doesNotMatch(notice, /保留绑定|请手动封存/);
  } finally {
    await t.close();
  }
});

test('console session labels treat reason=session as sealed with zh/en reason strings', () => {
  const theme = JSON.parse(readFileSync(fileURLToPath(new URL('../console/theme/theme.json', import.meta.url)), 'utf8')) as {
    i18n: { zh: { hl: { run: Record<string, string> } }; en: { hl: { run: Record<string, string> } } };
  };
  assert.ok(theme.i18n.zh.hl.run.sessReasonSession);
  assert.ok(theme.i18n.en.hl.run.sessReasonSession);

  const pagesDir = new URL('../console/app/pages/', import.meta.url);
  const pagesJs = readdirSync(pagesDir).filter((f) => f.endsWith('.js')).map((f) => readFileSync(new URL(f, pagesDir), 'utf8')).join('\n');
  const start = pagesJs.indexOf('const HL_RUN_SESSION_LABEL_KEYS');
  const end = pagesJs.indexOf('function hlRunTurnsMessage', start);
  assert.ok(start > 0 && end > start, 'expected session title helpers in console/app/pages/');
  const snippet = pagesJs.slice(start, end);

  const dict = theme.i18n.zh.hl.run;
  const tc = (key: string, ...args: unknown[]) => {
    const shortKey = key.replace(/^hl\.run\./, '');
    let text = dict[shortKey] ?? key;
    args.forEach((arg, idx) => { text = text.replace(`{${idx}}`, String(arg)); });
    return text;
  };
  const sandbox = { tc, result: {} as Record<string, unknown> };
  vm.runInNewContext(`${snippet}\nresult.key = HL_RUN_SESSION_REASON_KEYS.session; result.unnumbered = hlSessionTitle({ kind: 'previous', reason: 'session' }); result.numbered = hlSessionTitle({ kind: 'previous', reason: 'session' }, 2);`, sandbox);
  assert.equal(sandbox.result.key, 'hl.run.sessReasonSession');
  assert.equal(sandbox.result.unnumbered, dict.sessSealed);
  assert.equal(sandbox.result.numbered, `第 2 段会话 · ${dict.sessSealedShort}`);
});
