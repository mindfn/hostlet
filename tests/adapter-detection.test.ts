import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import type { CollectionChange } from '../src/core/push.ts';
import { testHost, until } from './helpers.ts';

test('a member added for a built-in client is named after it by default, has a colour, and is shown with the client mark', async () => {
  const t = await testHost();
  const expected = { agy: 'Gemini', claude: 'Claude', codex: 'Codex', kimi: 'Kimi', opencode: 'opencode', echo: 'Echo' };
  const adapters = new Map(t.instances.adapters().map(({ name, adapter }) => [name, adapter]));
  const productMarks = { agy: '/clients/agy.svg', claude: '/clients/claude.svg', codex: '/clients/codex.svg', kimi: '/clients/kimi.svg', opencode: '/clients/opencode.svg' };
  const builtin = JSON.parse(readFileSync(new URL('../src/plugins/builtin.json', import.meta.url), 'utf8')) as { installed: { id: string }[] };
  assert.equal(builtin.installed.some((p) => p.id === 'adapter-devin' || p.id === 'adapter-echo'), false, 'Devin and Echo ship as external plugins');
  assert.equal(adapters.has('devin'), false, 'Devin is not bundled as a built-in adapter');
  for (const [id, icon] of Object.entries(productMarks)) {
    assert.equal(adapters.get(id)?.icon, icon, id);
    assert.ok(existsSync(new URL('../console' + icon, import.meta.url)), icon);
  }
  assert.equal(adapters.get('echo')?.icon, undefined, 'a client without a declared product mark keeps the initial avatar');
  for (const [id, name] of Object.entries(expected)) {
    const template = adapters.get(id)?.memberTemplate;
    assert.ok(template && typeof template.color === 'object', id);
    assert.equal('avatarPath' in template, false, `${id} brings no picture of its own`);
    assert.equal(template.name ?? adapters.get(id)?.title, name);
    assert.equal(template.options?.handoffAt, 0.85, id);
  }
  const draft = { ...adapters.get('echo')!.memberTemplate, adapter: 'echo', handle: 'echo' };
  const save = (body: object) => fetch(t.host.url + '/api/members', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const created = await save(draft);
  assert.equal(created.status, 200);
  const member = await created.json();
  const renamed = await save({ id: member.id, adapter: 'echo', handle: 'echo', name: 'Renamed' });
  assert.equal(renamed.status, 200);
  assert.deepEqual(t.members.get(member.id)?.color, draft.color);
  type Row = { id: string; icon?: string; avatarPath?: string };
  const rows = async () => new Map((await (await fetch(t.host.url + '/api/members')).json() as Row[]).map((row) => [row.id, row]));
  const codex = t.members.save({ name: 'Dex', adapter: 'codex' }), gone = t.members.save({ name: 'Gone', adapter: 'not-installed' });
  const listed = await rows();
  assert.deepEqual([listed.get(codex.id)?.icon, listed.get(codex.id)?.avatarPath], ['/clients/codex.svg', '/clients/codex.svg']);
  assert.equal(t.members.get(codex.id)?.avatarPath, undefined, 'only the rows given out name the mark');
  assert.equal((await fetch(t.host.url + '/clients/codex.svg')).status, 200);
  assert.equal((await (await fetch(t.host.url + '/api/members/' + codex.id)).json()).icon, '/clients/codex.svg');
  for (const id of [member.id, gone.id]) assert.equal('icon' in listed.get(id)! || 'avatarPath' in listed.get(id)!, false, 'a client without a mark, or one that is not there, leaves the initial');
  assert.doesNotMatch(readFileSync(join(t.home, 'members.json'), 'utf8'), /clients\/codex/, 'the mark is looked up, not stored with the member');
  await t.close();
});

test('client detection shares in-flight probes and lets topic drafts be read', { skip: process.platform === 'win32' }, async () => {
  const t = await testHost();
  const path = process.env.PATH;
  try {
    const { url } = t.host;
    const topic = t.topics.create({ title: 'draft during client detection' });
    t.topics.saveDraft(topic.id, 0, 'unsent draft');
    const bin = join(t.home, 'bin');
    mkdirSync(bin);
    const fixture = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    fixture('which', '[ -x "${0%/*}/$1" ]');
    fixture('agy', [
      'echo started >> "$0.started"',
      'while [ ! -f "$0.release" ]; do /bin/sleep 0.01; done',
      'printf "\\n  fixture-1  \\r\\nother line\\n"',
    ].join('\n'));
    fixture('codex', 'echo ignored-version; exit 1');
    fixture('kimi', 'echo warning >&2');
    fixture('opencode', 'echo partial-version; exec /bin/sleep 20');
    process.env.PATH = bin;

    let lists = 0;
    const echo = t.instances.adapters().find(({ name }) => name === 'echo')!.adapter;
    t.registerAdapter('list-observer', {
      ...echo,
      async detect() {
        lists++;
        return { installed: true };
      },
    });
    const listAdapters = async (fresh = false) => {
      const response = await fetch(`${url}/api/adapters${fresh ? '?fresh=true' : ''}`);
      assert.equal(response.status, 200);
      const adapters = await response.json() as { name: string; detected: unknown }[];
      return Object.fromEntries(adapters.map((adapter) => [adapter.name, adapter.detected]));
    };
    const readDraft = async () => {
      try {
        await until(() => lists === 1 && existsSync(join(bin, 'agy.started')), 'both listings to share one probe and the version process to start');
        const response = await fetch(`${url}/api/topics/${topic.id}/draft`);
        assert.equal(response.status, 200);
        assert.equal((await response.json()).text, 'unsent draft');
      } finally {
        // The version command can only succeed after the host has answered the draft request.
        writeFileSync(join(bin, 'agy.release'), '');
      }
    };
    const [detected, alsoDetected] = await Promise.all([listAdapters(), listAdapters(), readDraft()]);
    assert.deepEqual(alsoDetected, detected);
    assert.equal(lists, 1, 'concurrent cold reads share one host-level probe per adapter');
    assert.equal(readFileSync(join(bin, 'agy.started'), 'utf8'), 'started\n');
    assert.deepEqual(detected.agy, { installed: true, version: 'fixture-1' });
    assert.deepEqual(detected.claude, { installed: false, note: '没有找到 claude 命令' });
    assert.deepEqual(detected.codex, { installed: true });
    assert.deepEqual(detected.kimi, { installed: true });
    assert.deepEqual(detected.opencode, { installed: true });

    fixture('claude', 'echo new-install');
    fixture('opencode', 'echo fresh-version');
    const cached = await listAdapters();
    assert.deepEqual(cached.claude, { installed: false, note: '没有找到 claude 命令' }, 'warm read serves cached snapshot');
    assert.deepEqual(cached.opencode, { installed: true });
    assert.equal(lists, 1);

    const fresh = await listAdapters(true);
    assert.deepEqual(fresh.claude, { installed: true, version: 'new-install' });
    assert.deepEqual(fresh.opencode, { installed: true, version: 'fresh-version' });
    assert.equal(lists, 2);
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    await t.close();
  }
});

test('cold detection holds pushes until all initial probes settle, caches within TTL, and refreshes stale rows in the background', async (t) => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const h = await testHost();
  t.after(() => h.close());
  const echo = h.instances.adapters().find(({ name }) => name === 'echo')!.adapter;

  let fastCalls = 0;
  let slowCalls = 0;
  let slowGate = Promise.withResolvers<{ installed: boolean; version?: string }>();
  t.after(h.registerAdapter('fast-one', {
    ...echo,
    detect: async () => {
      fastCalls++;
      return { installed: true, version: 'f1' };
    },
  }));
  t.after(h.registerAdapter('slow-one', {
    ...echo,
    detect: () => {
      slowCalls++;
      return slowGate.promise;
    },
  }));

  type Row = { name: string; detected: { installed: boolean; version?: string; note?: string } };
  const pushes: CollectionChange<Row>[] = [];
  t.after(h.watchPush('adapters', (change) => pushes.push(change as CollectionChange<Row>)));

  const coldReq = fetch(`${h.host.url}/api/adapters`).then((r) => r.json() as Promise<Row[]>);
  await until(() => fastCalls === 1 && slowCalls === 1, 'both fast and slow cold probes started');
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(pushes.length, 0, 'must not push an incomplete adapter list while any cold probe is still running');

  slowGate.resolve({ installed: true, version: 's1' });
  const coldRows = await coldReq;
  assert.deepEqual(coldRows.find((r) => r.name === 'slow-one')?.detected, { installed: true, version: 's1' });
  await until(() => pushes.some((c) => c.op !== 'remove' && c.items.some((i) => i.name === 'slow-one' && i.detected.version === 's1')), 'complete ordered list pushed once all cold probes settle');
  const firstPush = pushes[0];
  assert.equal(firstPush.op, 'replace');
  assert.deepEqual(firstPush.items.map((r) => r.name), coldRows.map((r) => r.name), 'initial push preserves exact adapter registration order');
  assert.equal(slowCalls, 1);

  // Within 5m TTL: immediate cache hit, zero probes.
  now += 299_000;
  const warmRows = await (await fetch(`${h.host.url}/api/adapters`)).json() as Row[];
  assert.deepEqual(warmRows.find((r) => r.name === 'slow-one')?.detected, { installed: true, version: 's1' });
  assert.equal(slowCalls, 1);

  // After 5m TTL: stale read returns old snapshot immediately while refreshing in the background and pushing the diff.
  now += 2_000;
  slowGate = Promise.withResolvers();
  const staleRows = await (await fetch(`${h.host.url}/api/adapters`)).json() as Row[];
  assert.deepEqual(staleRows.find((r) => r.name === 'slow-one')?.detected, { installed: true, version: 's1' });
  assert.equal(slowCalls, 2, 'stale read starts one background refresh');

  slowGate.resolve({ installed: true, version: 's2' });
  await until(() => pushes.some((c) => c.op !== 'remove' && c.items.some((i) => i.name === 'slow-one' && i.detected.version === 's2')), 'background SWR pushes updated version');
  const afterSwr = await (await fetch(`${h.host.url}/api/adapters`)).json() as Row[];
  assert.deepEqual(afterSwr.find((r) => r.name === 'slow-one')?.detected, { installed: true, version: 's2' });
  assert.equal(slowCalls, 2);
});

test('fresh probe supersedes a pre-install in-flight probe and ignores its late result', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const echo = h.instances.adapters().find(({ name }) => name === 'echo')!.adapter;

  const gates: PromiseWithResolvers<{ installed: boolean; version?: string; note?: string }>[] = [];
  t.after(h.registerAdapter('install-race', {
    ...echo,
    detect: () => {
      const gate = Promise.withResolvers<{ installed: boolean; version?: string; note?: string }>();
      gates.push(gate);
      return gate.promise;
    },
  }));

  type Row = { name: string; detected: { installed: boolean; version?: string; note?: string } };
  const pushes: CollectionChange<Row>[] = [];
  t.after(h.watchPush('adapters', (change) => pushes.push(change as CollectionChange<Row>)));

  // Probe #1 starts before install finishes.
  const preInstall = fetch(`${h.host.url}/api/adapters`).then((r) => r.json() as Promise<Row[]>);
  await until(() => gates.length === 1, 'pre-install probe started');

  // Install completes while probe #1 is still running; fresh probe starts probe #2.
  const postInstall = fetch(`${h.host.url}/api/adapters?fresh=true`).then((r) => r.json() as Promise<Row[]>);
  await until(() => gates.length === 2, 'fresh probe starts a new detection instead of joining pre-install probe');
  gates[1].resolve({ installed: true, version: '2.0.0' });
  const freshRows = await postInstall;
  assert.deepEqual(freshRows.find((r) => r.name === 'install-race')?.detected, { installed: true, version: '2.0.0' });
  await until(() => pushes.some((c) => c.op !== 'remove' && c.items.some((i) => i.name === 'install-race' && i.detected.version === '2.0.0')), 'fresh install result pushed');
  const pushedCountAfterFresh = pushes.length;

  // Now the slow pre-install probe finally finishes with installed: false — it must NOT overwrite or push.
  gates[0].resolve({ installed: false, note: 'missing before install' });
  await preInstall;
  await new Promise((resolve) => setTimeout(resolve, 20));

  const laterRows = await (await fetch(`${h.host.url}/api/adapters`)).json() as Row[];
  assert.deepEqual(laterRows.find((r) => r.name === 'install-race')?.detected, { installed: true, version: '2.0.0' });
  assert.equal(gates.length, 2, 'later read uses the fresh cached snapshot');
  for (const change of pushes.slice(pushedCountAfterFresh)) {
    if (change.op === 'remove') continue;
    for (const item of change.items) {
      if (item.name === 'install-race') assert.equal(item.detected.installed, true, 'late pre-install probe must not push installed: false');
    }
  }
});

test('plugin reload and disabling an overriding plugin preserve snapshots without flashing installed: false, and unrelated plugins trigger zero probes', async (t) => {
  const h = await testHost();
  t.after(() => h.close());

  const calls: string[] = [];
  const nextGates = new Map<string, PromiseWithResolvers<{ installed: boolean; version: string }>[]>();
  const defaults = new Map<string, { installed: boolean; version: string }>([
    ['base', { installed: true, version: 'base-1' }],
    ['override', { installed: true, version: 'override-1' }],
  ]);
  const armGate = (who: string) => {
    const gate = Promise.withResolvers<{ installed: boolean; version: string }>();
    const list = nextGates.get(who) ?? [];
    list.push(gate);
    nextGates.set(who, list);
    return gate;
  };
  const server = createServer(async (req, res) => {
    const who = new URL(req.url!, 'http://127.0.0.1').searchParams.get('who') ?? '';
    calls.push(who);
    const gate = nextGates.get(who)?.shift();
    const body = gate ? await gate.promise : defaults.get(who)!;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };

  const makePlugin = (pluginId: string, who: string, title: string) => {
    const dir = join(h.home, pluginId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'plugin.yaml'), `pluginId: ${pluginId}\nversion: 0.1.0\nname: ${title}\nimplements: [adapter]\nruntime:\n  entrypoint: index.ts\n`);
    writeFileSync(join(dir, 'index.ts'), `
      export default function () {
        return {
          name: ${JSON.stringify(pluginId)},
          title: ${JSON.stringify(title)},
          start(ctx) {
            ctx.implement('adapter', {
              name: 'stacked',
              adapter: {
                title: ${JSON.stringify(title)},
                detect: () => fetch('http://127.0.0.1:${port}/detect?who=${who}').then((r) => r.json()),
                open() { throw new Error('unused'); },
              },
            });
          },
        };
      }
    `);
    return dir;
  };

  const baseDir = makePlugin('adapter-stack-base', 'base', 'Stacked Base');
  const overrideDir = makePlugin('adapter-stack-override', 'override', 'Stacked Override');
  const entry = h.host.runtime.get('entry');

  type Row = { name: string; title: string; detected: { installed: boolean; version?: string } };
  const pushes: CollectionChange<Row>[] = [];
  t.after(h.watchPush('adapters', (change) => pushes.push(change as CollectionChange<Row>)));

  await entry.invoke('host.plugin_install', { source: { kind: 'local-directory', path: baseDir } });
  await until(() => pushes.some((c) => c.op !== 'remove' && c.items.some((i) => i.name === 'stacked' && i.detected.version === 'base-1')), 'base installed and probed');

  await entry.invoke('host.plugin_install', { source: { kind: 'local-directory', path: overrideDir } });
  await until(() => pushes.some((c) => c.op !== 'remove' && c.items.some((i) => i.name === 'stacked' && i.detected.version === 'override-1')), 'override installed and probed');
  pushes.length = 0;
  calls.length = 0;

  // Unrelated plugin.changed triggers zero adapter probes.
  h.host.runtime.emit('plugin.changed', { name: 'plans', kind: 'reloaded' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(calls, [], 'unrelated plugin.changed must not probe adapters');

  // Reloading the active adapter plugin keeps the old snapshot while re-probing (never pushes installed: false).
  const reloadGate = armGate('override');
  await entry.invoke('host.plugin_reload', { name: 'adapter-stack-override' });
  await until(() => calls.length === 1 && calls[0] === 'override', 'reload triggers background re-probe');
  for (const change of pushes) {
    assert.equal(change.op === 'remove' && change.ids.includes('stacked'), false, 'reload must not remove stacked');
    if (change.op !== 'remove') {
      for (const item of change.items) {
        if (item.name === 'stacked') assert.equal(item.detected.installed, true, 'reload must not flash installed: false');
      }
    }
  }
  reloadGate.resolve({ installed: true, version: 'override-2' });
  await until(() => pushes.some((c) => c.op !== 'remove' && c.items.some((i) => i.name === 'stacked' && i.detected.version === 'override-2')), 'reload pushes new version');

  // Disabling the overriding plugin exposes the underlying adapter without flashing installed: false, and re-probes it.
  pushes.length = 0;
  calls.length = 0;
  const baseGate = armGate('base');
  await entry.invoke('host.plugin_switch', { name: 'adapter-stack-override', action: 'disable' });
  await until(() => calls.length === 1 && calls[0] === 'base', 'disabling override re-probes exposed underlying adapter');
  for (const change of pushes) {
    assert.equal(change.op === 'remove' && change.ids.includes('stacked'), false, 'disabling override must not remove stacked');
    if (change.op !== 'remove') {
      for (const item of change.items) {
        if (item.name === 'stacked') assert.equal(item.detected.installed, true, 'underlying adapter must stay installed: true while re-probing');
      }
    }
  }
  baseGate.resolve({ installed: true, version: 'base-2' });
  await until(() => pushes.some((c) => c.op !== 'remove' && c.items.some((i) => i.name === 'stacked' && i.detected.version === 'base-2')), 'underlying adapter fresh probe pushed');
  const afterDisable = await (await fetch(`${h.host.url}/api/adapters`)).json() as Row[];
  assert.deepEqual(afterDisable.find((r) => r.name === 'stacked')?.detected, { installed: true, version: 'base-2' });

  // Disabling the last remaining adapter plugin removes it cleanly.
  pushes.length = 0;
  await entry.invoke('host.plugin_switch', { name: 'adapter-stack-base', action: 'disable' });
  await until(() => pushes.some((c) => c.op === 'remove' && c.ids.includes('stacked')), 'removing last adapter pushes remove');

  // Re-enabling a plugin whose cold probe fails exposes the failed row, and disabling it again cleans up the failure record.
  const failDir = join(h.home, 'adapter-cold-fail');
  mkdirSync(failDir, { recursive: true });
  writeFileSync(join(failDir, 'plugin.yaml'), 'pluginId: adapter-cold-fail\nversion: 0.1.0\nname: Cold Fail\nimplements: [adapter]\nruntime:\n  entrypoint: index.ts\n');
  writeFileSync(join(failDir, 'index.ts'), `
    export default function () {
      return {
        name: 'adapter-cold-fail',
        title: 'Cold Fail',
        start(ctx) {
          ctx.implement('adapter', {
            name: 'cold-fail',
            adapter: {
              title: 'Cold Fail',
              detect: async () => { throw new Error('cold-fail-boom'); },
              open() { throw new Error('unused'); },
            },
          });
        },
      };
    }
  `);
  pushes.length = 0;
  await entry.invoke('host.plugin_install', { source: { kind: 'local-directory', path: failDir } });
  await until(() => pushes.some((c) => c.op !== 'remove' && c.items.some((i) => i.name === 'cold-fail' && !i.detected.installed)), 'cold failing plugin pushes error row');
  pushes.length = 0;
  await entry.invoke('host.plugin_switch', { name: 'adapter-cold-fail', action: 'disable' });
  await until(() => pushes.some((c) => c.op === 'remove' && c.ids.includes('cold-fail')), 'disabling cold-failing plugin removes its row cleanly');
});

test('detect errors preserve the previous snapshot and never cache cold failures', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const echo = h.instances.adapters().find(({ name }) => name === 'echo')!.adapter;

  let mode: 'throw-cold' | 'ok' | 'throw-later' = 'throw-cold';
  let calls = 0;
  t.after(h.registerAdapter('flaky-detect', {
    ...echo,
    detect: async () => {
      calls++;
      if (mode === 'throw-cold') throw new Error('transient cold failure');
      if (mode === 'throw-later') throw new Error('transient refresh failure');
      return { installed: true, version: '1.0.0' };
    },
  }));

  type Row = { name: string; detected: { installed: boolean; version?: string; note?: string } };
  const readFlaky = async (fresh = false) =>
    ((await (await fetch(`${h.host.url}/api/adapters${fresh ? '?fresh=true' : ''}`)).json()) as Row[])
      .find((r) => r.name === 'flaky-detect')!.detected;

  const cold = await readFlaky();
  assert.equal(cold.installed, false);
  assert.match(cold.note ?? '', /transient cold failure/);
  assert.equal(calls, 1);

  // Cold failure was NOT cached for 5m: next ordinary read tries again and succeeds.
  mode = 'ok';
  const recovered = await readFlaky();
  assert.deepEqual(recovered, { installed: true, version: '1.0.0' });
  assert.equal(calls, 2);

  // Once a good snapshot exists, a throwing refresh preserves the previous snapshot.
  mode = 'throw-later';
  const preserved = await readFlaky(true);
  assert.deepEqual(preserved, { installed: true, version: '1.0.0' });
  assert.equal(calls, 3);
  const stillCached = await readFlaky();
  assert.deepEqual(stillCached, { installed: true, version: '1.0.0' });
  assert.equal(calls, 3, 'previous valid snapshot remains cached after transient error');

  // Hung detect() hits the unified 10s timeout without blocking callers forever, and also preserves prior snapshot.
  let hungMode: 'ok' | 'hang' = 'hang';
  t.after(h.registerAdapter('hung-detect', {
    ...echo,
    detect: () => hungMode === 'ok'
      ? Promise.resolve({ installed: true, version: '3.0.0' })
      : new Promise(() => {}),
  }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const timedOut = h.instances.detect('hung-detect');
    t.mock.timers.tick(10_000);
    const coldTimeout = await timedOut;
    assert.equal(coldTimeout.installed, false);
    assert.match(coldTimeout.note ?? '', /检测超时/);

    // Cold timeout was not cached: once healthy it succeeds, and a later hang preserves the good snapshot.
    hungMode = 'ok';
    assert.deepEqual(await h.instances.detect('hung-detect'), { installed: true, version: '3.0.0' });
    hungMode = 'hang';
    const refreshTimeout = h.instances.detect('hung-detect', { fresh: true });
    t.mock.timers.tick(10_000);
    assert.deepEqual(await refreshTimeout, { installed: true, version: '3.0.0' });
  } finally {
    t.mock.timers.reset();
  }
});
