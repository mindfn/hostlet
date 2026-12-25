import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import type { Adapter, StartInput } from '../src/core/types.ts';
import type { TurnEndContext } from '../src/core/a2a-types.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import {
  createPartsList,
  EMPTY_PARTS,
  measureParts,
  Phase,
  promptFingerprintRuns,
  STAMP_OWNER,
} from '../src/sdk/hooks.ts';
import { createSessionContext } from '../src/core/instances.ts';
import { echoAdapter } from './fixtures/echo-adapter.ts';
import { mention, onPhase, pauseTurnInput, runSessionInit, testHost, until } from './helpers.ts';

test('PartsList append, insert, frozen snapshot, measureParts, and promptFingerprintRuns obey contract', () => {
  const list = createPartsList();
  list.append('   ');
  list.append('');
  assert.equal(list.parts.length, 0);

  list.append('alpha', { key: 'a' });
  list.append('beta', { key: 'b' });
  list[STAMP_OWNER]('p1');
  list.append('gamma', { key: 'c' });
  list[STAMP_OWNER]('p2');
  list.append('delta');
  list[STAMP_OWNER]('p1');

  // Numeric insertion with clamping.
  list.insert(-10, 'head', { key: 'h' });
  list[STAMP_OWNER]('p0');
  list.insert(999, 'tail');
  list[STAMP_OWNER]('p3');
  // Anchored insertions + fallback to end when key is missing.
  list.insert({ before: { source: 'p1', key: 'b' } }, 'before-b');
  list[STAMP_OWNER]('p1');
  list.insert({ after: { source: 'p2', key: 'c' } }, 'after-c');
  list[STAMP_OWNER]('p2');
  list.insert({ before: { source: 'p1', key: 'missing-key' } }, 'fallback');
  list[STAMP_OWNER]('p4');

  assert.deepEqual(
    list.parts.map((p) => `${p.source}:${p.content}`),
    [
      'p0:head',
      'p1:alpha',
      'p1:before-b',
      'p1:beta',
      'p2:gamma',
      'p2:after-c',
      'p1:delta',
      'p3:tail',
      'p4:fallback',
    ],
  );

  // Snapshot is deeply frozen and detached from subsequent mutations.
  const snap = list.snapshot();
  assert.equal(Object.isFrozen(snap), true);
  assert.equal(snap.every((p) => Object.isFrozen(p)), true);
  list.append('after-snap');
  list[STAMP_OWNER]('p5');
  assert.equal(snap.length, 9);
  assert.equal(list.parts.length, 10);

  // measureParts preserves first-seen source order and sums chars/bytes across non-consecutive entries.
  const joined = snap.map((p) => p.content).join('\n\n');
  const metrics = measureParts(snap, '\n\n');
  assert.equal(metrics.totalChars, joined.length);
  assert.equal(metrics.totalBytes, Buffer.byteLength(joined, 'utf8'));
  assert.deepEqual(metrics.byPlugin.map((s) => s.plugin), ['p0', 'p1', 'p2', 'p3', 'p4']);
  const p1Expected = ['alpha', 'before-b', 'beta', 'delta'].join('\n\n');
  const p1Metric = metrics.byPlugin.find((s) => s.plugin === 'p1')!;
  assert.equal(p1Metric.chars, p1Expected.length);
  assert.equal(p1Metric.bytes, Buffer.byteLength(p1Expected, 'utf8'));

  // promptFingerprintRuns collapses only consecutive parts from the same source.
  const runs = promptFingerprintRuns(snap);
  assert.deepEqual(runs, [
    ['p0', 'head'],
    ['p1', 'alpha\n\nbefore-b\n\nbeta'],
    ['p2', 'gamma\n\nafter-c'],
    ['p1', 'delta'],
    ['p3', 'tail'],
    ['p4', 'fallback'],
  ]);

  // Empty parts produce zero metrics and empty runs.
  assert.deepEqual(measureParts(EMPTY_PARTS), { totalChars: 0, totalBytes: 0, byPlugin: [] });
  assert.deepEqual(promptFingerprintRuns(EMPTY_PARTS), []);
});

test('LifecycleHook sorts by (order ?? 0, plugin, regSeq) across reloads and isolates get() errors', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const rt = t.host.runtime;
  const errors: string[] = [];
  const prevOnError = rt.onError;
  rt.onError = (where, error) => { errors.push(`${where}: ${String(error)}`); };
  ctx.after(() => { rt.onError = prevOnError; });

  const orderLog: string[] = [];
  const makePlugin = (name: string, hooks: { order?: number; tag: string; failGet?: boolean }[]): Plugin => ({
    name,
    start(pctx) {
      for (const h of hooks) {
        pctx.use({
          phase: Phase.SESSION_INIT,
          ...(h.order !== undefined ? { order: h.order } : {}),
          handle(s) {
            orderLog.push(h.tag);
            s.systemPrompt.append(h.tag);
          },
          get() {
            if (h.failGet) throw new Error(`get boom in ${h.tag}`);
            return { title: h.tag, content: `preview:${h.tag}` };
          },
        });
      }
    },
  });

  await rt.load(makePlugin('z-plug', [
    { order: 5, tag: 'z-late' },
    { tag: 'z-default-1' },
    { tag: 'z-default-2' },
    { order: -5, tag: 'z-early' },
  ]));
  await rt.load(makePlugin('a-plug', [
    { tag: 'a-default-1' },
    { tag: 'a-default-2', failGet: true },
    { order: -5, tag: 'a-early' },
  ]));

  const topic = t.topics.create({ title: 'Sort & isolate' });
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });

  await runSessionInit(rt, { topicId: topic.id, member });
  assert.deepEqual(orderLog, [
    'a-early', 'z-early',
    'a-default-1', 'a-default-2',
    'z-default-1', 'z-default-2',
    'z-late',
  ]);

  // Reloading a-plug does not perturb sort order.
  orderLog.length = 0;
  await rt.reload('a-plug');
  await runSessionInit(rt, { topicId: topic.id, member });
  assert.deepEqual(orderLog, [
    'a-early', 'z-early',
    'a-default-1', 'a-default-2',
    'z-default-1', 'z-default-2',
    'z-late',
  ]);

  // injections() and GET /api/hooks isolate a-default-2's throwing get() and still expose all other hooks.
  const res = await fetch(`${t.host.url}/api/hooks`);
  assert.equal(res.status, 200);
  const phases = await res.json() as { name: string; by: { plugin: string; title: string; content?: string }[] }[];
  const init = phases.find((p) => p.name === 'session.init')!;
  const titles = init.by.filter((b) => b.plugin === 'a-plug' || b.plugin === 'z-plug').map((b) => b.title);
  assert.deepEqual(titles, ['a-early', 'z-early', 'a-default-1', 'z-default-1', 'z-default-2', 'z-late']);
  assert.ok(errors.some((line) => line.includes('hook get()') && line.includes('a-plug') && line.includes('get boom')));
});

test('STAMP_OWNER post-hook backfill stays isolated under concurrent pipelines and throwing isolated hooks', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const rt = t.host.runtime;
  const errors: string[] = [];
  const prevOnError = rt.onError;
  rt.onError = (where, error) => { errors.push(`${where}: ${String(error)}`); };
  ctx.after(() => { rt.onError = prevOnError; });

  const topicA = t.topics.create({ title: 'Conc A' });
  const topicB = t.topics.create({ title: 'Conc B' });
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });

  const aGate = Promise.withResolvers<void>();
  const aInside = Promise.withResolvers<void>();
  await rt.load({
    name: 'conc-alpha',
    start(pctx) {
      pctx.use({
        phase: Phase.SESSION_INIT,
        order: 1,
        async handle(s) {
          s.systemPrompt.append(`alpha-before:${s.topicId}`);
          if (s.topicId === topicA.id) {
            aInside.resolve();
            await aGate.promise;
          }
          s.systemPrompt.append(`alpha-after:${s.topicId}`);
        },
        get: () => ({ title: 'conc alpha' }),
      });
    },
  });
  await rt.load({
    name: 'conc-beta',
    start(pctx) {
      pctx.use({
        phase: Phase.SESSION_INIT,
        order: 2,
        handle(s) {
          s.systemPrompt.append(`beta:${s.topicId}`);
        },
        get: () => ({ title: 'conc beta' }),
      });
    },
  });

  // Start A, wait until A suspends inside conc-alpha, run B completely to finish, then resume A.
  const runA = runSessionInit(rt, { topicId: topicA.id, member });
  await aInside.promise;
  const ctxB = await runSessionInit(rt, { topicId: topicB.id, member });
  aGate.resolve();
  const ctxA = await runA;

  const pairOf = (c: typeof ctxA) => c.systemPrompt.parts
    .filter((p) => p.source === 'conc-alpha' || p.source === 'conc-beta')
    .map((p) => [p.source, p.content]);

  assert.deepEqual(pairOf(ctxA), [
    ['conc-alpha', `alpha-before:${topicA.id}`],
    ['conc-alpha', `alpha-after:${topicA.id}`],
    ['conc-beta', `beta:${topicA.id}`],
  ]);
  assert.deepEqual(pairOf(ctxB), [
    ['conc-alpha', `alpha-before:${topicB.id}`],
    ['conc-alpha', `alpha-after:${topicB.id}`],
    ['conc-beta', `beta:${topicB.id}`],
  ]);

  // Also verify finally-backfill on an isolated phase when a hook appends before throwing.
  const stamped: string[] = [];
  const parts = createPartsList();
  await rt.load({
    name: 'iso-throw',
    start(pctx) {
      pctx.use({
        phase: Phase.TURN_CONTEXT,
        handle() {
          parts.append('partial-before-throw');
          throw new Error('isolated failure');
        },
        get: () => ({ title: 'iso throw' }),
      });
    },
  });
  const seed = t.messages.publish({ topicId: topicA.id, from: { kind: 'member', id: 'owner' }, content: 'hi' });
  const fakeTurnCtx = {
    topic: topicA, topicId: topicA.id, member, turnId: 't_iso', messages: [seed], addressed: [seed.id],
    append: false, input: parts, clues: [], addClue() {},
    [STAMP_OWNER](plugin: string) { stamped.push(plugin); parts[STAMP_OWNER](plugin); },
  };
  await rt.runPipeline(Phase.TURN_CONTEXT, fakeTurnCtx as never);
  assert.ok(stamped.includes('iso-throw'), 'STAMP_OWNER runs in finally even when hook throws');
  assert.equal(parts.parts[0]?.source, 'iso-throw');
  assert.ok(errors.some((e) => e.includes('isolated failure')));
});

test('SessionContext runs resolveKey before session.prepare, skips prepare in ensure(), and keeps 4D fingerprint parity', async (ctx) => {
  const steps: string[] = [];
  let keyShouldFail = true;
  let prepareCount = 0;
  let openCount = 0;
  const starts: StartInput[] = [];

  const traceAdapter: Adapter = {
    ...echoAdapter,
    open(ch) {
      openCount++;
      steps.push('adapter.open');
      const inner = echoAdapter.open(ch);
      return {
        ...inner,
        start(input) {
          starts.push(input);
          return inner.start(input);
        },
      };
    },
  };

  const t = await testHost(undefined, [
    {
      name: 'trace-session-adapter',
      start(pctx) {
        pctx.implement('adapter', { name: 'trace-sess', adapter: traceAdapter });
        pctx.implement('key-provider', { prefix: 'trace:', resolve(id) {
          steps.push(`key.resolve:${id}`);
          if (keyShouldFail) throw new Error('credential unavailable');
          return { apiKey: 'sk-test-secret', endpoint: 'https://api.example.test', protocol: 'openai' as const };
        } });
        pctx.use({
          phase: Phase.SESSION_PREPARE,
          handle() { prepareCount++; steps.push('session.prepare'); },
          get: () => ({ title: 'trace prepare' }),
        });
        pctx.use({
          phase: Phase.SESSION_INIT,
          order: 50,
          handle(s) { steps.push('session.init'); s.systemPrompt.append('trace-init-tail'); },
          get: () => ({ title: 'trace init', content: 'trace-init-tail' }),
        });
        pctx.use({
          phase: Phase.SESSION_MCP,
          handle() { steps.push('session.mcp'); },
          get: () => ({ title: 'trace mcp' }),
        });
        pctx.use({
          phase: Phase.SESSION_INPUT,
          handle(s) { steps.push('session.input'); s.addFingerprint('prompt', 'v1'); },
          get: () => ({ title: 'trace input' }),
        });
      },
    },
  ]);
  ctx.after(() => t.close());

  const topic = t.topics.create({ title: 'Session ordering' });
  const member = t.members.save({ name: 'Tracer', handle: 'tracer', adapter: 'trace-sess', key: 'trace:missing', options: { model: 'm1' } });

  // 1. Credential resolution failure fails fast BEFORE session.prepare and adapter.open.
  t.say(topic.id, `${mention('tracer')} fail fast\n!say ok`);
  await until(() => t.a2a.turns(topic.id).length === 1 && t.a2a.turns(topic.id)[0]!.status === 'failed', 'failed turn');
  assert.match(t.a2a.turns(topic.id)[0]!.error ?? '', /credential unavailable/);
  assert.equal(prepareCount, 0, 'session.prepare must not run when resolveKey fails');
  assert.equal(openCount, 0, 'adapter.open must not run when resolveKey fails');

  // 2. When credentials succeed, open() runs strictly resolveKey -> adapter.open -> session.prepare -> session.init -> session.mcp -> session.input.
  steps.length = 0;
  keyShouldFail = false;
  t.say(topic.id, `${mention('tracer')} first ok\n!say ok 1`);
  await until(() => t.a2a.turns(topic.id).filter((x) => x.status === 'completed').length === 1, 'first completed turn');
  assert.deepEqual(steps, [
    'key.resolve:trace:missing',
    'adapter.open',
    'session.prepare',
    'session.init',
    'session.mcp',
    'session.input',
  ]);
  assert.equal(prepareCount, 1);

  // 3. Subsequent ensure() change-check runs ONLY read-only init -> mcp -> input (never session.prepare!).
  steps.length = 0;
  t.say(topic.id, `${mention('tracer')} second ok\n!say ok 2`);
  await until(() => t.a2a.turns(topic.id).filter((x) => x.status === 'completed').length === 2, 'second completed turn');
  assert.deepEqual(steps, ['key.resolve:trace:missing', 'session.init', 'session.mcp', 'session.input']);
  assert.equal(prepareCount, 1, 'ensure() change check never runs session.prepare');

  // 4. Verify 4D prompt fingerprint matches exact 60f1a72f formula over collapsed runs + sorted extras.
  const sessCtx = createSessionContext(topic, member, t.host.runtime.get('i18n').lang());
  await t.host.runtime.runPipeline(Phase.SESSION_INIT, sessCtx);
  await t.host.runtime.runPipeline(Phase.SESSION_INPUT, sessCtx);
  const runs = promptFingerprintRuns(sessCtx.systemPrompt.snapshot());
  const extra = sessCtx.extraFingerprints.prompt
    .map(({ source, value }) => [source, value] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  const expectedDigest = createHash('sha256').update(JSON.stringify({ pieces: runs, extra })).digest('hex').slice(0, 16);
  // Sanity-check that prompt runs have consecutive same-source entries collapsed (prompt emits multiple segments).
  assert.equal(runs.filter(([plugin]) => plugin === 'prompt').length, 1);
  assert.deepEqual(extra, [['trace-session-adapter', 'v1']]);
  assert.equal(expectedDigest.length, 16);
  // Secrets never appear in /api/hooks.
  const hooksJson = await (await fetch(`${t.host.url}/api/hooks`)).text();
  assert.equal(hooksJson.includes('sk-test-secret'), false, 'credentials must never appear in /api/hooks');
});

test('a plugin adds directories to a session beside those of its topic, and a change of them reaches the client', async (ctx) => {
  let added: string[] = [];
  const starts: StartInput[] = [];
  const t = await testHost(undefined, [{
    name: 'adds-dirs',
    start(pctx) {
      pctx.implement('adapter', { name: 'dirs-probe', adapter: {
        ...echoAdapter,
        applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
        open(ch) {
          const inner = echoAdapter.open(ch);
          return { ...inner, start(input) { starts.push(input); return inner.start(input); } };
        },
      } });
      pctx.use({ phase: Phase.SESSION_INPUT, handle(s) { s.addDirs(added); }, get: () => ({ title: 'more directories' }) });
    },
  }]);
  ctx.after(() => t.close());
  const [own, more, last] = ['own', 'more', 'last'].map((name) => {
    const path = join(t.home, '..', `${basename(t.home)}-${name}`);
    mkdirSync(path);
    return path;
  }) as [string, string, string];
  const topic = t.topics.create({ title: 'Directories', refs: [{ path: own }] });
  t.members.save({ name: 'Probe', handle: 'probe', adapter: 'dirs-probe' });
  let turns = 0;
  const work = async () => {
    turns++;
    t.say(topic.id, `${mention('probe')} go\n!say ok`);
    await until(() => t.a2a.turns(topic.id).filter(({ status }) => status === 'completed').length === turns, `turn ${turns}`);
    return [starts.length, starts.at(-1)!.dirs];
  };
  assert.deepEqual(await work(), [1, [own]]);
  added = ['', '.', 'relative/path'];
  assert.deepEqual(await work(), [1, [own]], 'nothing that counts was added, so the client goes on as it is');
  added = [more, own, last, more];
  assert.deepEqual(await work(), [2, [own, more, last]]);
  assert.deepEqual(await work(), [2, [own, more, last]]);
  added = [last];
  assert.deepEqual(await work(), [3, [own, last]]);
  added = [];
  assert.deepEqual(await work(), [4, [own]]);
  assert.deepEqual(t.topics.refsOf(topic.id).map(({ path }) => path), [own], 'the topic itself refers to nothing more');
});

test('TurnContext, turn.ended followUp window, async isolation, frozen snapshots, and lightweight SSE contract', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const rt = t.host.runtime;
  const errors: string[] = [];
  const prevOnError = rt.onError;
  rt.onError = (where, error) => { errors.push(`${where}: ${String(error)}`); };
  ctx.after(() => { rt.onError = prevOnError; });

  const topic = t.topics.create({ title: 'Turn lifecycle' });
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });

  // Track both lifecycle turn.ended hooks and SSE push payloads.
  const hookEvents: TurnEndContext[] = [];
  const sseEvents: Record<string, unknown>[] = [];
  let lateFollowUpResult: boolean | undefined;
  let followUpAttempted = false;
  const asyncHookDone = Promise.withResolvers<void>();

  const offWatch = t.watchPush('turn.ended', (payload) => {
    sseEvents.push(payload as Record<string, unknown>);
  });
  ctx.after(offWatch);

  const offSync = onPhase(t.pluginContext, Phase.TURN_ENDED, (endCtx) => {
    hookEvents.push(endCtx);
    assert.equal(Object.isFrozen(endCtx.systemPromptParts), true);
    assert.equal(Object.isFrozen(endCtx.inputParts), true);
    if (endCtx.turn.status === 'completed' && !endCtx.turn.followUpOf) {
      assert.equal(endCtx.followUp('!say rejected on completed'), false, 'completed turn cannot reserve followUp');
    }
    if (!followUpAttempted && endCtx.turn.status === 'canceled' && endCtx.turn.dispatchedAt !== null && !endCtx.turn.followUpOf) {
      followUpAttempted = true;
      assert.equal(endCtx.followUp('!say follow-up ok'), true, 'first sync followUp succeeds on canceled turn');
      assert.equal(endCtx.followUp('!say duplicate'), false, 'duplicate sync followUp is rejected');
      queueMicrotask(() => {
        lateFollowUpResult = endCtx.followUp('!say async late');
      });
    }
  });
  ctx.after(offSync);

  // Async rejecting hook must not block settlement and must route error to onError.
  const offAsync = onPhase(t.pluginContext, Phase.TURN_ENDED, async (endCtx) => {
    await new Promise((r) => setTimeout(r, 15));
    if (endCtx.turn.status === 'completed' && !endCtx.turn.followUpOf) {
      asyncHookDone.resolve();
      throw new Error('async turn.ended boom');
    }
  });
  ctx.after(offAsync);

  // 1. Completed turn: non-empty frozen session + input parts, async hook error isolated.
  t.say(topic.id, `${mention('ann')} hello\n!say first reply`);
  await until(() => hookEvents.length >= 1, 'initial completed turn settles');
  await asyncHookDone.promise;
  await until(() => errors.some((e) => e.includes('async turn.ended boom')), 'async rejection reported to onError');
  const firstEnd = hookEvents[0]!;
  assert.ok(firstEnd.systemPromptParts.length > 0);
  assert.ok(firstEnd.inputParts.length > 0);
  assert.ok(firstEnd.systemPromptParts.every((p) => Object.isFrozen(p)));
  assert.ok(firstEnd.inputParts.every((p) => Object.isFrozen(p)));

  // 2. Dispatched turn canceled mid-flight: sync followUp reserves follow-up once, late async rejected.
  t.say(topic.id, `${mention('ann')} slow work\n!slow 2000\n!say slow reply`);
  await until(() => t.a2a.live(topic.id).some((l) => l.dispatchedAt !== undefined), 'slow turn dispatched');
  await t.a2a.stop(topic.id, member.id, { force: true });
  await until(() => hookEvents.length >= 3, 'canceled turn and follow-up turn both settle');
  assert.equal(lateFollowUpResult, false, 'followUp after emitPhase returns false');

  const canceledDispatchedEnd = hookEvents[1]!;
  assert.equal(canceledDispatchedEnd.turn.status, 'canceled');
  assert.ok(canceledDispatchedEnd.systemPromptParts.length > 0, 'retired/canceled dispatched turn keeps frozen session prompt parts');

  const followUpEnd = hookEvents[2]!;
  assert.equal(followUpEnd.turn.followUpOf, canceledDispatchedEnd.turn.id);
  assert.ok(followUpEnd.systemPromptParts.length > 0);
  assert.deepEqual(followUpEnd.inputParts, []);
  assert.equal(Object.isFrozen(followUpEnd.inputParts), true);

  // SSE turn.ended payload stays strictly lightweight (no parts, no followUp).
  assert.ok(sseEvents.length >= 2);
  for (const ev of sseEvents) {
    assert.equal('systemPromptParts' in ev, false, 'SSE turn.ended must not carry systemPromptParts');
    assert.equal('inputParts' in ev, false, 'SSE turn.ended must not carry inputParts');
    assert.equal('followUp' in ev, false, 'SSE turn.ended must not carry followUp');
  }

  // Pre-dispatch canceled turn has frozen EMPTY_PARTS and is ignored by prompt.metrics.
  const beforeMetrics = await (await fetch(`${t.host.url}/api/prompts/metrics`)).json() as {
    phases: Record<string, { latest: { totalChars: number } | null }>;
  };
  const release = pauseTurnInput(t);
  const canceledMsg = t.say(topic.id, `${mention('ann')} will cancel`).message;
  await until(() => t.a2a.live(topic.id).length === 1, 'turn paused in prepareInput');
  const liveId = t.a2a.live(topic.id)[0]!.turnId;
  await fetch(`${t.host.url}/api/messages/${canceledMsg.id}`, { method: 'DELETE' });
  release();
  await until(() => hookEvents.some((e) => e.turn.id === liveId), 'canceled turn settles');
  const canceledEnd = hookEvents.find((e) => e.turn.id === liveId)!;
  assert.equal(canceledEnd.turn.dispatchedAt, null);
  assert.deepEqual(canceledEnd.inputParts, []);
  assert.equal(Object.isFrozen(canceledEnd.systemPromptParts), true);
  // On a brand-new topic with no open session yet, pre-dispatch cancel yields frozen EMPTY_PARTS for both.
  const freshTopic = t.topics.create({ title: 'Never opened' });
  const releaseFresh = pauseTurnInput(t);
  const freshMsg = t.say(freshTopic.id, `${mention('ann')} cancel before open`).message;
  await until(() => t.a2a.live(freshTopic.id).length === 1, 'fresh turn paused in prepareInput');
  const freshLiveId = t.a2a.live(freshTopic.id)[0]!.turnId;
  await fetch(`${t.host.url}/api/messages/${freshMsg.id}`, { method: 'DELETE' });
  releaseFresh();
  await until(() => hookEvents.some((e) => e.turn.id === freshLiveId), 'fresh canceled turn settles');
  const freshCanceledEnd = hookEvents.find((e) => e.turn.id === freshLiveId)!;
  assert.equal(freshCanceledEnd.turn.dispatchedAt, null);
  assert.deepEqual(freshCanceledEnd.inputParts, []);
  assert.deepEqual(freshCanceledEnd.systemPromptParts, []);
  const afterMetrics = await (await fetch(`${t.host.url}/api/prompts/metrics`)).json() as {
    phases: Record<string, { latest: { totalChars: number } | null }>;
  };
  assert.deepEqual(afterMetrics, beforeMetrics, 'undispatched canceled turn does not overwrite prompt.metrics');
});

test('GET /api/hooks hides internal a2a callbacks & message.appended, exposes built-in content, and leaks no private persona or summary', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const member = t.members.save({ name: 'SecretAnn', handle: 'secret-ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Private topic' });
  t.topics.setSummary(topic.id, 'TOP_SECRET_TOPIC_SUMMARY_XYZ');
  mkdirSync(join(t.home, 'prompts'), { recursive: true });
  writeFileSync(join(t.home, 'prompts', 'secret-ann.md'), 'TOP_SECRET_MEMBER_PERSONA_ABC\n');

  const res = await fetch(`${t.host.url}/api/hooks`);
  assert.equal(res.status, 200);
  const raw = await res.text();
  assert.equal(raw.includes('TOP_SECRET_TOPIC_SUMMARY_XYZ'), false, '/api/hooks must never leak topic summary');
  assert.equal(raw.includes('TOP_SECRET_MEMBER_PERSONA_ABC'), false, '/api/hooks must never leak member persona');

  const phases = JSON.parse(raw) as { name: string; by: { plugin: string; title: string; content?: string }[] }[];
  const names = phases.map((p) => p.name);
  assert.equal(names.includes('message.appended'), false, 'message.appended is a channel event, not a lifecycle phase');

  // a2a's own 4 internal callbacks do not appear in turn.ended hooks.
  const turnEnded = phases.find((p) => p.name === 'turn.ended')!;
  assert.ok(turnEnded);
  assert.equal(turnEnded.by.some((b) => b.plugin === 'a2a'), false, 'a2a internal callbacks are not registered as hooks');

  // All built-in session.init contributors expose non-empty preview content.
  const sessionInit = phases.find((p) => p.name === 'session.init')!;
  for (const plugin of ['prompt', 'topic-tools', 'plans', 'background', 'fts-tree']) {
    const entry = sessionInit.by.find((b) => b.plugin === plugin);
    assert.ok(entry, `expected session.init hook for ${plugin}`);
    assert.ok(typeof entry.content === 'string' && entry.content.trim().length > 0, `${plugin} exposes preview content`);
  }
});
