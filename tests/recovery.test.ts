import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect, type AddressInfo, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { fileURLToPath } from 'node:url';
import type { Notice } from '../src/core/notices.ts';
import type { InstanceContext, Member, Message, TurnInput } from '../src/core/types.ts';
import { readJson, writeJson } from '../src/core/util.ts';
import { startHost } from '../src/main.ts';
import { echoAdapter } from './fixtures/echo-adapter.ts';
import { readPluginPackage } from '../src/core/plugins/plugin-manifest.ts';
import { recoveryPlugin } from '../src/plugins/recovery/index.ts';
import { networkReachable, parseEndpoints } from '../src/plugins/recovery/probe.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import { testDirectory, testHost, until } from './helpers.ts';

// Exercise the process/home precedence without sending requests through the developer's real proxy.
const proxyVars = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'];
for (const name of proxyVars) delete process.env[name];

async function listen(t: TestContext, server: Server): Promise<number> {
  const connections = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of connections) socket.destroy();
    const closed = once(server, 'close');
    server.close();
    await closed;
  });
  return (server.address() as AddressInfo).port;
}
const probe = (urls: string[], homeEnv: Record<string, string> = {}, timeoutMs = 500) =>
  networkReachable({ endpoints: parseEndpoints(urls), timeoutMs, homeEnv, signal: new AbortController().signal });

test('probes use HTTP and authenticated HTTPS CONNECT, and NO_PROXY selects a direct HEAD', async (t) => {
  const certificate = readFileSync(new URL('./fixtures/recovery/tls-cert.pem', import.meta.url), 'utf8');
  const key = readFileSync(new URL('./fixtures/recovery/tls-key.pem', import.meta.url), 'utf8');
  const originalTrust = getCACertificates('default');
  setDefaultCACertificates([...originalTrust, certificate]);
  t.after(() => setDefaultCACertificates(originalTrust));
  const requests: unknown[][] = [], tunnels: unknown[][] = [], targets: unknown[][] = [];
  const tlsPort = await listen(t, createHttpsServer({ cert: certificate, key }, (req, res) => {
    targets.push([req.method, req.url, req.headers['proxy-authorization']]);
    res.writeHead(503).end();
  }));
  const directPort = await listen(t, createServer((req, res) => {
    targets.push([req.method, req.url]);
    res.writeHead(302, { Location: '/must-not-follow' }).end();
  }));
  const proxyServer = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.host, req.headers['proxy-authorization'], req.headers.authorization]);
    res.writeHead(401).end();
  });
  proxyServer.on('connect', (req, socket, head) => {
    tunnels.push([req.url, req.headers['proxy-authorization'], req.headers.authorization]);
    if (req.url!.startsWith('reject.test:')) {
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const target = connect(tlsPort, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
      if (head.length) target.write(head);
      socket.pipe(target).pipe(socket);
    });
    target.on('error', () => socket.destroy());
    socket.on('error', () => target.destroy());
    socket.on('close', () => target.destroy());
  });
  const proxyPort = await listen(t, proxyServer);
  const env = { HTTP_PROXY: 'http://test%40proxy:pass@127.0.0.1:' + proxyPort, HTTPS_PROXY: 'http://tls:secret@127.0.0.1:' + proxyPort };
  const expected = (value: string) => 'Basic ' + Buffer.from(value).toString('base64');
  assert.equal(await probe(['http://outside.test/availability?q=1#fragment'], env), true);
  assert.deepEqual(requests, [['HEAD', 'http://outside.test/availability?q=1', 'outside.test', expected('test@proxy:pass'), undefined]]);
  assert.equal(await probe(['https://probe.test:' + tlsPort + '/ready'], env), true);
  assert.deepEqual(tunnels, [['probe.test:' + tlsPort, expected('tls:secret'), undefined]]);
  assert.deepEqual(targets, [['HEAD', '/ready', undefined]]);
  assert.equal(await probe(['https://reject.test/'], env), false, 'a rejected CONNECT is a transport failure');
  assert.equal(await probe(['https://untrusted.test:' + tlsPort + '/'], env), false, 'TLS still verifies the origin name');
  assert.equal(targets.length, 1);

  const direct = 'http://127.0.0.1:' + directPort + '/direct';
  assert.equal(await probe([direct], { ...env, NO_PROXY: '127.0.0.1:' + directPort }), true);
  assert.deepEqual(targets.at(-1), ['HEAD', '/direct'], 'redirect responses count without navigating');
  assert.equal(await probe([direct], { ...env, NO_PROXY: '127.0.0.1:' + proxyPort }), true);
  assert.equal(requests.length, 2, 'a rule for a different port does not bypass the proxy');

  process.env.http_proxy = env.HTTP_PROXY;
  process.env.no_proxy = '*';
  try {
    assert.equal(await probe([direct], { HTTP_PROXY: 'invalid', NO_PROXY: '' }), true);
    assert.equal(requests.length, 2);
    assert.equal(targets.length, 3, 'the process environment wins over the home environment');
  } finally {
    delete process.env.http_proxy;
    delete process.env.no_proxy;
  }
});

test('probes stop slow sources on the first HTTP response and time out when all fail', async (t) => {
  let abandoned = 0;
  const contacted = Promise.withResolvers<void>();
  const slow = await listen(t, createServer((req, res) => {
    res.once('close', () => abandoned++);
    contacted.resolve();
  }));
  const good = await listen(t, createServer(async (_req, res) => {
    await contacted.promise;
    res.writeHead(404).end();
  }));
  const source = 'http://127.0.0.1:' + slow;
  assert.equal(await probe([source, 'http://127.0.0.1:' + good]), true);
  await until(() => abandoned === 1, 'the losing socket to close');
  assert.equal(await probe([source], {}, 60), false);
  await until(() => abandoned === 2, 'the timed-out socket to close');
  assert.equal(await probe(['file:///etc/passwd', 'bad']), false);
});

type Host = Awaited<ReturnType<typeof testHost>>;
type Call = { topicId: string; input: TurnInput; emit: InstanceContext['emit'] };
type Status = { outage: boolean; lastProbeAt: number | null; nextProbeAt: number | null; items: { replyId: string; turnId: string }[]; cooldowns: { replyId: string; turnId: string; retryAt?: number }[] };
const owner = { kind: 'member', id: 'owner' } as const;
const failKey = (id: string) => 'recovery.fail:' + id;
const manifestDir = fileURLToPath(new URL('../src/plugins/recovery', import.meta.url));
const api = async <T>(host: Host, method: string, path: string, body?: Record<string, unknown>): Promise<T> => {
  const response = await fetch(host.host.url + path, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json() as Promise<T>;
};
const status = (t: Host) => api<Status>(t, 'GET', '/api/recovery');
const pendingFile = (t: Host) => join(t.home, 'plugins', 'recovery', 'pending.json');
const notice = (t: Host, key: string): Notice | undefined => t.host.runtime.get('notices').list().find((item) => item.key === key);
const memberNotice = (t: Host, memberId: string): Notice | undefined =>
  t.host.runtime.get('notices').list().find((item) => item.group === 'member-health:' + memberId);
const finish = ({ input, emit }: Call, outcome: 'failed' | 'canceled' | 'completed') => {
  emit({ type: 'text', turn: input.turnId, delta: 'partial reply' });
  emit({ type: 'turn_end', turn: input.turnId, outcome, ...(outcome === 'failed' ? { error: 'network timeout', failure: 'network' } : {}) });
};
function controlled(calls: Call[]): Plugin {
  return {
    name: 'recovery-test-adapter',
    start(ctx) {
      ctx.implement('adapter', { name: 'recovery-test', adapter: {
        ...echoAdapter, append: false,
        open(ctx) {
          return { ...echoAdapter.open(ctx), send(input) { calls.push({ topicId: ctx.topicId, input, emit: ctx.emit }); } };
        },
      } });
    },
  };
}
async function fixture(options: NonNullable<Parameters<typeof recoveryPlugin>[2]>, home = testDirectory('recovery-fixture-')) {
  const calls: Call[] = [];
  writeJson(join(home, 'settings.json'), { 'plugins.disabled': ['recovery'] });
  const t = await testHost(home, [controlled(calls)]);
  await t.host.runtime.unload('recovery');
  const { manifest } = readPluginPackage(manifestDir);
  await t.host.runtime.load(recoveryPlugin(t.host.home, {
    id: 'recovery', dir: manifestDir, manifest,
    config: {
      get: (key) => t.config.get(`plugin:recovery`, key, { owner: 'recovery' }),
      all: () => t.config.all('plugin:recovery', { owner: 'recovery' }) as never,
      set: (key, value) => t.config.set('plugin:recovery', key, value, { owner: 'recovery' }),
      declare: (fields) => t.config.declare({ scope: 'plugin:recovery', owner: 'recovery', fields }),
      applyOperation: async () => ({ saved: true as const, scope: 'plugin:recovery' }),
    },
    secrets: { get: (key) => t.config.get(`plugin:recovery`, key, { owner: 'recovery', includeSecret: true }) },
    topic: () => { throw new Error('unused'); },
    reload: () => {},
  }, options));
  assert.equal(t.host.runtime.list().find((plugin) => plugin.name === 'recovery')?.state, 'started');
  return { t, calls };
}

async function reply(t: Host, calls: Call[], topicId: string, member: Member, outcome: 'failed' | 'canceled', visibility?: Message['visibility']) {
  const start = calls.length;
  t.a2a.send({ topicId, from: owner, targets: [member.id], content: 'original request', visibility });
  await until(() => calls.length > start, 'the turn to reach the client');
  const { messageId, turnId } = t.a2a.live(topicId)[0]!;
  finish(calls[start]!, outcome);
  return { messageId, turnId };
}

test('plans observe the exact attempt waiting for network recovery and leave unclassified failures for manual handling', async (ctx) => {
  let reachable = false;
  const { t, calls } = await fixture({ probe: async () => reachable, backoffMs: [10_000] });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const home = t.topics.create({ title: 'Work' });
  const source = t.messages.publish({ topicId: home.id, from: owner, content: 'Run the assigned task' });
  type PlanView = { id: string; activity?: { kind: string; reason: string; detail?: string } };
  async function start(title: string) {
    const { id } = await api<PlanView>(t, 'POST', '/api/topics/' + home.id + '/plans', { title, message: source.id });
    await api(t, 'POST', '/api/plans/' + id + '/start', { topic: home.id, member: ann.id });
    return id;
  }
  const plan = async (id: string) => (await api<PlanView[]>(t, 'GET', '/api/plans')).find((item) => item.id === id)!;
  const first = await start('Automatic recovery');
  await until(() => calls.length === 1, 'the plan to reach its member');
  finish(calls[0]!, 'failed');
  await until(() => !!notice(t, 'recovery.outage'), 'the network outage to be confirmed');
  assert.deepEqual((await plan(first)).activity, { kind: 'recovering', reason: 'recovery' });
  assert.equal(notice(t, 'plans.item:' + first), undefined);
  reachable = true;
  await api(t, 'POST', '/api/recovery/probe');
  await until(() => calls.length === 2, 'the same attempt to be retried');
  assert.equal((await plan(first)).activity?.kind, 'advancing');
  finish(calls[1]!, 'completed');
  await until(() => t.a2a.live(home.id).length === 0, 'the retry to finish');
  assert.equal(notice(t, 'plans.item:' + first), undefined);
  const second = await start('Provider quota');
  await until(() => calls.length === 3, 'the second assignment to reach the same member');
  const { emit, input } = calls[2]!;
  const secondReplyId = t.a2a.live(home.id)[0]!.messageId;
  emit({ type: 'turn_end', turn: input.turnId, outcome: 'failed', error: 'provider quota exceeded' });
  await until(() => !!notice(t, 'plans.item:' + second), 'the unclassified failure to appear as blocked');
  assert.deepEqual((await plan(second)).activity, { kind: 'blocked', reason: 'failure', detail: 'provider quota exceeded' });
  assert.equal((await plan(first)).activity, undefined, 'the recovered assignment remains in progress after its acknowledgment');
  assert.match(notice(t, 'plans.item:' + second)!.text, /Provider quota/);
  const failCard = notice(t, failKey(secondReplyId));
  assert.ok(failCard, 'the unclassified failure also notifies the inbox');
  assert.equal(failCard.open, 'chat-' + home.id + '/' + secondReplyId);
  assert.deepEqual(failCard.actions?.[0]?.body, { turnId: input.turnId });
  assert.equal(t.host.runtime.get('recovery').waiting(secondReplyId, input.turnId), false);
});

test('one reachable probe retries lightweight network failures on their original replies without an inbox alert', async (ctx) => {
  const checked = Promise.withResolvers<boolean>();
  const signals: AbortSignal[] = [];
  const { t, calls } = await fixture({ probe({ signal }) { signals.push(signal); return checked.promise; } });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const a = t.topics.create({ title: 'A' }), b = t.topics.create({ title: 'B' });
  const first = await reply(t, calls, a.id, ann, 'failed');
  const second = await reply(t, calls, b.id, ann, 'failed');
  const credential = { member: ann, topicId: a.id };
  const entry = t.host.runtime.get('entry');
  assert.deepEqual(await entry.invoke('recovery.status', {}, credential), { outage: false, lastProbeAt: null, nextProbeAt: null, items: [], cooldowns: [] });
  await assert.rejects(entry.invoke('recovery.probe', {}, credential), { status: 403 });
  const checking = entry.invoke('recovery.probe', {}) as Promise<{ reachable: boolean }>;
  assert.equal(signals.length, 1);
  assert.equal(notice(t, failKey(first.messageId)), undefined);
  checked.resolve(true);
  assert.equal((await checking).reachable, true);
  await until(() => calls.length === 4, 'both retries to start in their original replies');
  assert.deepEqual((await status(t)).items, []);
  assert.equal(signals.length, 1);
  assert.equal(notice(t, 'recovery.outage'), undefined);
  assert.equal(notice(t, failKey(second.messageId)), undefined);
  assert.equal(t.a2a.live(a.id)[0]?.messageId, first.messageId);
  assert.equal(t.a2a.live(b.id)[0]?.messageId, second.messageId);
  finish(calls[2]!, 'failed');
  finish(calls[3]!, 'completed');
  const canceled = await reply(t, calls, a.id, ann, 'canceled');
  const hidden = await reply(t, calls, a.id, ann, 'failed', [ann.id]);
  assert.equal(notice(t, failKey(canceled.messageId)), undefined);
  assert.equal(notice(t, failKey(hidden.messageId)), undefined);
  assert.equal(signals.length, 1);
  assert.equal(t.messages.get(first.messageId)?.terminal?.status, 'failed');
});

test('a confirmed outage polls and retries each reply once across staggered member groups', async () => {
  let reachable = false, checks = 0;
  const staggerMs = 45;
  const { t, calls } = await fixture({ probe: async () => { checks++; return reachable; }, backoffMs: [100, 120], staggerMs });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const a = t.topics.create({ title: 'Group A' }), b = t.topics.create({ title: 'Group B' });
  const first = await reply(t, calls, a.id, ann, 'failed');
  const second = await reply(t, calls, a.id, ann, 'failed');
  const third = await reply(t, calls, b.id, ann, 'failed');
  const card = notice(t, 'recovery.outage')!;
  assert.equal(t.host.runtime.get('notices').list().filter((item) => item.key?.startsWith('recovery.')).length, 1);
  assert.match(card.text, /3 条回复/);
  assert.ok(card.text.includes('#chat-' + a.id + '/' + first.messageId));
  assert.deepEqual(card.actions?.map((action) => action.path), ['/api/recovery/probe', '/api/recovery/retry-all', '/api/recovery/cancel']);
  assert.deepEqual((await status(t)).items.map((item) => item.replyId), [first.messageId, second.messageId, third.messageId]);
  const starts: { id: string; at: number }[] = [];
  const unwatch = t.watchPush('turn.started', (event) => {
    const { turn } = event as { turn: { messageId: string } };
    starts.push({ id: turn.messageId, at: Date.now() });
  });
  await until(() => checks >= 2, 'the scheduled check while offline to run');
  reachable = true;
  await until(() => calls.length === 5, 'the second group to retry while the first is still busy');
  assert.deepEqual(starts.map(({ id }) => id), [first.messageId, third.messageId]);
  assert.ok(starts[1]!.at - starts[0]!.at >= staggerMs - 1);
  assert.equal(t.a2a.queuedRetries(a.id, owner.id)[0]?.replyId, second.messageId);
  assert.deepEqual((await status(t)).items, []);
  assert.equal(notice(t, 'recovery.outage'), undefined);
  const countAtRecovery = checks;

  finish(calls[3]!, 'failed');
  await until(() => calls.length === 6, 'the queued second reply to start');
  assert.equal(t.a2a.live(a.id)[0]?.messageId, second.messageId);
  assert.equal(notice(t, failKey(first.messageId)), undefined);
  assert.equal(checks, countAtRecovery, 'the exhausted attempt retains manual retry in its original reply');
  finish(calls[4]!, 'completed');
  finish(calls[5]!, 'completed');
  assert.deepEqual(readJson<{ retryCounts: object }>(pendingFile(t), { retryCounts: {} }).retryCounts, { [first.messageId]: 1 });
  unwatch();
  await t.close();
});

test('an outage survives restart, supports cancel and retry-all, and aborts in-flight probes', async () => {
  const { t, calls } = await fixture({ probe: async () => false, backoffMs: [60_000] });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Persisted failures' });
  const first = await reply(t, calls, topic.id, ann, 'failed');
  assert.equal((await status(t)).outage, true);
  const disk = readFileSync(pendingFile(t), 'utf8');
  await t.close(true);

  // Exercise the real built-in while checking the same data directory without mutating its pending file.
  writeJson(join(t.home, 'settings.json'), {});
  const checked = await startHost(['--home', t.home, '--check'], [controlled([])]);
  assert.deepEqual(checked.problems, []);
  await checked.stop();
  assert.equal(readFileSync(pendingFile(t), 'utf8'), disk);

  const gate = Promise.withResolvers<boolean>();
  const seen: AbortSignal[] = [];
  let offline = false;
  const { t: back, calls: after } = await fixture({ probe({ signal }) { seen.push(signal); return offline ? Promise.resolve(false) : gate.promise; }, backoffMs: [60_000] }, t.home);
  assert.deepEqual((await status(back)).items.map(({ replyId }) => replyId), [first.messageId]);
  assert.ok(notice(back, 'recovery.outage'));
  const pendingProbe = api<{ reachable: boolean | null }>(back, 'POST', '/api/recovery/probe');
  await until(() => seen.length === 1, 'manual probe to start');
  await api(back, 'POST', '/api/recovery/cancel');
  assert.equal(seen[0]!.aborted, true);
  gate.resolve(false);
  assert.equal((await pendingProbe).reachable, null);
  assert.equal(notice(back, 'recovery.outage'), undefined);
  assert.ok(notice(back, failKey(first.messageId)));
  assert.deepEqual((await status(back)).items, []);

  offline = true;
  const second = await reply(back, after, topic.id, ann, 'failed');
  assert.equal((await status(back)).outage, true);
  back.a2a.hold(true);
  await api(back, 'POST', '/api/recovery/retry-all');
  assert.equal(after.length, 1);
  assert.equal(notice(back, failKey(second.messageId)), undefined, 'a restart hold queues the retry instead of sending it back to the inbox');
  assert.deepEqual(back.a2a.queuedRetries(topic.id, owner.id).map(({ replyId }) => replyId), [second.messageId]);
  assert.deepEqual(readJson<{ retryCounts: object }>(pendingFile(back), { retryCounts: {} }).retryCounts, { [second.messageId]: 1 });
  back.a2a.hold(false);
  await until(() => after.length === 2, 'the held recovery retry to start when the hold lifts');
  assert.equal(back.a2a.live(topic.id)[0]?.messageId, second.messageId);
  finish(after[1]!, 'completed');

  const third = await reply(back, after, topic.id, ann, 'failed');
  assert.equal((await status(back)).outage, true);
  await api(back, 'POST', '/api/recovery/retry-all');
  await until(() => after.length === 4, 'manual retry-all to dispatch without a positive probe');
  assert.equal(back.a2a.live(topic.id)[0]?.messageId, third.messageId);
  assert.equal(notice(back, 'recovery.outage'), undefined);
  finish(after[3]!, 'completed');
  await back.close();
});

test('a recovery probe notifies connected consoles when the last probe time changes', async (test) => {
  const port = await listen(test, createServer((_req, res) => res.writeHead(204).end()));
  const t = await testHost();
  const controller = new AbortController();
  test.after(async () => {
    controller.abort();
    await t.close();
  });
  await api(t, 'PUT', '/api/config', {
    scope: 'plugin:recovery', updates: { endpoints: JSON.stringify(['http://127.0.0.1:' + port + '/health']) },
  });
  assert.equal((await status(t)).lastProbeAt, null);

  const { url, runtime } = t.host;
  const response = await fetch(url + '/api/events', {
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]),
  });
  assert.ok(response.ok);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  const probe = await api<Status & { reachable: boolean }>(t, 'POST', '/api/recovery/probe');
  assert.equal(probe.reachable, true);
  assert.ok(probe.lastProbeAt);
  runtime.get('push').send('test.barrier', null);

  let frames = '';
  while (!frames.includes('event: test.barrier\ndata: null\n\n')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    frames += chunk.value;
  }
  assert.equal(frames.match(/^event: recovery\.changed\ndata: \{\}\n\n/gm)?.length ?? 0, 1);
  assert.equal((await status(t)).lastProbeAt, probe.lastProbeAt);
});

test('the bundled configuration reload replaces endpoints and turns pending alerts back into individual cards', async (test) => {
  const calls: Call[] = [];
  let reachable = false, visits = 0;
  const port = await listen(test, createServer((req, res) => {
    visits++;
    assert.equal(req.method, 'HEAD');
    if (reachable) res.writeHead(503).end();
    else req.socket.destroy();
  }));
  const t = await testHost(undefined, [controlled(calls)]);
  const read = async () => (await api<{ groups: { fields: { key: string; value: unknown }[] }[] }>(t, 'GET', '/api/config?scope=plugin:recovery')).groups[0]!;
  const save = (updates: Record<string, string>) => api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates });
  assert.deepEqual((await read()).fields.map(({ key }) => key), ['autoRetry', 'endpoints', 'probeTimeoutSeconds', 'maxAutoRetries', 'maxWaitMinutes']);
  assert.equal(existsSync(pendingFile(t)), false);
  await save({ endpoints: JSON.stringify(['http://127.0.0.1:' + port + '/health']), probeTimeoutSeconds: '1' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Reload' });
  const failed = await reply(t, calls, topic.id, ann, 'failed');
  await until(() => !!notice(t, 'recovery.outage'), 'the configured source to fail');
  assert.equal(visits, 1);

  await save({ autoRetry: 'false' });
  assert.ok(notice(t, failKey(failed.messageId)));
  assert.equal(notice(t, 'recovery.outage'), undefined);
  assert.deepEqual((await status(t)).items, []);
  const next = await reply(t, calls, topic.id, ann, 'failed');
  assert.equal(notice(t, failKey(next.messageId)), undefined);
  assert.equal(t.messages.get(next.messageId)?.terminal?.status, 'failed');
  assert.equal(visits, 1);

  await save({ autoRetry: 'true', endpoints: '[]' });
  assert.equal((await api<{ reachable: boolean | null }>(t, 'POST', '/api/recovery/probe')).reachable, null);
  reachable = true;
  await save({ endpoints: JSON.stringify(['http://127.0.0.1:' + port + '/new']) });
  assert.equal((await api<{ reachable: boolean }>(t, 'POST', '/api/recovery/probe')).reachable, true);
  assert.equal(visits, 2);
  await t.close();
});

test('unclassified failures alert the inbox without probing and clear on retry, queue, delete, archive, roster or disable', async (ctx) => {
  let probes = 0;
  const { t, calls } = await fixture({ probe: async () => { probes++; return false; }, backoffMs: [10_000] });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Unclassified' });

  const startTurn = async (topicId: string, member: Member, visibility?: Message['visibility']) => {
    const start = calls.length;
    t.a2a.send({ topicId, from: owner, targets: [member.id], content: 'please do this', visibility });
    await until(() => calls.length > start, 'the turn to reach the client');
    const live = t.a2a.live(topicId).find((item) => item.memberId === member.id)!;
    return { call: calls[start]!, messageId: live.messageId, turnId: live.turnId };
  };

  // 1. An explicit unclassified failure -> inbox notice with jump + retry, no probe.
  const emptyTurn = await startTurn(topic.id, ann);
  emptyTurn.call.emit({ type: 'turn_end', turn: emptyTurn.turnId, outcome: 'failed', error: 'client stopped' });
  const emptyCard = notice(t, failKey(emptyTurn.messageId));
  assert.ok(emptyCard);
  assert.deepEqual(emptyCard.from, { kind: 'member', id: ann.id });
  assert.equal(emptyCard.open, 'chat-' + topic.id + '/' + emptyTurn.messageId);
  assert.match(emptyCard.text, /client stopped/);
  assert.equal(emptyCard.actions?.length, 1);
  assert.equal(emptyCard.actions![0]!.method, 'POST');
  assert.equal(emptyCard.actions![0]!.path, '/api/topics/' + encodeURIComponent(topic.id) + '/turns/' + encodeURIComponent(emptyTurn.messageId) + '/retry');
  assert.deepEqual(emptyCard.actions![0]!.body, { turnId: emptyTurn.turnId });
  assert.equal(probes, 0);
  assert.deepEqual((await status(t)).items, []);
  assert.equal(notice(t, 'recovery.outage'), undefined);
  assert.equal(t.host.runtime.get('recovery').waiting(emptyTurn.messageId, emptyTurn.turnId), false);

  // Clicking the retry action starts a retry and clears the notice; failing again replaces it with the new turnId.
  await api(t, 'POST', emptyCard.actions![0]!.path!, emptyCard.actions![0]!.body);
  await until(() => calls.length === 2, 'manual retry to dispatch');
  assert.equal(notice(t, failKey(emptyTurn.messageId)), undefined);
  const retriedTurnId = calls[1]!.input.turnId;
  calls[1]!.emit({ type: 'turn_end', turn: retriedTurnId, outcome: 'failed', error: 'unknown crash' });
  const replacedCard = notice(t, failKey(emptyTurn.messageId));
  assert.ok(replacedCard);
  assert.match(replacedCard.text, /unknown crash/);
  assert.deepEqual(replacedCard.actions?.[0]?.body, { turnId: retriedTurnId });

  // While the member is busy on another turn, retrying queues the attempt and immediately clears the notice.
  const busyTurn = await startTurn(topic.id, ann);
  const queued = await api<{ queued?: { replyId: string; turnId: string } }>(t, 'POST', replacedCard.actions![0]!.path!, replacedCard.actions![0]!.body);
  assert.equal(queued.queued?.replyId, emptyTurn.messageId);
  assert.equal(notice(t, failKey(emptyTurn.messageId)), undefined);
  finish(busyTurn.call, 'completed');
  await until(() => calls.length === 4, 'queued retry to run after busy turn finishes');
  finish(calls[3]!, 'completed');
  await until(() => t.a2a.live(topic.id).length === 0, 'queued retry to complete');
  assert.equal(notice(t, failKey(emptyTurn.messageId)), undefined);

  // 2. Hidden & canceled turns never produce a notice; account/provider stay with member-health only.
  const hidden = await startTurn(topic.id, ann, [ann.id]);
  hidden.call.emit({ type: 'turn_end', turn: hidden.turnId, outcome: 'failed', error: 'secret error' });
  assert.equal(notice(t, failKey(hidden.messageId)), undefined);

  const canceled = await startTurn(topic.id, ann);
  canceled.call.emit({ type: 'turn_end', turn: canceled.turnId, outcome: 'canceled' });
  assert.equal(notice(t, failKey(canceled.messageId)), undefined);

  const providerFail = await startTurn(topic.id, ann);
  providerFail.call.emit({ type: 'turn_end', turn: providerFail.turnId, outcome: 'failed', error: 'model missing', failure: 'provider' });
  assert.equal(notice(t, failKey(providerFail.messageId)), undefined);

  const accountFail = await startTurn(topic.id, ann);
  accountFail.call.emit({ type: 'turn_end', turn: accountFail.turnId, outcome: 'failed', error: 'quota exhausted', failure: 'account' });
  assert.equal(notice(t, failKey(accountFail.messageId)), undefined);

  // 3. Deleting the failed message clears the notice.
  const deletedTurn = await startTurn(topic.id, ann);
  deletedTurn.call.emit({ type: 'turn_end', turn: deletedTurn.turnId, outcome: 'failed', error: 'boom' });
  assert.ok(notice(t, failKey(deletedTurn.messageId)));
  t.messages.remove(deletedTurn.messageId, owner.id);
  assert.equal(notice(t, failKey(deletedTurn.messageId)), undefined);

  // 4. Removing the member from the topic roster clears the notice.
  const rosterTopic = t.topics.create({ title: 'Roster' });
  const rosterTurn = await startTurn(rosterTopic.id, ann);
  rosterTurn.call.emit({ type: 'turn_end', turn: rosterTurn.turnId, outcome: 'failed', error: 'boom' });
  assert.ok(notice(t, failKey(rosterTurn.messageId)));
  t.topics.update(rosterTopic.id, { members: [bob.id] });
  assert.equal(notice(t, failKey(rosterTurn.messageId)), undefined);

  // 5. Archiving or deleting the topic clears the notice.
  const archiveTopic = t.topics.create({ title: 'Archive me' });
  const archiveTurn = await startTurn(archiveTopic.id, ann);
  archiveTurn.call.emit({ type: 'turn_end', turn: archiveTurn.turnId, outcome: 'failed', error: 'boom' });
  assert.ok(notice(t, failKey(archiveTurn.messageId)));
  t.topics.archive(archiveTopic.id);
  assert.equal(notice(t, failKey(archiveTurn.messageId)), undefined);

  const deleteTopic = t.topics.create({ title: 'Delete me' });
  const deleteTopicTurn = await startTurn(deleteTopic.id, ann);
  deleteTopicTurn.call.emit({ type: 'turn_end', turn: deleteTopicTurn.turnId, outcome: 'failed', error: 'boom' });
  assert.ok(notice(t, failKey(deleteTopicTurn.messageId)));
  t.topics.remove(deleteTopic.id);
  assert.equal(notice(t, failKey(deleteTopicTurn.messageId)), undefined);

  // 6. Disabling the member clears the notice.
  const disableTurn = await startTurn(topic.id, bob);
  disableTurn.call.emit({ type: 'turn_end', turn: disableTurn.turnId, outcome: 'failed', error: 'boom' });
  assert.ok(notice(t, failKey(disableTurn.messageId)));
  t.members.save({ id: bob.id, name: bob.name, handle: bob.handle, adapter: bob.adapter, enabled: false });
  assert.equal(notice(t, failKey(disableTurn.messageId)), undefined);

  assert.equal(probes, 0, 'unclassified failures never trigger connectivity probes');
});

test('unclassified failure alerts still appear when autoRetry is off and survive plugin reload', async (ctx) => {
  const calls: Call[] = [];
  const t = await testHost(undefined, [controlled(calls)]);
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates: { autoRetry: 'false', endpoints: '[]' } });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Reload persistence' });
  t.a2a.send({ topicId: topic.id, from: owner, targets: [ann.id], content: 'hello' });
  await until(() => calls.length === 1, 'turn to start');
  const { messageId, turnId } = t.a2a.live(topic.id)[0]!;
  calls[0]!.emit({ type: 'turn_end', turn: turnId, outcome: 'failed', error: 'unexpected error' });
  assert.ok(notice(t, failKey(messageId)));

  // Reloading recovery preserves the valid notice.
  await api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates: { probeTimeoutSeconds: '3' } });
  assert.ok(notice(t, failKey(messageId)));
  assert.deepEqual(notice(t, failKey(messageId))!.actions?.[0]?.body, { turnId });
});

test('unclassified failures during an active network outage stay separate from outage recovery', async (ctx) => {
  let reachable = false, probes = 0;
  const { t, calls } = await fixture({ probe: async () => { probes++; return reachable; }, backoffMs: [60_000] });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Outage mix' });

  const netTurn = await reply(t, calls, topic.id, ann, 'failed');
  await until(() => !!notice(t, 'recovery.outage'), 'network outage to be confirmed');
  const probesBefore = probes;

  // An unclassified failure during outage gets its own inbox card and does not join outage pending or trigger probes.
  t.a2a.send({ topicId: topic.id, from: owner, targets: [ann.id], content: 'unclassified during outage' });
  await until(() => calls.length === 2, 'second turn to reach client');
  const unclassLive = t.a2a.live(topic.id)[0]!;
  calls[1]!.emit({ type: 'turn_end', turn: unclassLive.turnId, outcome: 'failed', error: 'tool crash' });
  assert.ok(notice(t, failKey(unclassLive.messageId)));
  assert.equal(probes, probesBefore);
  assert.deepEqual((await status(t)).items.map((item) => item.replyId), [netTurn.messageId]);

  // When connectivity returns, only the network failure is auto-retried; the unclassified card remains untouched.
  reachable = true;
  await api(t, 'POST', '/api/recovery/probe');
  await until(() => calls.length === 3, 'network failure to auto-retry');
  assert.equal(t.a2a.live(topic.id)[0]?.messageId, netTurn.messageId);
  assert.ok(notice(t, failKey(unclassLive.messageId)));
  finish(calls[2]!, 'completed');
});

test('manually deleting recovery outage notice survives polls, plugin reload, and host restart until a new failure joins', async (ctx) => {
  let reachable = false, probes = 0;
  let { t, calls } = await fixture({ probe: async () => { probes++; return reachable; }, backoffMs: [20, 20] });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Dismiss outage' });

  const first = await reply(t, calls, topic.id, ann, 'failed');
  await until(() => !!notice(t, 'recovery.outage'), 'outage notice to appear');
  const outageCard = notice(t, 'recovery.outage')!;

  const del = await fetch(t.host.url + '/api/notices/' + outageCard.id, { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.equal(notice(t, 'recovery.outage'), undefined);

  // Subsequent failed connectivity probes keep running without resurrecting the dismissed card.
  const probesAfterDelete = probes;
  await until(() => probes >= probesAfterDelete + 2, 'more failed probes to run');
  assert.equal(notice(t, 'recovery.outage'), undefined);
  assert.deepEqual((await status(t)).items.map((item) => item.replyId), [first.messageId]);

  // Reloading recovery during the same outage must NOT resurrect the dismissed summary card.
  await api(t, 'POST', '/api/plugins/recovery/reload');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(notice(t, 'recovery.outage'), undefined);
  assert.deepEqual((await status(t)).items.map((item) => item.replyId), [first.messageId]);

  // Restarting the host during the same outage must NOT resurrect the dismissed summary card either.
  const home = t.home;
  await t.close(true);
  ({ t, calls } = await fixture({ probe: async () => { probes++; return reachable; }, backoffMs: [20, 20] }, home));
  const probesAfterRestart = probes;
  await until(() => probes >= probesAfterRestart + 1, 'probe after restart');
  assert.equal(notice(t, 'recovery.outage'), undefined);
  assert.deepEqual((await status(t)).items.map((item) => item.replyId), [first.messageId]);

  // A new network failure joining the outage brings the summary card back with the updated list.
  const second = await reply(t, calls, topic.id, ann, 'failed');
  await until(() => !!notice(t, 'recovery.outage'), 'outage notice to reappear for a new failure');
  assert.match(notice(t, 'recovery.outage')!.text, /2/);
  assert.deepEqual((await status(t)).items.map((item) => item.replyId), [first.messageId, second.messageId]);

  reachable = true;
  await api(t, 'POST', '/api/recovery/probe');
  await until(() => calls.length === 2 && t.a2a.live(topic.id).some((turn) => turn.turnId === calls[1]!.input.turnId), 'the first retry to reach the client');
  finish(calls[1]!, 'completed');
  await until(() => calls.length === 3, 'queued second reply to start');
  finish(calls[2]!, 'completed');
  await until(() => (t.a2a.live(topic.id).length === 0), 'both replies to finish');
  assert.equal(notice(t, 'recovery.outage'), undefined);
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const untilStatus = async (t: Host, check: (value: Status) => boolean, message: string) => {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const value = await status(t);
    if (check(value)) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + message);
    await sleep(10);
  }
};
const failTurn = ({ input, emit }: Call, failure: 'network' | 'account' | 'provider' | undefined, error: string, retryAt?: number) => {
  emit({ type: 'turn_end', turn: input.turnId, outcome: 'failed', error, ...(failure ? { failure } : {}), ...(retryAt ? { retryAt } : {}) });
};
async function startInThread(t: Host, calls: Call[], topicId: string, member: Member, content = 'work in a floor') {
  const start = calls.length;
  const root = t.a2a.send({ topicId, from: owner, targets: [member.id], content, threadable: true }).message;
  await until(() => calls.length > start, 'the turn to reach the client');
  const live = t.a2a.live(topicId).find((item) => item.memberId === member.id)!;
  return { root, call: calls[start]!, messageId: live.messageId, turnId: live.turnId };
}

test('a rate-limit cooldown survives reload and restart, retries once at retryAt, and does not loop', async (ctx) => {
  const calls: Call[] = [];
  let t = await testHost(undefined, [controlled(calls)]);
  let closeCurrent = async () => { await t.close(); };
  ctx.after(() => closeCurrent());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates: { endpoints: '[]' } });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Cooldown lifecycle' });
  const source = t.messages.publish({ topicId: topic.id, from: owner, content: 'Assigned cooldown work' });
  type PlanView = { id: string; activity?: { kind: string; reason: string } };
  const plan = await api<PlanView>(t, 'POST', '/api/topics/' + topic.id + '/plans', { title: 'Cooldown work', message: source.id });
  await api(t, 'POST', '/api/plans/' + plan.id + '/start', { topic: topic.id, member: ann.id });
  await until(() => calls.length === 1, 'the assigned turn to start');
  const live = t.a2a.live(topic.id)[0]!;
  const retryAt = Date.now() + 1200;
  failTurn(calls[0]!, 'account', 'quota exhausted', retryAt);
  await until(() => t.host.runtime.get('recovery').waiting(live.messageId, live.turnId), 'cooldown to be registered');
  const cooling = (await status(t)).cooldowns;
  assert.equal(cooling.length, 1);
  assert.equal(cooling[0]!.replyId, live.messageId);
  assert.equal(cooling[0]!.retryAt, retryAt);
  assert.deepEqual((await status(t)).items, []);
  assert.equal(notice(t, failKey(live.messageId)), undefined);
  assert.equal(t.a2a.turns(topic.id, { turnId: live.turnId })[0]?.retryAt, retryAt);
  const board = async () => (await api<PlanView[]>(t, 'GET', '/api/plans')).find((item) => item.id === plan.id)!;
  assert.deepEqual((await board()).activity, { kind: 'recovering', reason: 'recovery' });
  assert.equal(readJson<{ cooldowns?: unknown[] }>(pendingFile(t), { cooldowns: [] }).cooldowns?.length, 1);

  await api(t, 'POST', '/api/plugins/recovery/reload');
  await until(() => t.host.runtime.get('recovery').waiting(live.messageId, live.turnId), 'cooldown to survive plugin reload');
  assert.equal((await status(t)).cooldowns.length, 1);

  assert.equal(calls.length, 1, 'the cooldown does not fire before restart');
  const home = t.home;
  await t.close(true);
  t = await testHost(home, [controlled(calls)]);
  closeCurrent = async () => { await t.close(); };
  await until(() => calls.length === 2, 'the cooled-down attempt to retry after restart', 8000);
  assert.equal(t.a2a.live(topic.id)[0]?.messageId, live.messageId);
  assert.equal(t.host.runtime.get('recovery').gaveUp(live.messageId, live.turnId), false);
  const retried = t.a2a.live(topic.id)[0]!;
  await until(() => !memberNotice(t, ann.id), 'member-health card to clear when the retry starts');

  failTurn(calls[1]!, 'account', 'quota still exhausted', Date.now() + 100);
  await until(() => !!memberNotice(t, ann.id), 'the second failure to return to member-health');
  await sleep(150);
  assert.equal(calls.length, 2, 'the exhausted automatic retry count does not loop');
  assert.deepEqual((await status(t)).cooldowns, []);
  assert.equal(t.host.runtime.get('recovery').gaveUp(retried.messageId, retried.turnId), true);
});

test('rate-limit cooldown is skipped beyond maxWaitMinutes, when timed waits are off, or when autoRetry is off', async (ctx) => {
  const calls: Call[] = [];
  const t = await testHost(undefined, [controlled(calls)]);
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates: { endpoints: '[]', maxWaitMinutes: '1' } });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Cooldown eligibility' });
  const one = await startInThread(t, calls, topic.id, ann, 'too far ahead');
  failTurn(one.call, 'account', 'far reset', Date.now() + 120_000);
  await sleep(30);
  assert.deepEqual((await status(t)).cooldowns, []);

  await api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates: { maxWaitMinutes: '0' } });
  const two = await startInThread(t, calls, topic.id, ann, 'timed waits off');
  failTurn(two.call, 'account', 'reset soon', Date.now() + 100);
  await sleep(30);
  assert.deepEqual((await status(t)).cooldowns, []);

  await api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates: { autoRetry: 'false', maxWaitMinutes: '360' } });
  const three = await startInThread(t, calls, topic.id, ann, 'auto retry off');
  failTurn(three.call, 'account', 'reset soon', Date.now() + 100);
  await sleep(30);
  assert.deepEqual((await status(t)).cooldowns, []);
  assert.equal(calls.length, 3);
  assert.ok(memberNotice(t, ann.id), 'account failures remain with member-health');
});

test('lowering maxWaitMinutes drops a saved cooldown beyond the new limit on reload', async (ctx) => {
  const calls: Call[] = [];
  const t = await testHost(undefined, [controlled(calls)]);
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates: { endpoints: '[]', maxWaitMinutes: '10' } });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Lowered cooldown limit' });
  const first = await startInThread(t, calls, topic.id, ann);
  failTurn(first.call, 'account', 'quota exhausted', Date.now() + 120_000);
  await untilStatus(t, (value) => value.cooldowns.length === 1, 'cooldown to be saved');
  await api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates: { maxWaitMinutes: '1' } });
  await untilStatus(t, (value) => value.cooldowns.length === 0, 'the lowered limit to drop the cooldown');
  assert.equal(calls.length, 1, 'the dropped cooldown does not retry');
  assert.ok(memberNotice(t, ann.id), 'the account failure remains with member-health');
});

test('new floor progress cancels cooldown and outage recovery, while unrelated or non-progress messages do not', async (ctx) => {
  let reachable = false;
  const { t, calls } = await fixture({ probe: async () => reachable, backoffMs: [20, 20], maxWaitMs: 60_000 });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'recovery-test' });
  const carol = t.members.save({ name: 'Carol', handle: 'carol', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Floor guards' });

  // Different-floor progress, system notes and failed replies do not cancel the cooldown.
  const first = await startInThread(t, calls, topic.id, ann);
  failTurn(first.call, 'account', 'quota exhausted', Date.now() + 60_000);
  await until(() => (t.host.runtime.get('recovery').waiting(first.messageId, first.turnId)), 'first cooldown');
  t.a2a.send({ topicId: topic.id, from: owner, content: 'another floor', threadable: true });
  t.messages.publish({ topicId: topic.id, from: { kind: 'system', id: 'test' }, content: 'system note', replyTo: first.root.id });
  t.a2a.send({ topicId: topic.id, from: { kind: 'system', id: 'test' }, targets: [bob.id], content: 'bob tries in the floor', replyTo: first.root.id, visibility: [bob.id, owner.id] });
  await until(() => t.a2a.live(topic.id).some((item) => item.memberId === bob.id), 'bob failure turn to start');
  const failedBobTurn = t.a2a.live(topic.id).find((item) => item.memberId === bob.id)!;
  await until(() => calls.some((call) => call.input.turnId === failedBobTurn.turnId), 'bob turn to reach the client');
  failTurn(calls.find((call) => call.input.turnId === failedBobTurn.turnId)!, 'account', 'bob quota');
  assert.equal((await status(t)).cooldowns.length, 1);
  t.messages.publish({ topicId: topic.id, from: owner, content: 'human progress', replyTo: first.root.id });
  await untilStatus(t, (value) => value.cooldowns.length === 0, 'human progress in the floor to cancel cooldown');

  // A completed member reply in the same floor also cancels the cooldown.
  const completedTopic = t.topics.create({ title: 'Completed floor guard' });
  const second = await startInThread(t, calls, completedTopic.id, ann);
  failTurn(second.call, 'account', 'quota exhausted', Date.now() + 60_000);
  await until(() => (t.host.runtime.get('recovery').waiting(second.messageId, second.turnId)), 'second cooldown');
  t.a2a.send({ topicId: completedTopic.id, from: { kind: 'system', id: 'test' }, targets: [carol.id], content: 'carol please answer', replyTo: second.root.id, visibility: [carol.id, owner.id] });
  await until(() => t.a2a.live(completedTopic.id).some((item) => item.memberId === carol.id), 'carol completion turn to start');
  const bobTurn = t.a2a.live(completedTopic.id).find((item) => item.memberId === carol.id)!;
  await until(() => calls.some((call) => call.input.turnId === bobTurn.turnId), 'carol turn to reach the client');
  finish(calls.find((call) => call.input.turnId === bobTurn.turnId)!, 'completed');
  await untilStatus(t, (value) => value.cooldowns.length === 0, 'completed member reply to cancel cooldown');

  // A member that reads the floor and says nothing leaves an empty reply. That is not progress: the cooldown stays.
  const quietTopic = t.topics.create({ title: 'Quiet floor guard' });
  const quiet = await startInThread(t, calls, quietTopic.id, ann);
  failTurn(quiet.call, 'account', 'quota exhausted', Date.now() + 60_000);
  await until(() => (t.host.runtime.get('recovery').waiting(quiet.messageId, quiet.turnId)), 'quiet cooldown');
  t.a2a.send({ topicId: quietTopic.id, from: { kind: 'system', id: 'test' }, targets: [carol.id], content: 'carol, only if needed', replyTo: quiet.root.id, visibility: [carol.id, owner.id] });
  await until(() => t.a2a.live(quietTopic.id).some((item) => item.memberId === carol.id), 'carol quiet turn to start');
  const quietTurn = t.a2a.live(quietTopic.id).find((item) => item.memberId === carol.id)!;
  await until(() => calls.some((call) => call.input.turnId === quietTurn.turnId), 'carol quiet turn to reach the client');
  calls.find((call) => call.input.turnId === quietTurn.turnId)!.emit({ type: 'turn_end', turn: quietTurn.turnId, outcome: 'completed' });
  await until(() => !t.a2a.live(quietTopic.id).some((item) => item.memberId === carol.id), 'carol quiet turn to settle');
  await sleep(40);
  assert.equal(t.host.runtime.get('recovery').waiting(quiet.messageId, quiet.turnId), true, 'an empty reply does not cancel the cooldown');
  t.messages.publish({ topicId: quietTopic.id, from: owner, content: 'handled', replyTo: quiet.root.id });
  await untilStatus(t, (value) => value.cooldowns.length === 0, 'owner progress to cancel the quiet cooldown');

  // Network outage recovery is pruned by the same floor progress and does not retry when connectivity returns.
  const beforeNetwork = calls.length;
  const networkTopic = t.topics.create({ title: 'Network floor guard' });
  const network = await startInThread(t, calls, networkTopic.id, ann);
  finish(network.call, 'failed');
  await untilStatus(t, (value) => value.items.some((item) => item.replyId === network.messageId), 'network failure to enter outage recovery');
  t.messages.publish({ topicId: networkTopic.id, from: owner, content: 'handled in the floor', replyTo: network.root.id });
  await untilStatus(t, (value) => value.items.length === 0, 'floor progress to prune outage pending');
  assert.equal(t.host.runtime.get('recovery').gaveUp(network.messageId, network.turnId), true);
  reachable = true;
  await api(t, 'POST', '/api/recovery/probe');
  await sleep(80);
  assert.equal(calls.length, beforeNetwork + 1, 'the progressed network failure is not retried');
});

test('a follow-up deeper in a main-line reply floor cancels the cooldown', async (ctx) => {
  const calls: Call[] = [];
  const t = await testHost(undefined, [controlled(calls)]);
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates: { endpoints: '[]' } });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Main-line floor guard' });
  t.a2a.send({ topicId: topic.id, from: owner, targets: [ann.id], content: 'non-threadable assignment', threadable: false });
  await until(() => calls.length === 1, 'the main-line turn to reach the client');
  const live = t.a2a.live(topic.id).find((item) => item.memberId === ann.id)!;
  const beforeFailure = t.a2a.send({ topicId: topic.id, from: owner, targets: [], content: 'pre-failure floor reply', replyTo: live.messageId }).message;
  assert.equal(beforeFailure.thread, live.messageId, 'the pre-failure reply opens the failed reply floor');
  const retryAt = Date.now() + 250;
  failTurn(calls[0]!, 'account', 'quota exhausted', retryAt);
  await until(() => t.host.runtime.get('recovery').waiting(live.messageId, live.turnId), 'cooldown to be registered');

  const follow = t.a2a.send({ topicId: topic.id, from: owner, targets: [], content: 'post-failure floor reply', replyTo: beforeFailure.id }).message;
  assert.equal(follow.thread, live.messageId, 'the follow-up remains in the failed reply floor without naming it directly');
  await untilStatus(t, (value) => value.cooldowns.length === 0, 'floor progress to cancel the cooldown');
  assert.equal(t.host.runtime.get('recovery').waiting(live.messageId, live.turnId), false);
  await sleep(Math.max(0, retryAt - Date.now()) + 100);
  assert.equal(calls.length, 1, 'the canceled cooldown does not retry at reset');
});

test('floor progress can still cancel an automatic retry deferred behind a busy member', async (ctx) => {
  const calls: Call[] = [];
  const t = await testHost(undefined, [controlled(calls)]);
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates: { endpoints: '[]' } });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Busy member cooldown' });
  const first = await startInThread(t, calls, topic.id, ann, 'Original task');
  const retryAt = Date.now() + 600;
  failTurn(first.call, 'account', 'Quota exhausted', retryAt);
  await until(() => t.host.runtime.get('recovery').waiting(first.messageId, first.turnId), 'quota cooldown is scheduled');

  const busy = await startInThread(t, calls, topic.id, ann, 'Separate, long-running task');
  assert.notEqual(busy.root.id, first.root.id);
  await sleep(Math.max(0, retryAt - Date.now()) + 100);
  assert.equal(t.a2a.queuedRetries(topic.id, owner.id).some((retry) => retry.replyId === first.messageId), false,
    'the reset does not queue a retry while the member is busy');
  let timerRan = false;
  setTimeout(() => { timerRan = true; }, 30);
  await sleep(80);
  assert.equal(timerRan, true, 'a deferred due cooldown does not busy-loop the timer queue');

  const progress = t.a2a.send({ topicId: topic.id, from: owner, targets: [], replyTo: first.root.id, content: 'Already handled in this floor' }).message;
  assert.equal(progress.thread, first.root.id);
  finish(busy.call, 'completed');
  await untilStatus(t, (value) => value.cooldowns.length === 0, 'floor progress to cancel the deferred cooldown');
  await sleep(150);
  assert.equal(calls.length, 2, 'the deferred cooldown does not retry after the floor advanced');
  assert.equal(t.a2a.live(topic.id).some((turn) => turn.messageId === first.messageId), false);
});

test('a deferred cooldown retries once the busy member becomes idle', async (ctx) => {
  const calls: Call[] = [];
  const t = await testHost(undefined, [controlled(calls)]);
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates: { endpoints: '[]' } });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Deferred cooldown retry' });
  const first = await startInThread(t, calls, topic.id, ann, 'Original task');
  const retryAt = Date.now() + 500;
  failTurn(first.call, 'account', 'Quota exhausted', retryAt);
  await until(() => t.host.runtime.get('recovery').waiting(first.messageId, first.turnId), 'quota cooldown is scheduled');

  const busy = await startInThread(t, calls, topic.id, ann, 'Separate, long-running task');
  await sleep(Math.max(0, retryAt - Date.now()) + 100);
  assert.equal(calls.length, 2, 'the reset does not retry while the member is busy');
  finish(busy.call, 'completed');
  await until(() => calls.length === 3, 'the deferred cooldown to retry when the member becomes idle');
  assert.equal(t.a2a.live(topic.id).some((turn) => turn.messageId === first.messageId), true);
  finish(calls[2]!, 'completed');
});

test('a same-floor owner reply after 200 system notes cancels the cooldown', async (ctx) => {
  const calls: Call[] = [];
  const t = await testHost(undefined, [controlled(calls)]);
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates: { endpoints: '[]' } });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Paginated floor guard' });
  const first = await startInThread(t, calls, topic.id, ann, 'Original task');
  const retryAt = Date.now() + 700;
  failTurn(first.call, 'account', 'Quota exhausted', retryAt);
  await until(() => t.host.runtime.get('recovery').waiting(first.messageId, first.turnId), 'quota cooldown is scheduled');
  for (let index = 0; index < 200; index++) {
    t.messages.publish({ topicId: topic.id, replyTo: first.root.id, from: { kind: 'system', id: 'review' }, content: `System note ${index + 1}` });
  }

  const progress = t.a2a.send({ topicId: topic.id, from: owner, targets: [], replyTo: first.root.id, content: 'Already handled in this floor' }).message;
  assert.equal(progress.thread, first.root.id);
  await untilStatus(t, (value) => value.cooldowns.length === 0, 'owner progress beyond the first page to cancel the cooldown');
  await sleep(Math.max(0, retryAt - Date.now()) + 100);
  assert.equal(calls.length, 1, 'the automatic retry notices progress beyond the first page');
});

test('an ACP provider 503 stays in manual handling with a Retry-After header', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates: { endpoints: '[]' } });
  const client = fileURLToPath(new URL('./fixtures/provider-retry-after-client.mjs', import.meta.url));
  const member = t.members.save({ name: 'Provider fixture', adapter: 'opencode', options: { command: `"${process.execPath}" "${client}"` } });
  const topic = t.topics.create({ title: 'Provider failure is a manual decision' });
  t.a2a.send({ topicId: topic.id, from: owner, targets: [member.id], content: 'Original task', threadable: true });
  await until(() => t.a2a.turns(topic.id, { memberId: member.id })[0]?.status === 'failed', 'provider failure is recorded');
  const first = t.a2a.turns(topic.id, { memberId: member.id })[0]!;
  assert.equal(first.failure, 'provider');
  assert.equal(first.retryAt, undefined, 'a provider failure does not carry retryAt even with a Retry-After header');
  assert.equal(t.host.runtime.get('recovery').waiting(first.replyId, first.id), false);
  assert.ok(memberNotice(t, member.id), 'provider failures remain with member-health');
  await sleep(1550);
  assert.equal(t.a2a.turns(topic.id, { memberId: member.id }).length, 1, 'a provider failure is not automatically retried');
});

test('an ACP invalid-key 401 does not turn Retry-After into a cooldown', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates: { endpoints: '[]' } });
  const client = fileURLToPath(new URL('./fixtures/authentication-retry-after-client.mjs', import.meta.url));
  const member = t.members.save({ name: 'Authentication fixture', adapter: 'opencode', options: { command: `"${process.execPath}" "${client}"` } });
  const topic = t.topics.create({ title: 'Authentication failure is a manual decision' });
  t.a2a.send({ topicId: topic.id, from: owner, targets: [member.id], content: 'Original task', threadable: true });
  await until(() => t.a2a.turns(topic.id, { memberId: member.id })[0]?.status === 'failed', 'authentication failure is recorded');
  const first = t.a2a.turns(topic.id, { memberId: member.id })[0]!;
  assert.equal(first.failure, 'account');
  assert.equal(first.retryAt, undefined, 'a non-rate-limit account failure does not carry retryAt');
  assert.equal(t.host.runtime.get('recovery').waiting(first.replyId, first.id), false);
  assert.ok(memberNotice(t, member.id), 'authentication failures remain with member-health');
  await sleep(1550);
  assert.equal(t.a2a.turns(topic.id, { memberId: member.id }).length, 1, 'an invalid key is not automatically retried');
});

test('a due cooldown waits out a delivery hold and retries when the hold lifts', async (ctx) => {
  const calls: Call[] = [];
  const t = await testHost(undefined, [controlled(calls)]);
  ctx.after(() => t.close());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates: { endpoints: '[]' } });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Held cooldown' });
  const first = await startInThread(t, calls, topic.id, ann, 'Original task');
  const retryAt = Date.now() + 500;
  failTurn(first.call, 'account', 'Quota exhausted', retryAt);
  await until(() => t.host.runtime.get('recovery').waiting(first.messageId, first.turnId), 'quota cooldown is scheduled');

  t.a2a.hold(true);
  await sleep(Math.max(0, retryAt - Date.now()) + 100);
  assert.equal(calls.length, 1, 'the reset does not retry while delivery is held');
  assert.equal(t.a2a.queuedRetries(topic.id, owner.id).some((retry) => retry.replyId === first.messageId), false,
    'the held cooldown stays out of the durable retry queue');
  assert.equal(t.host.runtime.get('recovery').waiting(first.messageId, first.turnId), true);
  t.a2a.hold(false);
  await until(() => calls.length === 2, 'the deferred cooldown to retry when delivery resumes');
  assert.equal(t.a2a.live(topic.id).some((turn) => turn.messageId === first.messageId), true);
  finish(calls[1]!, 'completed');
});

test('floor progress during a delivery hold cancels the cooldown across restart', async (ctx) => {
  const calls: Call[] = [];
  let t = await testHost(undefined, [controlled(calls)]);
  let closeCurrent = async () => { await t.close(); };
  ctx.after(() => closeCurrent());
  await api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates: { endpoints: '[]' } });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Held restart cooldown' });
  const first = await startInThread(t, calls, topic.id, ann, 'Original task');
  const retryAt = Date.now() + 700;
  failTurn(first.call, 'account', 'Quota exhausted', retryAt);
  await until(() => t.host.runtime.get('recovery').waiting(first.messageId, first.turnId), 'quota cooldown is scheduled');

  const other = t.topics.create({ title: 'Another topic holds the host open' });
  const busy = await startInThread(t, calls, other.id, ann, 'Long unrelated turn');
  assert.equal(t.a2a.live(topic.id).length, 0, 'the failed reply has no busy turn in its topic');
  t.a2a.hold(true);
  await sleep(Math.max(0, retryAt - Date.now()) + 120);
  assert.equal(t.a2a.queuedRetries(topic.id, owner.id).some((retry) => retry.replyId === first.messageId), false,
    'the reset does not enter the durable retry queue during the hold');
  const progress = t.a2a.send({ topicId: topic.id, from: owner, targets: [], replyTo: first.root.id, content: 'Already handled in this floor' }).message;
  assert.equal(progress.thread, first.root.id);

  const home = t.home;
  await t.close(true);
  t = await testHost(home, [controlled(calls)]);
  closeCurrent = async () => { await t.close(); };
  assert.equal(t.messages.stored(progress.id)?.thread, first.root.id);
  assert.equal(t.host.runtime.get('recovery').gaveUp(first.messageId, first.turnId), true);
  assert.equal(t.a2a.queuedRetries(topic.id, owner.id).some((retry) => retry.replyId === first.messageId), false,
    'no durable retry is restored for the stale floor');
  await until(() => t.a2a.live(other.id).some((turn) => turn.messageId === busy.messageId), 'startup catch-up resumes the unrelated turn', 8000);
  await sleep(200);
  const attempts = t.a2a.turns(topic.id, { memberId: ann.id }).filter((turn) => turn.replyId === first.messageId);
  assert.equal(attempts.length, 1, 'the stale cooldown does not retry after restart');
});

test('an outage item that is both expired and floor-advanced is dropped without an inbox card', async (ctx) => {
  let reachable = false;
  const { t, calls } = await fixture({ probe: async () => reachable, backoffMs: [60_000], staggerMs: 500, maxWaitMs: 50 });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'recovery-test' });
  const carol = t.members.save({ name: 'Carol', handle: 'carol', adapter: 'recovery-test' });

  const firstTopic = t.topics.create({ title: 'First expired outage' });
  const first = await startInThread(t, calls, firstTopic.id, ann);
  finish(first.call, 'failed');
  const secondTopic = t.topics.create({ title: 'Advanced expired outage' });
  const second = await startInThread(t, calls, secondTopic.id, bob);
  finish(second.call, 'failed');
  await untilStatus(t, (value) => value.items.length === 2, 'both network failures to enter outage recovery');

  t.a2a.send({ topicId: secondTopic.id, from: { kind: 'system', id: 'test' }, targets: [carol.id], content: 'carol tries in the floor', replyTo: second.root.id, visibility: [carol.id, owner.id] });
  await until(() => t.a2a.live(secondTopic.id).some((item) => item.memberId === carol.id), 'carol failure turn to start');
  const carolTurn = t.a2a.live(secondTopic.id).find((item) => item.memberId === carol.id)!;
  await until(() => calls.some((call) => call.input.turnId === carolTurn.turnId), 'carol turn to reach the client');
  failTurn(calls.find((call) => call.input.turnId === carolTurn.turnId)!, 'account', 'carol quota');

  await sleep(70);
  reachable = true;
  const beforeProgress = calls.length;
  await api(t, 'POST', '/api/recovery/probe');
  t.a2a.retry(secondTopic.id, carolTurn.messageId, carolTurn.turnId);
  await until(() => calls.length === beforeProgress + 1, 'carol in-place retry to start');
  finish(calls[beforeProgress]!, 'completed');
  await sleep(650);
  assert.equal(calls.length, beforeProgress + 1, 'the floor-advanced expired outage item is not retried');
  assert.equal(notice(t, failKey(second.messageId)), undefined, 'floor progress does not produce a manual failure card');
  assert.deepEqual((await status(t)).items, []);
});

test('afterSeq ignores floor messages predating an in-place second failure', async (ctx) => {
  const { t, calls } = await fixture({ probe: async () => false, backoffMs: [60_000], maxWaitMs: 60_000 });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Reused sequence' });
  const first = await startInThread(t, calls, topic.id, ann);
  failTurn(first.call, 'account', 'first quota failure');
  t.a2a.send({ topicId: topic.id, from: owner, content: 'context before the second attempt', replyTo: first.root.id });
  t.a2a.retry(topic.id, first.messageId, first.turnId);
  await until(() => calls.length === 2, 'the in-place retry to start');
  const secondTurnId = calls[1]!.input.turnId;
  failTurn(calls[1]!, 'account', 'second quota failure', Date.now() + 60_000);
  await until(() => t.host.runtime.get('recovery').waiting(first.messageId, secondTurnId), 'second failure cooldown');
  assert.equal((await status(t)).cooldowns.length, 1, 'the older human message does not block the second failure');
});

test('an expired cooldown after restart is skipped instead of retried', async (ctx) => {
  const maxWaitMs = 50;
  let { t, calls } = await fixture({ probe: async () => false, backoffMs: [60_000], maxWaitMs });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Expired cooldown' });
  const first = await startInThread(t, calls, topic.id, ann);
  failTurn(first.call, 'account', 'quota exhausted', Date.now() + 20);
  await until(() => (t.host.runtime.get('recovery').waiting(first.messageId, first.turnId)), 'cooldown before restart');
  const home = t.home;
  await t.close(true);
  await sleep(maxWaitMs + 30);
  ({ t, calls } = await fixture({ probe: async () => false, backoffMs: [60_000], maxWaitMs }, home));
  await sleep(80);
  assert.equal(calls.length, 0, 'the expired cooldown does not retry');
  assert.deepEqual((await status(t)).cooldowns, []);
  assert.equal(t.host.runtime.get('recovery').gaveUp(first.messageId, first.turnId), true);
});

test('a restored non-account cooldown is dropped instead of retried', async (ctx) => {
  const calls: Call[] = [];
  const t = await testHost(undefined, [controlled(calls)]);
  await api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates: { endpoints: '[]' } });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Legacy cooldown restore' });
  const first = await startInThread(t, calls, topic.id, ann, 'Original task');
  failTurn(first.call, 'account', 'Quota exhausted', Date.now() + 60_000);
  await untilStatus(t, (value) => value.cooldowns.length === 1, 'cooldown to be saved');
  type Saved = { cooldowns?: { failure?: string }[] };
  const saved = readJson<Saved>(pendingFile(t), { cooldowns: [] });
  assert.equal(saved.cooldowns?.length, 1);
  saved.cooldowns![0]!.failure = 'provider';
  writeJson(pendingFile(t), saved);
  const home = t.home;
  await t.close(true);

  const back = await testHost(home, [controlled(calls)]);
  ctx.after(() => back.close());
  assert.deepEqual((await status(back)).cooldowns, []);
  assert.equal(readJson<Saved>(pendingFile(back), { cooldowns: [] }).cooldowns?.length ?? 0, 0);
  await sleep(100);
  assert.equal(calls.length, 1, 'the dropped provider cooldown does not retry');
});

test('expired automatic outage waits fall back to manual handling, while manual retry-all still retries pending items', async (ctx) => {
  let reachable = false;
  const automatic = await fixture({ probe: async () => reachable, backoffMs: [10, 10], maxWaitMs: 50 });
  ctx.after(() => automatic.t.close());
  const ann = automatic.t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = automatic.t.topics.create({ title: 'Expired automatic outage' });
  const failed = await startInThread(automatic.t, automatic.calls, topic.id, ann);
  finish(failed.call, 'failed');
  await untilStatus(automatic.t, (value) => value.items.length === 1, 'outage pending');
  await sleep(70);
  reachable = true;
  await api(automatic.t, 'POST', '/api/recovery/probe');
  await until(() => !!notice(automatic.t, failKey(failed.messageId)), 'expired outage to become an individual manual card');
  assert.equal(automatic.calls.length, 1, 'expired automatic outage wait is not retried');
  assert.deepEqual((await status(automatic.t)).items, []);

  let manualReachable = false;
  const manual = await fixture({ probe: async () => manualReachable, backoffMs: [60_000], maxWaitMs: 50 });
  ctx.after(() => manual.t.close());
  const manualAnn = manual.t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const manualTopic = manual.t.topics.create({ title: 'Manual retry despite expiry' });
  const manualFailed = await startInThread(manual.t, manual.calls, manualTopic.id, manualAnn);
  finish(manualFailed.call, 'failed');
  await untilStatus(manual.t, (value) => value.items.length === 1, 'manual outage pending');
  await sleep(70);
  await api(manual.t, 'POST', '/api/recovery/retry-all');
  await until(() => manual.calls.length === 2, 'manual retry-all still retries an expired pending item');
  assert.equal(manual.t.a2a.live(manualTopic.id)[0]?.messageId, manualFailed.messageId);
  finish(manual.calls[1]!, 'completed');
});
