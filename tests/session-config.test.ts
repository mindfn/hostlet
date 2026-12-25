import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Plugin } from '../src/runtime/runtime.ts';
import type { Adapter, ApplyMode, StartInput } from '../src/core/types.ts';
import { SessionGoneError } from '../src/core/types.ts';
import { Phase } from '../src/sdk/hooks.ts';
import { echoAdapter } from './fixtures/echo-adapter.ts';
import { captureRegistrations, mention, runSessionInit, runSessionMcp, testDirectory, testHost, until, topicContext } from './helpers.ts';
import type { MemorySource } from '../src/sdk/contracts.ts';

async function fixture(skillsDir?: string) {
  const starts: StartInput[] = [];
  const recording: Adapter = {
    ...echoAdapter,
    skillsDir,
    open(ctx) {
      const instance = echoAdapter.open(ctx);
      return {
        ...instance,
        start(input) {
          starts.push(input);
          return instance.start(input);
        },
      };
    },
  };
  const t = await testHost(undefined, [{
    name: 'adapter-recording',
    start(ctx) { ctx.implement('adapter', { name: 'recording', adapter: recording }); },
  }]);
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recording' });
  const parent = t.topics.create({ title: 'project' });
  const other = t.topics.create({ title: 'other project' });
  const child = t.topics.create({ title: 'feature', parentId: parent.id });
  const instance = () => t.instances.list().find((i) => i.topicId === child.id && i.memberId === member.id);
  const turns = () => t.a2a.turns(child.id, { memberId: member.id });
  const turn = async (startExpected: boolean) => {
    const before = instance();
    const count = starts.length;
    const previousTurn = turns()[0]?.id;
    t.say(child.id, `${mention('ann')} continue\n!say done`);
    await until(() => turns()[0]?.id !== previousTurn && turns()[0]?.status !== 'running', 'the next reply to finish');
    assert.equal(turns()[0]?.status, 'completed', turns()[0]?.error ?? undefined);
    assert.equal(starts.length, count + Number(startExpected), 'how many instances started');
    const now = instance();
    assert.ok(now?.sessionId);
    const input = starts.at(-1)!;
    if (before) {
      assert.equal(now.sessionId, before.sessionId, 'the same client session goes on');
      if (startExpected) {
        assert.equal(input.sessionId, before.sessionId, 'the adapter was asked to continue it');
        assert.equal(input.opening, false);
      } else {
        assert.equal(now.startedAt, before.startedAt, 'the same idle instance took the turn');
      }
    }
    return input;
  };
  const post = async (path: string, body?: object) => {
    const res = await fetch(t.host.url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    assert.equal(res.status, 200, await res.text());
  };
  const cards = t.host.runtime.get('cards');
  const waitForPermission = async () => {
    t.config.set('settings', 'a2a.autoAllow', false);
    t.say(child.id, `${mention('ann')} wait here\n!ask\n!say done`);
    await until(() => cards.pending({ topicId: child.id }).length === 1, 'the running turn to wait for permission');
    const pending = cards.pending({ topicId: child.id })[0]!;
    const card = pending.parts[0];
    assert.ok(card?.type === 'card');
    return { ...pending, card };
  };
  return { ...t, member, parent, other, child, instance, turns, turn, post, cards, waitForPermission };
}

test('external MCP follows local and inherited switches, moving the topic, and default changes during a turn', async () => {
  const t = await fixture();
  const { child, parent, other } = t;
  const docs = (input: StartInput) => input.mcpServers.find((server) => server.name === 'docs');
  const url = 'https://example.test/mcp';
  await t.post('/api/mcp', { name: 'docs', target: url });
  assert.equal(docs(await t.turn(true))?.url, url);

  const first = t.instance();
  t.topics.update(child.id, { caps: { 'mcp:docs': false } });
  assert.deepEqual(t.instance(), first, 'editing the topic leaves the idle instance until its next turn');
  assert.equal(docs(await t.turn(true)), undefined);

  t.topics.update(parent.id, { caps: { 'mcp:docs': true } });
  assert.equal(docs(await t.turn(false)), undefined, 'the local switch still wins');
  t.topics.update(child.id, { caps: {} });
  assert.equal(docs(await t.turn(true))?.url, url);

  t.topics.update(parent.id, { caps: { 'mcp:docs': false } });
  assert.equal(docs(await t.turn(true)), undefined, 'the parent change reaches the child');
  t.topics.update(child.id, { parentId: other.id });
  assert.equal(docs(await t.turn(true))?.url, url, 'the child now follows its new ancestry');
  assert.match(t.turnInput(t.turns()[0]), /外部 MCP 配置已变化（docs）/);
  assert.match(t.turnInput(t.turns()[0]), /保留原会话续接/);

  const pending = await t.waitForPermission();
  const busy = t.instance();
  await t.post('/api/mcp', { name: 'docs', toggle: false });
  assert.deepEqual(t.instance(), busy, 'the edit leaves the running instance alone');
  t.cards.answer(pending.id, 'owner', { ask: pending.card.ask, rev: pending.card.rev, picked: ['yes'] });
  await until(() => t.turns()[0]?.status === 'completed', 'the original turn to complete');
  assert.equal(t.instance()?.startedAt, busy?.startedAt, 'it stays idle after the turn ends');
  assert.equal(docs(await t.turn(true)), undefined, 'the new default is applied just before the next turn');
  await t.close();
});

test('only effective external MCP connection changes restart an instance', async () => {
  const t = await fixture();
  const http = { name: 'docs', target: 'https://example.test/mcp', env: 'X=one\nY=two' };
  const stdio = { name: 'local', target: 'sample-mcp --mode read', env: 'A=one\nB=two' };
  const handed = (input: StartInput, name: string) => input.mcpServers.find((server) => server.name === name);
  await t.post('/api/mcp', http);
  await t.post('/api/mcp', stdio);
  const first = await t.turn(true);
  assert.deepEqual(handed(first, 'docs')?.headers, { X: 'one', Y: 'two' });
  assert.deepEqual(handed(first, 'local'), { name: 'local', external: true, command: 'sample-mcp', args: ['--mode', 'read'], env: { A: 'one', B: 'two' } });

  await t.post('/api/mcp', { ...http, description: 'updated description', env: 'Y=two\nX=one' });
  await t.post('/api/mcp', { ...stdio, env: 'B=two\nA=one' });
  await t.turn(false);
  assert.doesNotMatch(t.turnInput(t.turns()[0]), /外部 MCP 配置已变化/);

  await t.post('/api/mcp', { ...http, env: 'X=changed\nY=two' });
  assert.deepEqual(handed(await t.turn(true), 'docs')?.headers, { X: 'changed', Y: 'two' });
  assert.match(t.turnInput(t.turns()[0]), /外部 MCP 配置已变化（docs）/);
  assert.match(t.turnInput(t.turns()[0]), /保留原会话续接/);
  assert.equal(t.turnInput(t.turns()[0]).match(/外部 MCP 配置已变化/g)?.length, 1);
  await t.post('/api/mcp', { ...stdio, env: 'A=changed\nB=two' });
  assert.deepEqual(handed(await t.turn(true), 'local')?.env, { A: 'changed', B: 'two' });
  assert.match(t.turnInput(t.turns()[0]), /外部 MCP 配置已变化（local）/);
  await t.post('/api/mcp', { ...stdio, target: 'sample-mcp read --mode', env: 'A=changed\nB=two' });
  assert.deepEqual(handed(await t.turn(true), 'local')?.args, ['read', '--mode']);
  await t.post('/api/mcp', { ...http, target: 'https://example.test/new-mcp', env: 'X=changed\nY=two' });
  assert.equal(handed(await t.turn(true), 'docs')?.url, 'https://example.test/new-mcp');

  const removed = await fetch(t.host.url + '/api/mcp/docs', { method: 'DELETE' });
  assert.equal(removed.status, 200, await removed.text());
  assert.equal(handed(await t.turn(true), 'docs'), undefined);
  await t.host.runtime.disable('mcp');
  assert.equal(handed(await t.turn(true), 'local'), undefined, 'the saved provider is detected even after its hook is gone');
  await t.turn(false);
  await t.close();
});

for (const scenario of ['new-session', 'expired-session', 'failed-start-then-revert'] as const) {
  test(`external MCP notices follow the actual start outcome: ${scenario}`, async (testing) => {
    const starts: { suppliedSession: boolean; opening: boolean; current: boolean }[] = [];
    const adapter: Adapter = {
      ...echoAdapter,
      applies: { ...echoAdapter.applies, tools: scenario === 'new-session' ? 'new-session' : 'restart' },
      open(ctx) {
        const instance = echoAdapter.open(ctx);
        return {
          ...instance,
          async start(input) {
            const external = input.mcpServers.find((server) => server.name === 'fixture-mcp');
            starts.push({ suppliedSession: !!input.sessionId, opening: input.opening, current: external?.headers?.['X-Fixture'] === 'rotated' });
            if (scenario === 'expired-session' && input.sessionId && external?.headers?.['X-Fixture'] === 'rotated') {
              throw new SessionGoneError('isolated fixture session expired');
            }
            if (scenario === 'failed-start-then-revert' && external?.headers?.['X-Fixture'] === 'rotated') {
              throw new Error('isolated fixture temporary start failure');
            }
            return instance.start(input);
          },
        };
      },
    };
    const lab = await testHost(undefined, [{
      name: 'fixture-mcp-adapter',
      start(ctx) { ctx.implement('adapter', { name: 'fixture-mcp', adapter: adapter }); },
    }]);
    testing.after(() => lab.close());
    const member = lab.members.save({ name: 'Ann', handle: 'ann', adapter: 'fixture-mcp' });
    const topic = lab.topics.create({ title: 'MCP refresh' });
    const entry = lab.host.runtime.get('entry');
    const configure = (value: string) => entry.invoke('mcp.save', { name: 'fixture-mcp', target: 'https://example.test/mcp', env: `X-Fixture=${value}` }, {});
    const run = async (expected = 'completed') => {
      const previous = lab.a2a.turns(topic.id, { memberId: member.id })[0]?.id;
      lab.say(topic.id, `${mention('ann')} test\n!say done`);
      const latest = () => lab.a2a.turns(topic.id, { memberId: member.id })[0];
      await until(() => latest()?.id !== previous && latest()?.status !== 'running', 'the fixture turn to finish');
      const turn = latest()!;
      assert.equal(turn.status, expected, turn.error ?? undefined);
      return {
        notice: /外部 MCP 配置已变化（fixture-mcp）/.test(lab.turnInput(turn)),
        claimsPreserved: /MCP 刷新会保留原会话续接/.test(lab.turnInput(turn)),
        sessionId: lab.instances.session(topic.id, member.id),
      };
    };
    await configure('before');
    const initial = await run();
    await configure('rotated');
    if (scenario === 'failed-start-then-revert') {
      await run('failed');
      await configure('before');
      const reverted = await run();
      assert.equal(reverted.sessionId, initial.sessionId);
      assert.equal(starts.at(-1)!.current, false);
      assert.equal(reverted.notice, false, 'a failed candidate that was reverted must not be reported as refreshed');
      return;
    }
    const refreshed = await run();
    const later = await run();
    assert.ok(initial.sessionId && refreshed.sessionId);
    assert.notEqual(initial.sessionId, refreshed.sessionId);
    assert.ok(starts.at(-1)!.current);
    assert.deepEqual([refreshed.notice, refreshed.claimsPreserved, later.notice], [true, false, false]);
  });
}

test('external MCP notices use the actual StartInput collected after preparation', async (testing) => {
  const starts: StartInput[] = [];
  let prepareRuns = 0;
  let announcePrepared!: () => void;
  let releasePrepared!: () => void;
  const prepared = new Promise<void>((resolve) => { announcePrepared = resolve; });
  const release = new Promise<void>((resolve) => { releasePrepared = resolve; });
  const adapter: Adapter = {
    ...echoAdapter,
    open(ctx) {
      const instance = echoAdapter.open(ctx);
      return {
        ...instance,
        start(input) {
          starts.push(input);
          return instance.start(input);
        },
      };
    },
  };
  const lab = await testHost(undefined, [{
    name: 'fixture-mcp-race',
    start(ctx) {
      ctx.implement('adapter', { name: 'fixture-mcp-race', adapter: adapter });
      ctx.use({
        phase: Phase.SESSION_PREPARE,
        async handle() {
          prepareRuns++;
          if (prepareRuns === 2) {
            announcePrepared();
            await release;
          }
        },
        get: () => ({ title: 'fixture mcp race prepare' }),
      });
    },
  }]);
  testing.after(() => lab.close());
  const member = lab.members.save({ name: 'Ann', handle: 'ann', adapter: 'fixture-mcp-race' });
  const topic = lab.topics.create({ title: 'MCP preparation race' });
  const entry = lab.host.runtime.get('entry');
  const configure = (name: string, value: string) => entry.invoke('mcp.save', {
    name, target: 'https://example.test/mcp', env: `X-Fixture=${value}`,
  }, {});
  const latest = () => lab.a2a.turns(topic.id, { memberId: member.id })[0];
  const run = async () => {
    const previous = latest()?.id;
    lab.say(topic.id, `${mention('ann')} test\n!say done`);
    await until(() => latest()?.id !== previous && latest()?.status !== 'running', 'the fixture turn to finish');
    assert.equal(latest()?.status, 'completed', latest()?.error ?? undefined);
  };
  await configure('docs', 'before');
  await configure('maps', 'before');
  await run();
  await configure('docs', 'rotated');
  const previous = latest()?.id;
  lab.say(topic.id, `${mention('ann')} test\n!say done`);
  await prepared;
  await configure('docs', 'before');
  await configure('maps', 'rotated');
  releasePrepared();
  await until(() => latest()?.id !== previous && latest()?.status !== 'running', 'the raced turn to finish');
  assert.equal(latest()?.status, 'completed', latest()?.error ?? undefined);
  const handed = (name: string) => starts.at(-1)!.mcpServers.find((server) => server.name === name);
  assert.equal(handed('docs')?.headers?.['X-Fixture'], 'before');
  assert.equal(handed('maps')?.headers?.['X-Fixture'], 'rotated');
  assert.match(lab.turnInput(latest()), /外部 MCP 配置已变化（maps）/);
  assert.doesNotMatch(lab.turnInput(latest()), /外部 MCP 配置已变化（[^）]*docs/);
});

test('external MCP notices and baselines follow same-session retries', async (testing) => {
  const starts: { continued: boolean; servers: Record<string, string | undefined> }[] = [];
  const lab = await testHost(undefined, [{
    name: 'fixture-mcp-retry',
    start(ctx) {
      ctx.implement('adapter', { name: 'fixture-mcp-retry', adapter: {
        ...echoAdapter,
        open(context) {
          const instance = echoAdapter.open(context);
          return {
            ...instance,
            start(input: StartInput) {
              starts.push({
                continued: !!input.sessionId,
                servers: Object.fromEntries(input.mcpServers.filter((server) => server.external)
                  .map((server) => [server.name, server.headers?.['X-Fixture']])),
              });
              return instance.start(input);
            },
          };
        },
      } });
    },
  }]);
  testing.after(() => lab.close());
  const member = lab.members.save({ name: 'Ann', handle: 'ann', adapter: 'fixture-mcp-retry' });
  const topic = lab.topics.create({ title: 'Retry after rotating an external MCP credential' });
  const entry = lab.host.runtime.get('entry');
  const configure = (name: string, value: string) => entry.invoke('mcp.save', {
    name, target: 'https://example.test/mcp', env: `X-Fixture=${value}`,
  }, {});
  const latest = () => lab.a2a.turns(topic.id, { memberId: member.id })[0];
  const run = async (body: string, status: 'completed' | 'failed') => {
    const previous = latest()?.id;
    lab.say(topic.id, `${mention('ann')} ${body}`);
    await until(() => latest()?.id !== previous && latest()?.status === status, `turn to ${status}`);
    return latest()!;
  };
  await configure('docs', 'before');
  await configure('maps', 'before');
  const initial = await run('initialize\n!say ready', 'completed');
  const failed = await run('fixture failure\n!say partial\n!fail', 'failed');
  assert.ok(failed.dispatchedAt);
  assert.equal(failed.sessionId, initial.sessionId);
  await configure('docs', 'rotated');
  const response = await fetch(`${lab.host.url}/api/topics/${topic.id}/turns/${failed.replyId}/retry`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ turnId: failed.id }),
  });
  assert.equal(response.status, 200);
  const { mode } = await response.json() as { mode: string };
  assert.equal(mode, 'continue');
  await until(() => latest()?.id !== failed.id && latest()?.status === 'completed', 'retried turn to complete');
  const retried = latest()!;
  assert.equal(retried.sessionId, failed.sessionId);
  assert.match(lab.turnInput(retried), /请接着刚才中断的地方继续完成/);
  await configure('maps', 'rotated');
  const next = await run('check second change\n!say done', 'completed');
  const announced = (turn: typeof retried) => /外部 MCP 配置已变化（([^）]+)）/.exec(lab.turnInput(turn))?.[1] ?? null;
  assert.deepEqual(starts, [
    { continued: false, servers: { docs: 'before', maps: 'before' } },
    { continued: true, servers: { docs: 'rotated', maps: 'before' } },
    { continued: true, servers: { docs: 'rotated', maps: 'rotated' } },
  ]);
  assert.deepEqual([announced(retried), announced(next)], ['docs', 'maps']);
});

test('built-in MCP refreshes for effective group switches and changes to the tools in a shared group', async () => {
  const t = await fixture();
  const { child, parent, other } = t;
  const servers = (input: StartInput) => input.mcpServers.map((server) => server.name);
  const original = await t.turn(true);
  assert.deepEqual(servers(original), ['hostlet', 'plans']);

  t.topics.update(child.id, { caps: { 'tools:plans': false } });
  assert.deepEqual(servers(await t.turn(true)), ['hostlet']);
  t.topics.update(child.id, { caps: {} });
  assert.deepEqual(servers(await t.turn(true)), ['hostlet', 'plans']);

  t.topics.update(parent.id, { caps: { 'tools:plans': false } });
  assert.deepEqual(servers(await t.turn(true)), ['hostlet']);
  t.topics.update(child.id, { parentId: other.id });
  assert.deepEqual(servers(await t.turn(true)), ['hostlet', 'plans']);

  const hostletTools = () => t.host.runtime.get('tools').servers().find((server) => server.server === 'hostlet')!.tools.map((tool) => tool.name);
  await t.host.runtime.disable('background');
  const fewer = await t.turn(true);
  const connections = (input: StartInput) => input.mcpServers.map(({ name, url, headers }) => ({ name, url, headers }));
  assert.deepEqual(connections(fewer), connections(original), 'the same endpoints and token are handed over');
  const originalEager = original.mcpServers[0]?.eager;
  assert.ok(Array.isArray(originalEager));
  assert.deepEqual(fewer.mcpServers[0]?.eager, originalEager.filter((name) => name !== 'job_start'));
  assert.doesNotMatch(fewer.systemPrompt ?? '', /平台通过 MCP 提供了这些工具/);
  assert.doesNotMatch(fewer.systemPrompt ?? '', /^- hostlet：/m);
  assert.ok(!hostletTools().includes('job_start'));
  await t.host.runtime.enable('background');
  await t.turn(true);
  assert.ok(hostletTools().includes('job_start'));
  await t.host.runtime.disable('background');
  await t.host.runtime.enable('background');
  await t.turn(false);

  await t.host.runtime.disable('plans');
  assert.deepEqual(servers(await t.turn(true)), ['hostlet']);
  await t.host.runtime.disable('tools');
  assert.deepEqual(servers(await t.turn(true)), [], 'a stopped MCP provider loses its endpoint');
  await t.host.runtime.enable('tools');
  const enabled = await t.turn(true);
  assert.deepEqual(servers(enabled), ['hostlet']);
  assert.notDeepEqual(enabled.mcpServers[0]?.headers, original.mcpServers[0]?.headers, 'the new provider issues a fresh token');
  await t.close();
});

test('MCP loading declarations stay selective for platform and mounted groups', async () => {
  const t = await fixture();
  const initial = await t.turn(true);
  const byName = (input: StartInput, name: string) => input.mcpServers.find((server) => server.name === name);
  assert.deepEqual(byName(initial, 'hostlet')?.eager, [
    'ask_choice', 'host_api_info', 'host_apis', 'host_invoke', 'job_start',
    'post_message', 'post_to_topic', 'topic_about', 'topic_read', 'topic_summary',
  ]);
  assert.deepEqual(byName(initial, 'plans')?.eager, ['plan_list', 'plan_note', 'plan_set', 'plan_start']);
  const declarations = (criticalEager: boolean): Plugin => ({
    name: 'fixture-eager-declarations',
    start(ctx) {
      ctx.effect(ctx.get('entry').op({
        name: 'fixture_eager.critical', about: 'Critical fixture tool', http: ['GET', '/api/fixture-eager/critical'],
        agent: true, tool: { server: 'fixture-eager', name: 'critical', eager: criticalEager }, run: () => 'ok',
      }));
      ctx.effect(ctx.get('entry').op({
        name: 'fixture_eager.lazy', about: 'Lazy fixture tool', http: ['GET', '/api/fixture-eager/lazy'],
        agent: true, tool: { server: 'fixture-eager', name: 'lazy' }, run: () => 'ok',
      }));
      ctx.when('tools', (tools) => tools.mount('fixture-mounted', { eager: ['mounted_core'], async handle() {} }));
      ctx.when('tools', (tools) => tools.mount('fixture-mounted-all', { eager: true, async handle() {} }));
      ctx.when('tools', (tools) => tools.mount('fixture-lazy', { async handle() {} }));
    },
  });
  await t.host.runtime.load(declarations(true));
  const started = await t.turn(true);
  assert.deepEqual(byName(started, 'fixture-eager')?.eager, ['critical']);
  assert.deepEqual(byName(started, 'fixture-mounted')?.eager, ['mounted_core']);
  assert.equal(byName(started, 'fixture-mounted-all')?.eager, true);
  assert.equal(byName(started, 'fixture-lazy')?.eager, undefined);
  await t.host.runtime.unload('fixture-eager-declarations');
  await t.host.runtime.load(declarations(false));
  const lazy = await t.turn(true);
  assert.equal(byName(lazy, 'fixture-eager')?.eager, undefined);
  assert.ok(lazy.changed?.includes('tools'));
  await t.close();
});

test('external MCP eagerTools survives patch saves and refreshes StartInput', async () => {
  const t = await fixture();
  const { child, member } = t;
  const handed = (input: StartInput, name: string) => input.mcpServers.find((server) => server.name === name);
  const current = async (name: string) => (await runSessionMcp(t.host.runtime, { topicId: child.id, member }))
    .find((server) => server.name === name);
  const url = 'https://example.test/mcp';
  await t.post('/api/mcp', { name: 'lazy-external', target: url });
  let started = await t.turn(true);
  assert.equal(handed(started, 'lazy-external')?.eager, undefined);
  await t.post('/api/mcp', { name: 'lazy-external', eagerTools: ['submit_kernel', 'lab_upsert_experiment'] });
  started = await t.turn(true);
  assert.deepEqual(handed(started, 'lazy-external')?.eager, ['submit_kernel', 'lab_upsert_experiment']);
  assert.ok(started.changed?.includes('tools'));
  await t.post('/api/mcp', { name: 'lazy-external', description: 'updated description' });
  await t.turn(false);
  assert.deepEqual((await current('lazy-external'))?.eager, ['submit_kernel', 'lab_upsert_experiment']);
  await t.post('/api/mcp', { name: 'lazy-external', eagerTools: [] });
  started = await t.turn(true);
  assert.equal(handed(started, 'lazy-external')?.eager, undefined);
  await t.post('/api/mcp', { name: 'lazy-external', toggle: true, eagerTools: ['restored'] });
  started = await t.turn(true);
  assert.deepEqual(handed(started, 'lazy-external')?.eager, ['restored']);

  await t.post(`/api/topics/${child.id}/mcp`, { name: 'topic-external', target: url, eagerTools: ['topic_core'] });
  started = await t.turn(true);
  assert.deepEqual(handed(started, 'topic-external')?.eager, ['topic_core']);
  await t.post(`/api/topics/${child.id}/mcp`, { name: 'topic-external', description: 'topic description' });
  await t.turn(false);
  assert.deepEqual((await current('topic-external'))?.eager, ['topic_core']);
  await t.post(`/api/topics/${child.id}/mcp`, { name: 'topic-external', eagerTools: [] });
  started = await t.turn(true);
  assert.equal(handed(started, 'topic-external')?.eager, undefined);
  await t.close();
});

test('empty eager lists match omitted declarations in StartInput', async () => {
  const t = await fixture();
  let eager: string[] | undefined = [];
  await t.host.runtime.load({
    name: 'fixture-empty-eager',
    start(ctx) {
      ctx.use({
        phase: Phase.SESSION_MCP,
        handle(s) { s.addMcpServers([{ name: 'sdk-lazy-fixture', external: true, url: 'https://example.test/mcp', ...(eager ? { eager } : {}) }]); },
        get: () => ({ title: 'fixture empty eager' }),
      });
    },
  });
  let started = await t.turn(true);
  assert.equal(started.mcpServers.find((server) => server.name === 'sdk-lazy-fixture')?.eager, undefined);
  eager = undefined;
  await t.turn(false);
  assert.doesNotMatch(t.turnInput(t.turns()[0]), /外部 MCP 配置已变化/);
  eager = ['core'];
  started = await t.turn(true);
  assert.deepEqual(started.mcpServers.find((server) => server.name === 'sdk-lazy-fixture')?.eager, ['core']);
  assert.ok(started.changed?.includes('tools'));
  assert.match(t.turnInput(t.turns()[0]), /外部 MCP 配置已变化（sdk-lazy-fixture）/);
  await t.close();
});

test('a mounted MCP follows inherited switches and ignores discovery cache updates when resuming', async () => {
  const t = await fixture();
  const tools = t.host.runtime.get('tools');
  let known: ReturnType<NonNullable<Parameters<typeof tools.mount>[1]['tools']>> = [];
  const unmount = tools.mount('images', { tools: () => known, async handle() {} });
  const images = (input: StartInput) => input.mcpServers.find(({ name }) => name === 'images');
  const start = await t.turn(true);
  assert.ok(images(start));
  assert.doesNotMatch(start.systemPrompt!, /^- images$/m);
  known = [{ name: 'take_image', description: 'Take an image' }];
  await t.turn(false);

  t.topics.update(t.parent.id, { caps: { 'tools:images': false } });
  const disabled = await fetch(images(start)!.url!, { method: 'POST',
    headers: { ...images(start)!.headers, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(disabled.status, 403);
  assert.equal(images(await t.turn(true)), undefined);
  t.topics.update(t.child.id, { caps: { 'tools:images': true } });
  assert.ok(images(await t.turn(true)));
  unmount();
  assert.equal(images(await t.turn(true)), undefined);
  await t.close();
});

for (const skillsDir of [undefined, '.recording/skills']) {
  test(`skills follow local files, inherited switches, moves and global defaults via ${skillsDir ? 'links' : 'opening context and skill_read'}`, async () => {
    const t = await fixture(skillsDir);
    const { child, parent, other } = t;
    const write = (dir: string, name: string, description = `how to use ${name}`) => {
      const skill = join(dir, 'skills', name);
      mkdirSync(skill, { recursive: true });
      writeFileSync(join(skill, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\nExample\n`);
      return skill;
    };
    const openingContext = async () => (await topicContext(t.host.runtime, { topicId: child.id, member: t.member, opening: true })).join('\n');
    const skillText = async (name: string) => {
      const servers = await runSessionMcp(t.host.runtime, { topicId: child.id, member: t.member });
      const hostlet = servers.find((server) => server.name === 'hostlet')!;
      const response = await fetch(hostlet.url!, {
        method: 'POST', headers: { 'content-type': 'application/json', ...hostlet.headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'skill_read', arguments: { name } } }),
      });
      const { result } = await response.json() as { result: { content: { text: string }[]; isError?: boolean } };
      return result;
    };
    const assertSkill = async (name: string, path?: string) => {
      if (skillsDir) {
        const link = join(child.dir, skillsDir, name);
        if (path) assert.equal(readlinkSync(link), path);
        else assert.equal(existsSync(link), false);
      } else {
        const listed = (await openingContext()).split('\n').some((line) => line.startsWith(`- ${name}：`));
        assert.equal(listed, !!path, name);
      }
    };

    const above = write(parent.dir, 'project-guide');
    const global = write(t.home, 'global-guide');
    const elsewhere = write(other.dir, 'other-guide');
    const first = await t.turn(true);
    assert.doesNotMatch(first.systemPrompt ?? '', /^- (project|global|other)-guide：/m);
    if (!skillsDir) {
      const openingInput = t.turnInput(t.turns()[0]);
      assert.match(openingInput, /- project-guide：how to use project-guide/);
      assert.match(openingInput, /- global-guide：how to use global-guide/);
      assert.doesNotMatch(openingInput, /- other-guide：/);
      assert.doesNotMatch((await topicContext(t.host.runtime, { topicId: child.id, member: t.member })).join('\n'), /project-guide/, 'the skill list is opening context only');
    }
    await assertSkill('project-guide', above);
    await assertSkill('global-guide', global);
    await assertSkill('other-guide');
    await t.turn(false);

    const restart = () => Boolean(skillsDir);
    const before = t.instance();
    const own = write(child.dir, 'own-guide');
    assert.deepEqual(t.instance(), before);
    await t.turn(restart());
    await assertSkill('own-guide', own);
    t.topics.update(child.id, { caps: { 'skill:own-guide': false } });
    await t.turn(restart());
    await assertSkill('own-guide');

    t.topics.update(parent.id, { caps: { 'skill:project-guide': false } });
    await t.turn(restart());
    await assertSkill('project-guide');
    t.topics.update(child.id, { parentId: other.id });
    await t.turn(restart());
    await assertSkill('other-guide', elsewhere);

    if (!skillsDir) {
      write(other.dir, 'other-guide', 'new description');
      const idle = t.instance();
      await t.turn(false);
      assert.equal(t.instance()?.startedAt, idle?.startedAt);
      assert.match(await openingContext(), /- other-guide：new description/);
      assert.equal((await skillText('other-guide')).isError ?? false, false);
    }
    await t.post('/api/skills/global-guide/disable');
    await t.turn(restart());
    await assertSkill('global-guide');
    if (!skillsDir) assert.equal((await skillText('global-guide')).isError, true);
    await t.close();
  });
}

test('deleting a topic and disabling a member stop running instances immediately', async (suite) => {
  for (const action of ['delete topic', 'disable member'] as const) {
    await suite.test(action, async () => {
      const t = await fixture();
      await t.waitForPermission();
      assert.equal(t.instance()?.busy, true);
      switch (action) {
        case 'delete topic': t.topics.remove(t.child.id); break;
        case 'disable member': t.members.save({ ...t.member, enabled: false }); break;
      }
      assert.equal(t.instance(), undefined);
      assert.equal(t.turns()[0]?.status, 'canceled');
      await t.close();
    });
  }
});

test('unloading an adapter lets the running turn finish, then ends the instance', async () => {
  const t = await fixture();
  const pending = await t.waitForPermission();
  assert.equal(t.instance()?.busy, true);
  await t.host.runtime.unload('adapter-recording');
  assert.equal(t.instance()?.busy, true, 'the running turn is left to finish');
  t.cards.answer(pending.id, 'owner', { ask: pending.card.ask, rev: pending.card.rev, picked: ['yes'] });
  await until(() => t.turns()[0]?.status === 'completed', 'the running turn to complete');
  await until(() => t.instance() === undefined, 'the retired instance to stop once the turn ends');
  await t.close();
});

test('four-dimension StartInput fingerprints follow adapter.applies across idle reclaim and host restart', async () => {
  const home = testDirectory('hostlet-start-fp-');
  const makeAdapter = (name: string, applies: Adapter['applies']) => {
    const starts: StartInput[] = [];
    let seq = 0;
    const adapter: Adapter = {
      ...echoAdapter,
      applies,
      open(ctx) {
        const inner = echoAdapter.open(ctx);
        return {
          ...inner,
          async start(input) {
            starts.push(input);
            const id = input.sessionId ?? `${name}-s${++seq}`;
            await inner.start({ ...input, sessionId: id });
            return id;
          },
        };
      },
    };
    const plugin: Plugin = {
      name: `adapter-test-${name}`,
      start(ctx) { ctx.implement('adapter', { name: name, adapter: adapter }); },
    };
    return { starts, plugin };
  };

  let acp = makeAdapter('acp-sim', { tools: 'restart', prompt: 'new-session', model: 'restart', options: 'restart' });
  let liveModel = makeAdapter('live-model', { tools: 'restart', prompt: 'restart', model: 'live', options: 'restart' });
  let prepareRuns = 0;
  const prepareCounter = (): Plugin => ({
    name: 'test-prepare-counter',
    start(ctx) { ctx.use({ phase: Phase.SESSION_PREPARE, handle() { prepareRuns++; }, get: () => ({ title: 'prepare counter' }) }); },
  });

  let t = await testHost(home, [acp.plugin, liveModel.plugin, prepareCounter()]);
  const aMember = t.members.save({ name: 'AcpSim', handle: 'acpsim', adapter: 'acp-sim', options: { model: 'm1', effort: 'low' } });
  const rMember = t.members.save({ name: 'LiveModel', handle: 'livemodel', adapter: 'live-model', options: { model: 'm1', effort: 'low' } });
  const topic = t.topics.create({ title: 'StartInput refresh' });
  const sleeping = t.topics.create({ title: 'Sleeping topic' });
  t.topics.setSummary(topic.id, 'Initial summary v1.');

  const runTurn = async (member: typeof aMember, text: string) => {
    const prev = t.a2a.turns(topic.id, { memberId: member.id })[0]?.id;
    t.say(topic.id, `${mention(member.handle)} ${text}\n!say ok`);
    await until(() => {
      const top = t.a2a.turns(topic.id, { memberId: member.id })[0];
      return top !== undefined && top.id !== prev && top.status !== 'running';
    }, `turn for ${member.handle}`);
    const latest = t.a2a.turns(topic.id, { memberId: member.id })[0]!;
    assert.equal(latest.status, 'completed', latest.error ?? undefined);
    return latest;
  };

  await runTurn(aMember, 'hello 1');
  await runTurn(rMember, 'hello 1');
  const acpS1 = t.instances.session(topic.id, aMember.id)!;
  const liveS1 = t.instances.session(topic.id, rMember.id)!;
  assert.equal(acp.starts.length, 1);
  assert.equal(acp.starts[0]!.opening, true);
  assert.equal(prepareRuns, 2);

  // Non-StartInput changes (touch, summary) do not restart or call session.prepare.
  t.topics.touch(topic.id);
  t.topics.setSummary(topic.id, 'Updated summary v2 for handoff.');
  await runTurn(aMember, 'hello 2');
  await runTurn(rMember, 'hello 2');
  assert.equal(acp.starts.length, 1, 'summary edit does not restart idle instance');
  assert.equal(liveModel.starts.length, 1);
  assert.equal(prepareRuns, 2, 'unchanged check does not run session.prepare');
  assert.equal(t.instances.session(sleeping.id, aMember.id), undefined, 'sleeping topic is never woken');

  // Model change respects adapter.applies.model: restart vs live.
  t.members.save({ ...aMember, options: { model: 'm2', effort: 'low' } });
  t.members.save({ ...rMember, options: { model: 'm2', effort: 'low' } });
  await runTurn(aMember, 'after model change');
  await runTurn(rMember, 'after model change');
  assert.equal(acp.starts.length, 2, 'model: restart restarts idle instance');
  assert.equal(acp.starts.at(-1)!.sessionId, acpS1, 'model restart keeps sessionId');
  assert.equal(acp.starts.at(-1)!.opening, false);
  assert.equal(liveModel.starts.length, 1, 'model: live keeps running instance');

  // Options change restarts live-model while preserving sessionId.
  t.members.save({ ...rMember, options: { model: 'm2', effort: 'high' } });
  await runTurn(rMember, 'after option change');
  assert.equal(liveModel.starts.length, 2, 'options: restart restarts idle instance');
  assert.equal(liveModel.starts.at(-1)!.sessionId, liveS1);

  // Prompt change: rules.md edit triggers new-session for ACP (with fresh summary + handoff notes) and restart for restart-adapter.
  mkdirSync(join(topic.dir, 'handoff'), { recursive: true });
  writeFileSync(join(topic.dir, 'handoff', 'acpsim.md'), `session: ${acpS1}\nCarry forward: finish B6 verification.\n`);
  writeFileSync(join(home, 'prompts', 'rules.md'), '# Rules\n\n- Rule alpha.\n');

  const acpNewTurn = await runTurn(aMember, 'after rules change');
  const acpS2 = t.instances.session(topic.id, aMember.id)!;
  assert.notEqual(acpS2, acpS1, 'prompt: new-session seals old session and starts a new one');
  assert.equal(acp.starts.at(-1)!.opening, true);
  assert.equal(acp.starts.at(-1)!.sessionId, undefined);
  assert.match(acp.starts.at(-1)!.systemPrompt ?? '', /Rule alpha\./);
  assert.match(t.turnInput(acpNewTurn), new RegExp(`本主题摘要：summary\\.md \\(res:topic/${topic.id}/summary\\.md`), 'new session receives current topic summary pointer');
  assert.match(t.turnInput(acpNewTurn), /原因：规则变化重开（prompt）[\s\S]*你为那段会话留的笔记：\nCarry forward: finish B6 verification\.[\s\S]*\n---\n\n/, 'new session receives the last session and its notes before separator');

  await runTurn(rMember, 'after rules change');
  assert.equal(t.instances.session(topic.id, rMember.id), liveS1, 'prompt: restart keeps sessionId');
  assert.equal(liveModel.starts.at(-1)!.opening, false);
  assert.match(liveModel.starts.at(-1)!.systemPrompt ?? '', /Rule alpha\./);

  // Persisted fingerprints survive idle reclamation and full host restart.
  await t.close(true);
  writeFileSync(join(home, 'prompts', 'rules.md'), '# Rules\n\n- Rule beta after restart.\n');
  acp = makeAdapter('acp-sim', { tools: 'restart', prompt: 'new-session', model: 'restart', options: 'restart' });
  liveModel = makeAdapter('live-model', { tools: 'restart', prompt: 'restart', model: 'live', options: 'restart' });
  t = await testHost(home, [acp.plugin, liveModel.plugin]);
  const reloadedAcp = t.members.get(aMember.id)!;
  const reloadedLive = t.members.get(rMember.id)!;
  const postRestartTurn = await runTurn(reloadedAcp, 'after host restart');
  const acpS3 = t.instances.session(topic.id, aMember.id)!;
  assert.notEqual(acpS3, acpS2, 'persisted fingerprint detects prompt change after host restart and opens a new session');
  assert.equal(acp.starts[0]!.opening, true);
  assert.equal(acp.starts[0]!.sessionId, undefined);
  assert.match(t.turnInput(postRestartTurn), new RegExp(`本主题摘要：summary\\.md \\(res:topic/${topic.id}/summary\\.md`));
  assert.match(t.turnInput(postRestartTurn), new RegExp(`原因：规则变化重开（prompt），会话 ${acpS2}`));
  assert.doesNotMatch(t.turnInput(postRestartTurn), /Carry forward: finish B6 verification\./, 'notes from s1 are dropped once s2 ends without notes');

  await runTurn(reloadedLive, 'after host restart');
  assert.equal(t.instances.session(topic.id, reloadedLive.id), liveS1, 'prompt: restart still resumes saved session after host restart');
  await t.close();
});

test('prompt.metrics measures per-plugin sizes via GET /api/prompts/metrics without dropping segments or mutating host.hooks', async () => {
  const largePayload = 'L'.repeat(20_000);
  const plugins: Plugin[] = [
    {
      name: 'test-large-prompt',
      start(ctx) {
        ctx.use({
          phase: Phase.SESSION_INIT,
          handle(s) { s.systemPrompt.append(largePayload); },
          get: () => ({ title: 'large test segment', content: largePayload }),
        });
      },
    },
  ];
  const starts: StartInput[] = [];
  const recorder: Plugin = {
    name: 'adapter-metrics-rec',
    start(ctx) {
      ctx.implement('adapter', { name: 'metrics-rec', adapter: {
        ...echoAdapter,
        open(channel) {
          const inner = echoAdapter.open(channel);
          return { ...inner, start(input) { starts.push(input); return inner.start(input); } };
        },
      } });
    },
  };
  const t = await testHost(undefined, [recorder, ...plugins]);
  const member = t.members.save({ name: 'Meter', handle: 'meter', adapter: 'metrics-rec' });
  const topic = t.topics.create({ title: 'Metrics topic' });
  t.say(topic.id, `${mention('meter')} ping\n!say pong`);
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'completed', 'metrics turn');

  const prompt = starts[0]!.systemPrompt ?? '';
  assert.ok(prompt.includes(largePayload), 'all session.init segments are preserved without silent skipping or truncation');
  assert.match(prompt, /环境锚点：/, 'normal core prompt segments remain intact');

  // host.hooks exposes hook content via get(), without mixing runtime metrics in.
  const hooks = await (await fetch(`${t.host.url}/api/hooks`)).json() as {
    name: string;
    budget?: unknown;
    latest?: unknown;
    by: { plugin: string; content?: string; metrics?: unknown }[];
  }[];
  const initHook = hooks.find((h) => h.name === 'session.init')!;
  assert.equal(initHook.budget, undefined);
  assert.equal(initHook.latest, undefined);
  const largeEntry = initHook.by.find((b) => b.plugin === 'test-large-prompt');
  assert.equal(largeEntry?.metrics, undefined);
  assert.equal(largeEntry?.content, largePayload);

  // prompt.metrics exposes observed session.init and turn.init volumes directly.
  const observed = await (await fetch(`${t.host.url}/api/prompts/metrics`)).json() as {
    phases: Record<string, {
      latest: { totalChars: number; totalBytes: number; byPlugin: { plugin: string; chars: number; bytes: number }[] } | null;
      byPlugin: Record<string, { plugin: string; chars: number; bytes: number; at: number }>;
    }>;
  };
  const sessionObs = observed.phases['session.init']!;
  assert.equal(sessionObs.latest?.totalChars, prompt.length);
  assert.equal(sessionObs.latest?.totalBytes, Buffer.byteLength(prompt, 'utf8'));
  assert.equal(sessionObs.byPlugin['test-large-prompt']?.chars, largePayload.length);
  assert.equal(sessionObs.byPlugin['test-large-prompt']?.bytes, Buffer.byteLength(largePayload, 'utf8'));
  const turnObs = observed.phases['turn.init']!;
  assert.ok((turnObs.latest?.totalChars ?? 0) > 0, 'turn.init volume is also observed on turn.ended');
  assert.ok((turnObs.byPlugin['prompt']?.chars ?? 0) > 0);
  await t.close();
});

test('topic context lists every formal artifact and gives counts for the other three sections', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const parent = t.topics.create({ title: 'Parent' });
  const child = t.topics.create({ title: 'Child', parentId: parent.id });
  writeFileSync(join(parent.dir, 'artifacts', 'shared-doc.md'), 'shared');
  for (let i = 1; i <= 7; i++) {
    writeFileSync(join(child.dir, 'artifacts', `doc-${i}.md`), `content ${i}`);
  }
  const entry = t.host.runtime.get('entry');
  for (const id of [child.id, parent.id]) {
    await entry.invoke('works.add', { id, title: 'Reference link', url: 'https://example.org/' });
  }
  await entry.invoke('works.add', { id: child.id, title: 'Decision', text: 'The conclusion' });
  mkdirSync(join(child.dir, 'attachments'), { recursive: true });
  writeFileSync(join(child.dir, 'attachments', 'upload.txt'), 'chat only');
  const about = String(await entry.say('topics.about', { id: child.id }, {}));
  for (let i = 1; i <= 7; i++) assert.ok(about.includes(`doc-${i}.md`));
  assert.match(about, /Decision/);
  assert.match(about, /共享产物：1 份/);
  assert.match(about, /\n素材：1 份/);
  assert.match(about, /共享素材：1 份/);
  assert.doesNotMatch(about, /shared-doc\.md|Reference link|upload\.txt/);
  const [source] = (await captureRegistrations(t.host.runtime, 'memory.sources', 'register')).registered.get('works') as MemorySource[];
  const docs = await source!.docs(child.id);
  assert.deepEqual(docs.map((doc) => [doc.title, doc.rowIds?.length]), [['产物', 8], ['共享产物', 1], ['素材', 1], ['共享素材', 1]]);
  // Slim default session.init stays compact (under 4 KB chars).
  const initLen = (await runSessionInit(t.host.runtime, { topicId: child.id, member: ann })).systemPrompt.join('\n\n').length;
  assert.ok(initLen < 4_000, `expected slim session.init < 4000 chars, got ${initLen}`);
  await t.close();
});

test('session.init order, metrics and fingerprint survive plugin reloads', async (test) => {
  const t = await fixture();
  test.after(() => t.close());
  const runtime = t.host.runtime;
  const point = () => runtime.injections().find(p => p.name === 'session.init')!.by.map(p => p.plugin);
  const render = async () => (await runSessionInit(runtime, { topicId: t.child.id, member: t.member })).systemPrompt.join('\n\n');
  for (const name of ['z-last', 'a-first']) {
    await runtime.load({ name, start(ctx) {
      ctx.use({ phase: Phase.SESSION_INIT, handle(s) { s.systemPrompt.append(name + '-one'); }, get: () => ({ title: `${name} one` }) });
      ctx.use({ phase: Phase.SESSION_INIT, handle(s) { s.systemPrompt.append(name + '-two'); }, get: () => ({ title: `${name} two` }) });
    } });
  }
  const before = await t.turn(true);
  const expectedHooks = ['prompt', 'topic-tools', 'plans', 'background', 'a-first', 'a-first', 'z-last', 'z-last', 'fts-tree'];
  const expectedPlugins = ['prompt', 'topic-tools', 'plans', 'background', 'a-first', 'z-last', 'fts-tree'];
  assert.deepEqual(point(), expectedHooks);
  const observed = await (await fetch(`${t.host.url}/api/prompts/metrics`)).json() as {
    phases: { 'session.init': { latest: { byPlugin: { plugin: string }[] } | null } };
  };
  assert.deepEqual(observed.phases['session.init'].latest!.byPlugin.map(p => p.plugin), expectedPlugins);
  assert.match(before.systemPrompt!, /a-first-one\n\na-first-two\n\nz-last-one\n\nz-last-two/);
  assert.equal(await render(), before.systemPrompt);
  for (const name of ['a-first', 'background', 'topic-tools', 'prompt']) await runtime.reload(name);
  assert.deepEqual(point(), expectedHooks);
  assert.equal(await render(), before.systemPrompt);
  await t.turn(false);
});

test('session hints follow effective topic tool groups, active plugins and the specific tools they recommend', async (test) => {
  const t = await fixture();
  test.after(() => t.close());
  const rt = t.host.runtime;
  const parts = async () => [...new Set((await runSessionInit(rt, { topicId: t.child.id, member: t.member })).systemPrompt.parts.map(p => p.source))];
  const base = ['prompt', 'topic-tools'];
  const all = [...base, 'plans', 'background', 'fts-tree'];
  assert.deepEqual(await parts(), all);
  t.topics.update(t.parent.id, { caps: { 'tools:plans': false, 'tools:hostlet': false } });
  assert.deepEqual(await parts(), base);
  t.topics.update(t.child.id, { caps: { 'tools:plans': true } });
  assert.deepEqual(await parts(), [...base, 'plans']);
  t.topics.update(t.child.id, { caps: { 'tools:hostlet': true } });
  assert.deepEqual(await parts(), [...base, 'background', 'fts-tree']);
  t.topics.update(t.parent.id, { caps: {} });
  assert.deepEqual(await parts(), all);
  await rt.disable('notes');
  assert.deepEqual(await parts(), [...base, 'plans', 'background'], 'search without memory_note cannot support both instructions');
  await rt.enable('notes');
  assert.deepEqual(await parts(), all);
  await rt.disable('tools');
  assert.deepEqual(await parts(), base);
  await rt.enable('tools');
  assert.deepEqual(await parts(), all);
});

test('the background plugin tells every member that client background tasks do not report back to the topic', async () => {
  // Another tool group may carry a tool of the same name; only the host's own job_start counts.
  const t = await testHost(undefined, [{
    name: 'same-name-tool',
    start(ctx) { ctx.when('tools', (tools) => tools.register('other-jobs', { name: 'job_start', description: 'Not the host one', input: { type: 'object' }, run: () => null })); },
  }]);
  try {
    const topic = t.topics.create({ title: 'Background line' });
    for (const adapter of ['echo', 'plain']) {
      const member = t.members.save({ name: `Bg ${adapter}`, handle: `bg-${adapter}`, adapter });
      const parts = (await runSessionInit(t.host.runtime, { topicId: topic.id, member })).systemPrompt.parts;
      const line = parts.find((p) => p.source === 'background')?.content ?? '';
      assert.equal(line, '- 耗时命令用 job_start，结束后会通知主题。客户端自带的后台任务重启可能中断，结果也不会回到主题。');
      const promptText = parts.filter((p) => p.source === 'prompt').map((p) => p.content).join('\n\n');
      assert.doesNotMatch(promptText, /后台任务/);
    }
    // Without the tool group that carries job_start, here or inherited from a parent, the line is not given.
    const member = t.members.save({ name: 'Bg off', handle: 'bg-off', adapter: 'echo' });
    const lineIn = async (topicId: string) => (await runSessionInit(t.host.runtime, { topicId, member })).systemPrompt.parts.some((p) => p.source === 'background');
    const child = t.topics.create({ title: 'Background child', parentId: topic.id });
    assert.equal(await lineIn(child.id), true);
    t.topics.update(topic.id, { caps: { 'tools:hostlet': false } });
    assert.equal(await lineIn(topic.id), false, 'switched off in this topic');
    assert.equal(await lineIn(child.id), false, 'switched off above');
    assert.ok(t.host.runtime.get('tools').servers(topic.id).some((s) => s.server === 'other-jobs' && s.tools.some((x) => x.name === 'job_start')), 'a same-name tool stays visible elsewhere');
  } finally {
    await t.close();
  }
});
