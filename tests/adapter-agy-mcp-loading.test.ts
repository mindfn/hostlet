import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Adapter, Instance, InstanceContext, InstanceEvent, StartInput, TempDirectory } from 'hostlet/sdk';
import {
  auditEagerBudget,
  extractGeminiDirFlag,
  planAgyMcpLoading,
  prepareAgyGeminiDir,
  readCachedToolSizes,
  snapshotServerMtimes,
  waitForMcpConfigReady,
  withAgyMcpLoading,
  type AgyMcpServer,
} from '../src/plugins/adapter-agy/mcp-loading.ts';
import { runSessionMcp, testDirectory, testHost } from './helpers.ts';

function makeDir(t: { after(fn: () => void): void }): string {
  const dir = testDirectory('hostlet-agy-mcp-loading-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeTempFactory(root: string): { create: (prefix: string) => TempDirectory; created: { path: string; tracked: number[]; released: number }[] } {
  const created: { path: string; tracked: number[]; released: number }[] = [];
  let seq = 0;
  return {
    created,
    create(prefix: string): TempDirectory {
      const path = join(root, `${prefix}-${++seq}`);
      mkdirSync(path, { recursive: true });
      const rec = { path, tracked: [] as number[], released: 0 };
      created.push(rec);
      return {
        path,
        track(pid: number) { rec.tracked.push(pid); },
        release() {
          rec.released++;
          rmSync(path, { recursive: true, force: true });
        },
      };
    },
  };
}

function writeCachedTool(mcpCacheDir: string, server: string, name: string, description: string, mtimeSec?: number): string {
  const dir = join(mcpCacheDir, server);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.json`);
  writeFileSync(file, JSON.stringify({ name, description, parameters: { type: 'object', properties: {} } }));
  if (mtimeSec !== undefined) utimesSync(file, mtimeSec, mtimeSec);
  return file;
}

test('planAgyMcpLoading prioritizes explicit core tools, demotes overflow to Lazy, and defaults omitted/empty to Lazy', () => {
  const servers: AgyMcpServer[] = [
    { name: 'hostlet', url: 'http://127.0.0.1:4170/mcp/hostlet', eager: ['host_invoke', 'post_message', 'host_invoke', '  '] },
    { name: 'plans', url: 'http://127.0.0.1:4170/mcp/plans', eager: true },
    { name: 'browser', url: 'http://127.0.0.1:4170/mcp/browser' },
    { name: 'external-empty', url: 'https://example.test/mcp', external: true, eager: [] },
    { name: 'rsi-lab-portal', url: 'https://portal.test/mcp', external: true, eager: ['lab_upsert_experiment'] },
  ];
  const sizes = new Map<string, Map<string, number>>([
    ['hostlet', new Map([['host_invoke', 2100], ['post_message', 1100], ['topic_tree', 600]])],
    ['plans', new Map([['plan_list', 600], ['plan_start', 900], ['plan_note', 3700], ['plan_set', 5600]])],
    ['browser', new Map([['browser_click', 800]])],
    ['rsi-lab-portal', new Map([['lab_upsert_experiment', 5900], ['lab_delete_experiment', 400]])],
  ]);

  // Budget = 15,000 B:
  // Priority 1 core tools: host_invoke (2100) + post_message (1100) + lab_upsert_experiment (5900) = 9,100 B (all accepted).
  // Remaining = 5,900 B for Priority 2 `plans` (eager: true):
  // Smallest-first: plan_list (600) + plan_start (900) + plan_note (3700) = 5,200 B accepted; plan_set (5600) demoted!
  const plan = planAgyMcpLoading(servers, sizes, 15_000);
  assert.deepEqual(plan.acpServers, []);
  assert.deepEqual(
    plan.configServers.map((c) => [c.server.name, c.eagerTools]),
    [
      ['hostlet', ['host_invoke', 'post_message']],
      ['plans', ['plan_list', 'plan_start', 'plan_note']],
      ['browser', []],
      ['external-empty', []],
      ['rsi-lab-portal', ['lab_upsert_experiment']],
    ],
  );
  assert.equal(plan.eagerBytes, 14_300);
  assert.deepEqual(plan.demoted, [{ server: 'plans', tool: 'plan_set', bytes: 5600, priority: 'group' }]);
});

test('planAgyMcpLoading keeps whole-group eager servers on ACP when they fit and demotes uncached overflow on tight budgets', () => {
  const cachedSizes = new Map<string, Map<string, number>>([
    ['plans', new Map([['plan_list', 600], ['plan_set', 5600]])],
  ]);
  const fit = planAgyMcpLoading(
    [
      { name: 'plans', url: 'http://127.0.0.1/mcp/plans', eager: true },
      { name: 'browser', url: 'http://127.0.0.1/mcp/browser' },
    ],
    cachedSizes,
    40_000,
  );
  assert.deepEqual(fit.acpServers.map((s) => s.name), ['plans']);
  assert.deepEqual(fit.configServers.map((c) => [c.server.name, c.eagerTools]), [['browser', []]]);
  assert.deepEqual(fit.demoted, []);

  // Uncached eager: true group fits when reserve <= remaining budget, else defers to Lazy on cold start.
  const tight = planAgyMcpLoading(
    [
      { name: 'core', url: 'http://127.0.0.1/mcp/core', eager: ['big_core'] },
      { name: 'uncached-group', url: 'http://127.0.0.1/mcp/u', eager: true },
    ],
    new Map([['core', new Map([['big_core', 8000]])]]),
    15_000,
  );
  assert.deepEqual(tight.acpServers, []);
  assert.deepEqual(tight.configServers.map((c) => [c.server.name, c.eagerTools]), [['core', ['big_core']], ['uncached-group', []]]);
  assert.equal(tight.demoted.length, 1);
  assert.equal(tight.demoted[0]!.server, 'uncached-group');
  assert.equal(tight.demoted[0]!.tool, '*');
});

test('readCachedToolSizes accounts for UTF-8 bytes (CJK = 3 bytes/char) and ignores non-JSON files', (t) => {
  const dir = makeDir(t);
  const cache = join(dir, 'mcp');
  writeCachedTool(cache, 'plans', 'plan_set', '中文'.repeat(100));
  writeFileSync(join(cache, 'plans', 'instructions.md'), '# ignore me');

  const sizes = readCachedToolSizes(cache, ['plans', 'missing']);
  assert.equal(sizes.has('missing'), false);
  const bytes = sizes.get('plans')!.get('plan_set')!;
  const expected = Buffer.byteLength(
    JSON.stringify({ name: 'plan_set', description: '中文'.repeat(100), parameters: { type: 'object', properties: {} } }),
    'utf8',
  );
  assert.equal(bytes, expected);
  assert.ok(bytes > 600, `expected UTF-8 byte length > 600, got ${bytes}`);
});

test('prepareAgyGeminiDir isolates mcp_config.json per instance, preserves user config, and supports HTTP + stdio', (t) => {
  const dir = makeDir(t);
  const realGemini = join(dir, 'account', '.gemini');
  mkdirSync(join(realGemini, 'config', 'plugins'), { recursive: true });
  writeFileSync(join(realGemini, 'config', 'config.json'), JSON.stringify({ plugins: { swarm: { enabled: true } } }));
  writeFileSync(
    join(realGemini, 'config', 'mcp_config.json'),
    JSON.stringify({
      mcpServers: {
        personal: { serverUrl: 'https://personal.example/mcp' },
        hostlet: { serverUrl: 'http://stale-user-override/mcp' },
        'acp-only-server': { serverUrl: 'http://stale-acp-duplicate/mcp' },
      },
    }),
  );

  const instGemini = prepareAgyGeminiDir(
    join(dir, 'temp-1'),
    realGemini,
    [
      {
        server: { name: 'hostlet', url: 'http://127.0.0.1:4170/mcp/hostlet', headers: { Authorization: 'Bearer tok-1' } },
        eagerTools: ['host_invoke', 'post_message'],
      },
      {
        server: { name: 'local-stdio', command: 'node', args: ['srv.js'], env: { API_TOKEN: 'sec' }, external: true },
        eagerTools: [],
      },
    ],
    ['acp-only-server'],
  );

  assert.equal(lstatSync(join(instGemini, 'antigravity-cli')).isSymbolicLink(), true);
  assert.equal(realpathSync(join(instGemini, 'antigravity-cli')), realpathSync(join(realGemini, 'antigravity-cli')));
  assert.equal(existsSync(join(instGemini, 'config', '.migrated')), true);
  const accountSettings = join(realGemini, 'config', 'config.json');
  const settings = join(instGemini, 'config', 'config.json');
  const copied = process.platform === 'win32';
  assert.equal(lstatSync(settings).isSymbolicLink(), !copied);
  assert.equal(readFileSync(settings, 'utf8'), readFileSync(accountSettings, 'utf8'));
  assert.equal(lstatSync(join(instGemini, 'config', 'plugins')).isSymbolicLink(), true);

  const cfgPath = join(instGemini, 'config', 'mcp_config.json');
  if (process.platform !== 'win32') {
    assert.equal(statSync(cfgPath).mode & 0o777, 0o600);
  }
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  assert.deepEqual(cfg.mcpServers.personal, { serverUrl: 'https://personal.example/mcp' });
  assert.deepEqual(cfg.mcpServers.hostlet, {
    serverUrl: 'http://127.0.0.1:4170/mcp/hostlet',
    headers: { Authorization: 'Bearer tok-1' },
    tools: { host_invoke: { eager: true }, post_message: { eager: true } },
  });
  assert.deepEqual(cfg.mcpServers['local-stdio'], {
    command: 'node',
    args: ['srv.js'],
    env: { API_TOKEN: 'sec' },
  });
  assert.equal(cfg.mcpServers['acp-only-server'], undefined);
  // Original account mcp_config.json untouched.
  const orig = JSON.parse(readFileSync(join(realGemini, 'config', 'mcp_config.json'), 'utf8'));
  assert.equal(orig.mcpServers.hostlet.serverUrl, 'http://stale-user-override/mcp');
  assert.equal(orig.mcpServers['local-stdio'], undefined);

  const second = prepareAgyGeminiDir(
    join(dir, 'temp-2'),
    realGemini,
    [{ server: { name: 'hostlet', url: 'http://127.0.0.1:4170/mcp/other' }, eagerTools: [] }],
    ['acp-only-server'],
  );
  const secondSettings = join(second, 'config', 'config.json');
  const secondCfg = join(second, 'config', 'mcp_config.json');
  for (const path of [cfgPath, secondCfg]) assert.ok(lstatSync(path).isFile());
  assert.equal(JSON.parse(readFileSync(secondCfg, 'utf8')).mcpServers.hostlet.serverUrl, 'http://127.0.0.1:4170/mcp/other');
  assert.deepEqual(JSON.parse(readFileSync(cfgPath, 'utf8')), cfg);
  if (copied) {
    const original = readFileSync(accountSettings, 'utf8');
    writeFileSync(settings, '{}');
    assert.equal(readFileSync(secondSettings, 'utf8'), original);
    assert.equal(readFileSync(accountSettings, 'utf8'), original);
  }
});

test('extractGeminiDirFlag parses space and equals forms and respects -- terminator', () => {
  assert.deepEqual(extractGeminiDirFlag(['acp', '--gemini_dir=/a/b', '--model', 'm']), {
    dir: '/a/b',
    stripped: ['acp', '--model', 'm'],
  });
  assert.deepEqual(extractGeminiDirFlag(['acp', '--gemini-dir', '/c/d', '--', '--gemini-dir', '/ignored']), {
    dir: '/c/d',
    stripped: ['acp', '--', '--gemini-dir', '/ignored'],
  });
  assert.deepEqual(extractGeminiDirFlag(['acp', '--model', 'm']), { stripped: ['acp', '--model', 'm'] });
});

test('waitForMcpConfigReady returns promptly on fresh mtime and bounds slow/dead servers', async (t) => {
  const dir = makeDir(t);
  const cache = join(dir, 'mcp');
  const oldSec = Math.floor(Date.now() / 1000) - 60;
  writeCachedTool(cache, 'fast', 't1', 'ok', oldSec);
  const startedAt = Date.now();
  // Simulate agy writing fresh tool JSON 30ms after start.
  setTimeout(() => {
    writeCachedTool(cache, 'fast', 't1', 'fresh');
  }, 30);

  const res = await waitForMcpConfigReady(cache, ['fast', 'dead'], startedAt, { timeoutMs: 120, pollMs: 15 });
  assert.deepEqual(res.ready, ['fast']);
  assert.deepEqual(res.pending, ['dead']);

  // A file written right before start (even <50ms earlier) must not falsely satisfy baselineMtimes.
  writeCachedTool(cache, 'recent-prev', 't1', 'stale');
  const baselines = snapshotServerMtimes(cache, ['recent-prev']);
  const staleCheck = await waitForMcpConfigReady(cache, ['recent-prev'], Date.now(), {
    timeoutMs: 60,
    pollMs: 15,
    baselineMtimes: baselines,
  });
  assert.deepEqual(staleCheck.ready, []);
  assert.deepEqual(staleCheck.pending, ['recent-prev']);
});

test('withAgyMcpLoading routes Lazy/Eager via isolated temp dir, logs warnings, isolates concurrent topics, and cleans up', async (t) => {
  const dir = makeDir(t);
  const realGemini = join(dir, 'account', '.gemini');
  const cache = join(realGemini, 'antigravity-cli', 'mcp');
  const oldSec = Math.floor(Date.now() / 1000) - 120;
  writeCachedTool(cache, 'hostlet', 'host_invoke', 'a'.repeat(2000), oldSec);
  writeCachedTool(cache, 'plans', 'plan_set', 'b'.repeat(5000), oldSec);
  writeCachedTool(cache, 'plans', 'plan_list', 'c'.repeat(500), oldSec);
  writeCachedTool(cache, 'browser', 'browser_click', 'd'.repeat(800), oldSec);

  const temps = fakeTempFactory(join(dir, 'temps'));
  const receivedInputs: StartInput[] = [];
  const emittedByIdx: InstanceEvent[][] = [];
  const innerCtxs: InstanceContext[] = [];
  const logs: string[] = [];

  const innerAdapter: Adapter = {
    title: 'Gemini',
    append: true,
    applies: { tools: 'restart', prompt: 'new-session', model: 'restart', options: 'restart' },
    open(ctx): Instance {
      const idx = innerCtxs.length;
      innerCtxs.push(ctx);
      emittedByIdx.push([]);
      return {
        pid: 10_000 + idx,
        async start(input) {
          receivedInputs.push(input);
          // Simulate agy refreshing disk schema mtime for hostlet & browser only (leaving plans pending for test).
          const configFile = join(input.env!.GEMINI_HOME!, 'config', 'mcp_config.json');
          const cfg = JSON.parse(readFileSync(configFile, 'utf8'));
          for (const sname of Object.keys(cfg.mcpServers)) {
            if (sname !== 'dead-ext') writeCachedTool(cache, sname, 'refreshed', 'ok');
          }
          return `sess_${idx}`;
        },
        send() {},
        async interrupt() {},
        answer() {},
        async stop() {},
      };
    },
  };

  const wrapped = withAgyMcpLoading(innerAdapter, temps.create, {
    budgetBytes: 5000,
    warnBytes: 2000,
    readyTimeoutMs: 60,
    readyPollMs: 10,
  });

  // Instance 1 (Topic A): hostlet core eager + plans eager: true (plan_set overflows 5000B budget -> demoted to Lazy!) + dead-ext Lazy.
  const instA = wrapped.open({
    topicId: 'top_A',
    member: { id: 'mem_1', kind: 'agent', name: 'Pollux', handle: 'pollux', adapter: 'agy', enabled: true, options: {} },
    emit: (e) => emittedByIdx[0]?.push(e),
    log: (m) => logs.push(m),
  });
  // Instance 2 (Topic B): only hostlet + browser (no dead-ext), explicit --gemini-dir flag in custom command.
  const instB = wrapped.open({
    topicId: 'top_B',
    member: { id: 'mem_1', kind: 'agent', name: 'Pollux', handle: 'pollux', adapter: 'agy', enabled: true, options: {} },
    emit: (e) => emittedByIdx[1]?.push(e),
    log: (m) => logs.push(m),
  });

  await instA.start({
    cwd: dir,
    opening: true,
    options: {},
    env: { GEMINI_HOME: realGemini },
    mcpServers: [
      { name: 'hostlet', url: 'http://127.0.0.1:4170/mcp/hostlet', headers: { Authorization: 'Bearer tok-A' }, eager: ['host_invoke'] } as AgyMcpServer,
      { name: 'plans', url: 'http://127.0.0.1:4170/mcp/plans', eager: true } as AgyMcpServer,
      { name: 'dead-ext', url: 'http://127.0.0.1:1/mcp/dead', external: true } as AgyMcpServer,
    ],
  });

  await instB.start({
    cwd: dir,
    opening: true,
    options: { command: `/usr/local/bin/agy acp --gemini-dir ${realGemini}` },
    mcpServers: [
      { name: 'hostlet', url: 'http://127.0.0.1:4170/mcp/hostlet', headers: { Authorization: 'Bearer tok-B' }, eager: ['host_invoke'] } as AgyMcpServer,
      { name: 'browser', url: 'http://127.0.0.1:4170/mcp/browser' } as AgyMcpServer,
    ],
  });

  // Both instances got separate isolated GEMINI_HOME dirs and zero ACP mcpServers (no ForceAllToolsEager overlap).
  assert.notEqual(receivedInputs[0]!.env!.GEMINI_HOME, receivedInputs[1]!.env!.GEMINI_HOME);
  assert.deepEqual(receivedInputs[0]!.mcpServers, []);
  assert.deepEqual(receivedInputs[1]!.mcpServers, []);
  // Custom --gemini-dir stripped from instB options.command so agyAccountArgs injects the isolated one.
  assert.equal(receivedInputs[1]!.options.command, '/usr/local/bin/agy acp');

  // Verify completely isolated mcp_config.json contents while both instances are alive.
  const cfgA = JSON.parse(readFileSync(join(receivedInputs[0]!.env!.GEMINI_HOME!, 'config', 'mcp_config.json'), 'utf8'));
  const cfgB = JSON.parse(readFileSync(join(receivedInputs[1]!.env!.GEMINI_HOME!, 'config', 'mcp_config.json'), 'utf8'));
  assert.equal(cfgA.mcpServers.hostlet.headers.Authorization, 'Bearer tok-A');
  assert.deepEqual(cfgA.mcpServers.plans.tools, { plan_list: { eager: true } }); // plan_set demoted to Lazy!
  assert.ok(cfgA.mcpServers['dead-ext']);
  assert.equal(cfgB.mcpServers.hostlet.headers.Authorization, 'Bearer tok-B');
  assert.equal(cfgB.mcpServers['dead-ext'], undefined);
  assert.equal(cfgB.mcpServers.browser.tools, undefined); // Lazy default!

  // PID tracked and explicit warnings logged (demotion + ready timeout for dead-ext + audit warn).
  assert.deepEqual(temps.created[0]!.tracked, [10_000]);
  assert.deepEqual(temps.created[1]!.tracked, [10_001]);
  assert.ok(logs.some((l) => l.includes('demoted 1 tool(s) to Lazy') && l.includes('plans.plan_set')));
  assert.ok(logs.some((l) => l.includes('ready timeout') && l.includes('dead-ext')));
  assert.ok(logs.some((l) => l.includes('agy MCP eager warning')));

  // Cleanup: instA via stop(), instB via exit event.
  await instA.stop({ force: false });
  assert.equal(temps.created[0]!.released, 1);
  assert.equal(existsSync(temps.created[0]!.path), false);
  assert.equal(existsSync(temps.created[1]!.path), true);

  innerCtxs[1]!.emit({ type: 'exit', reason: 'eof' });
  assert.equal(temps.created[1]!.released, 1);
  assert.equal(existsSync(temps.created[1]!.path), false);
});

test('withAgyMcpLoading bypasses non-agy custom commands (e.g. fake-acp test harness)', async (t) => {
  const dir = makeDir(t);
  const temps = fakeTempFactory(join(dir, 'temps'));
  let seen: StartInput | undefined;
  const wrapped = withAgyMcpLoading(
    {
      title: 'Gemini',
      applies: { tools: 'restart', prompt: 'new-session', model: 'restart', options: 'restart' },
      open: () => ({
        async start(input) { seen = input; return 'sess_fake'; },
        send() {},
        async interrupt() {},
        answer() {},
        async stop() {},
      }),
    },
    temps.create,
  );
  const inst = wrapped.open({
    topicId: 't1',
    member: { id: 'm1', kind: 'agent', name: 'G', handle: 'g', adapter: 'agy', enabled: true, options: {} },
    emit() {},
    log() {},
  });
  const inputServers = [{ name: 'hostlet', url: 'http://127.0.0.1:4170/mcp/hostlet' }];
  await inst.start({ cwd: dir, opening: true, options: { command: 'node tests/fake-acp.ts' }, mcpServers: inputServers });
  assert.equal(temps.created.length, 0);
  assert.deepEqual(seen!.mcpServers, inputServers);
});

test('withAgyMcpLoading reports cached pending servers after the bounded readiness wait', async (t) => {
  const dir = makeDir(t);
  const realGemini = join(dir, 'account', '.gemini');
  const cache = join(realGemini, 'antigravity-cli', 'mcp');
  writeCachedTool(cache, 'stalled', 'old_tool', 'cached', Math.floor(Date.now() / 1000) - 120);
  const temps = fakeTempFactory(join(dir, 'temps'));
  let timeout: { pending: readonly string[]; cachedPending: readonly string[] } | undefined;
  const wrapped = withAgyMcpLoading({
    title: 'Gemini',
    applies: { tools: 'restart', prompt: 'new-session', model: 'restart', options: 'restart' },
    open: () => ({
      pid: 101,
      async start() { return 'sess_stalled'; },
      send() {},
      async interrupt() {},
      answer() {},
      async stop() {},
    }),
  }, temps.create, { readyTimeoutMs: 25, readyPollMs: 5, onReadyTimeout: (details) => { timeout = details; } });
  const inst = wrapped.open({
    topicId: 'top_stalled',
    member: { id: 'mem_1', kind: 'agent', name: 'Pollux', handle: 'pollux', adapter: 'agy', enabled: true, options: {} },
    emit() {},
    log() {},
  });
  await inst.start({
    cwd: dir,
    opening: true,
    options: {},
    env: { GEMINI_HOME: realGemini },
    mcpServers: [{ name: 'stalled', url: 'http://127.0.0.1:1/mcp/stalled' }],
  });
  assert.deepEqual(timeout, { pending: ['stalled'], cachedPending: ['stalled'] });
});

test('auditEagerBudget sums actual cached UTF-8 bytes across ACP and config eager tools', (t) => {
  const dir = makeDir(t);
  const cache = join(dir, 'mcp');
  writeCachedTool(cache, 'hostlet', 'host_invoke', 'x'.repeat(3000));
  writeCachedTool(cache, 'hostlet', 'topic_tree', 'y'.repeat(9000)); // lazy, must NOT be counted
  writeCachedTool(cache, 'plans', 'plan_set', 'z'.repeat(4000));
  const plan = planAgyMcpLoading(
    [
      { name: 'hostlet', url: 'http://127.0.0.1/mcp/hostlet', eager: ['host_invoke'] },
      { name: 'plans', url: 'http://127.0.0.1/mcp/plans', eager: true },
    ],
    new Map(),
    50_000,
  );
  const audit = auditEagerBudget(cache, plan, 6000);
  assert.equal(audit.exceedsWarn, true);
  assert.ok(audit.actualBytes > 7000 && audit.actualBytes < 8000, `got ${audit.actualBytes}`);
});

test('withAgyMcpLoading serializes concurrent startups sharing the same realGeminiDir', async (t) => {
  const dir = makeDir(t);
  const realGemini = join(dir, 'shared', '.gemini');
  const cache = join(realGemini, 'antigravity-cli', 'mcp');
  const temps = fakeTempFactory(join(dir, 'temps'));
  let active = 0;
  let maxConcurrent = 0;

  const inner: Adapter = {
    title: 'Gemini',
    applies: { tools: 'restart', prompt: 'new-session', model: 'restart', options: 'restart' },
    open: () => ({
      async start() {
        active++;
        maxConcurrent = Math.max(maxConcurrent, active);
        await new Promise((r) => setTimeout(r, 35));
        writeCachedTool(cache, 'hostlet', 'host_invoke', 'ok');
        active--;
        return 'sess_lock';
      },
      send() {},
      async interrupt() {},
      answer() {},
      async stop() {},
    }),
  };

  const wrapped = withAgyMcpLoading(inner, temps.create, { readyTimeoutMs: 200, readyPollMs: 10 });
  const openOne = (topicId: string) => wrapped.open({
    topicId,
    member: { id: 'm1', kind: 'agent', name: 'G', handle: 'g', adapter: 'agy', enabled: true, options: {} },
    emit() {},
    log() {},
  });
  const a = openOne('tA');
  const b = openOne('tB');
  const startInput: StartInput = {
    cwd: dir,
    opening: true,
    options: {},
    env: { GEMINI_HOME: realGemini },
    mcpServers: [{ name: 'hostlet', url: 'http://127.0.0.1/mcp/hostlet', eager: ['host_invoke'] } as AgyMcpServer],
  };
  await Promise.all([a.start(startInput), b.start(startInput)]);
  assert.equal(maxConcurrent, 1);
  await Promise.all([a.stop({ force: false }), b.stop({ force: false })]);
});

test('real host McpServer.eager declarations flow through withAgyMcpLoading and support bidirectional toggling and reload', async (t) => {
  const host = await testHost();
  const dir = makeDir(t);
  const unmount = host.host.runtime.get('tools').mount('mock-browser', {
    tools: () => [{ name: 'browser_navigate', description: 'navigate' }],
    async handle() { return { jsonrpc: '2.0', id: 1, result: { tools: [] } }; },
  });
  try {
    const member = host.members.save({ name: 'Gemini', handle: 'gemini', adapter: 'agy' });
    const topic = host.topics.create({ title: 'real host eager integration' });
    const post = async (path: string, body: Record<string, unknown>) => {
      const res = await fetch(`${host.host.url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200, await res.text());
    };

    await post('/api/mcp', { name: 'benchsite-mcp', target: 'https://bench.example/mcp', eagerTools: ['submit_kernel'] });
    await post('/api/mcp', { name: 'lazy-external', target: 'https://lazy.example/mcp' });

    const collectServers = async () => runSessionMcp(host.host.runtime, { topicId: topic.id, member });
    const servers = await collectServers();
    const byName = (name: string) => servers.find((s) => s.name === name);
    const hostletEager = byName('hostlet')?.eager;
    const plansEager = byName('plans')?.eager;
    assert.ok(Array.isArray(hostletEager) && hostletEager.includes('host_invoke'));
    assert.ok(Array.isArray(plansEager) && plansEager.includes('plan_set'));
    assert.equal(byName('mock-browser')?.eager, undefined);
    assert.deepEqual(byName('benchsite-mcp')?.eager, ['submit_kernel']);
    assert.equal(byName('lazy-external')?.eager, undefined);

    const realGemini = join(dir, 'account', '.gemini');
    const cache = join(realGemini, 'antigravity-cli', 'mcp');
    const temps = fakeTempFactory(join(dir, 'temps'));
    const seen: StartInput[] = [];
    const wrapped = withAgyMcpLoading(
      {
        title: 'Gemini',
        applies: { tools: 'restart', prompt: 'new-session', model: 'restart', options: 'restart' },
        open: () => ({
          pid: 20_000,
          async start(input) {
            seen.push(input);
            const cfg = JSON.parse(readFileSync(join(input.env!.GEMINI_HOME!, 'config', 'mcp_config.json'), 'utf8'));
            for (const name of Object.keys(cfg.mcpServers)) writeCachedTool(cache, name, 'ok', 'ok');
            return 'sess_real_host';
          },
          send() {},
          async interrupt() {},
          answer() {},
          async stop() {},
        }),
      },
      temps.create,
      { readyTimeoutMs: 100, readyPollMs: 10 },
    );

    const inst = wrapped.open({ topicId: topic.id, member, emit() {}, log() {} });
    await inst.start({ cwd: dir, opening: true, options: {}, env: { GEMINI_HOME: realGemini }, mcpServers: servers });
    assert.deepEqual(seen[0]!.mcpServers, []);
    const cfg1 = JSON.parse(readFileSync(join(seen[0]!.env!.GEMINI_HOME!, 'config', 'mcp_config.json'), 'utf8'));
    assert.equal(cfg1.mcpServers.hostlet.tools.host_invoke.eager, true);
    assert.equal(cfg1.mcpServers.plans.tools.plan_set.eager, true);
    assert.equal(cfg1.mcpServers['mock-browser'].tools, undefined);
    assert.deepEqual(cfg1.mcpServers['benchsite-mcp'].tools, { submit_kernel: { eager: true } });
    assert.equal(cfg1.mcpServers['lazy-external'].tools, undefined);
    await inst.stop({ force: false });

    // Bidirectional toggle: clear eagerTools -> Lazy, restore -> Eager again.
    await post('/api/mcp', { name: 'benchsite-mcp', eagerTools: [] });
    const afterClear = await collectServers();
    assert.equal(afterClear.find((s) => s.name === 'benchsite-mcp')?.eager, undefined);
    await post('/api/mcp', { name: 'benchsite-mcp', eagerTools: ['submit_kernel'] });
    const afterRestore = await collectServers();
    assert.deepEqual(afterRestore.find((s) => s.name === 'benchsite-mcp')?.eager, ['submit_kernel']);

    // Verify adapter-agy plugin metadata survives reload with icon intact.
    await host.host.runtime.reload('adapter-agy');
    const pluginsRes = await fetch(`${host.host.url}/api/plugins`);
    assert.equal(pluginsRes.status, 200);
    const plugins = (await pluginsRes.json()) as { name: string; icon?: string; state: string }[];
    const agyPlugin = plugins.find((p) => p.name === 'adapter-agy');
    assert.equal(agyPlugin?.state, 'started');
    assert.equal(agyPlugin?.icon, '/clients/agy.svg');
  } finally {
    unmount();
    await host.close();
  }
});
