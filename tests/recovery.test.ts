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
import { bundleDigest, defaultOutagePolicy } from '../src/plugins/recovery/policy.ts';
import { networkReachable, parseEndpoints } from '../src/plugins/recovery/probe.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import { testDirectory, testHost, until, writePluginSettings } from './helpers.ts';

/** What recovery keeps about a failure, read from its own records: nothing else in the host asks it. */
type RecoveryHost = { home: string; host: { runtime: { get(name: 'store'): { db: { prepare(sql: string): { get(...args: string[]): unknown } } } } } };
const recoveryWaiting = (t: RecoveryHost, replyId: string, turnId: string) => {
  const file = join(t.home, 'data', 'recovery', 'pending.json');
  if (!existsSync(file)) return false;
  const saved = JSON.parse(readFileSync(file, 'utf8')) as { items?: { replyId: string; turnId: string }[]; candidates?: { replyId: string; turnId: string }[] };
  return [...saved.items ?? [], ...saved.candidates ?? []].some((item) => item.replyId === replyId && item.turnId === turnId);
};
const recoveryGaveUp = (t: RecoveryHost, replyId: string, turnId: string) =>
  !!t.host.runtime.get('store').db.prepare('SELECT 1 FROM recovery_gave_up WHERE turn_id = ? AND reply_id = ?').get(turnId, replyId);


// Probes take the proxy from the environment they are given; keep the developer's real proxy out of the host tests.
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
const probe = (urls: string[], env: Record<string, string> = {}, timeoutMs = 500) =>
  networkReachable({ endpoints: parseEndpoints(urls), timeoutMs, env, signal: new AbortController().signal });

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

  assert.equal(await probe([direct], { http_proxy: env.HTTP_PROXY, no_proxy: '*' }), true);
  assert.equal(requests.length, 2);
  assert.equal(targets.length, 3, 'lowercase names count, and NO_PROXY=* sends everything direct');
  assert.equal(await probe([direct], { HTTP_PROXY: 'not a proxy' }), true);
  assert.equal(targets.length, 4, 'a value that is not an address is ignored, as Node does');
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
type Status = { outage: boolean; lastProbeAt: number | null; nextProbeAt: number | null; items: { replyId: string; turnId: string }[] };
const owner = { kind: 'member', id: 'owner' } as const;
const failKey = (id: string) => 'member-health:' + id;
const manifestDir = fileURLToPath(new URL('../src/plugins/recovery', import.meta.url));
const api = async <T>(host: Host, method: string, path: string, body?: Record<string, unknown>): Promise<T> => {
  const response = await fetch(host.host.url + path, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json() as Promise<T>;
};
const status = (t: Host) => api<Status>(t, 'GET', '/api/recovery');
const pendingFile = (t: Host) => join(t.home, 'data', 'recovery', 'pending.json');
const notice = (t: Host, key: string): Notice | undefined => t.host.runtime.get('notices').list().find((item) => item.key === key);
const memberNotice = (t: Host, memberId: string): Notice | undefined =>
  t.host.runtime.get('notices').list().find((item) => item.group?.key === 'member-health:' + memberId);
const retryAction = (card: Notice) => card.actions!.find((action) => action.path?.endsWith('/retry'))!;
const finish = ({ input, emit }: Call, outcome: 'failed' | 'canceled' | 'completed') => {
  emit({ type: 'text', turn: input.turnId, delta: 'partial reply' });
  emit({ type: 'turn_end', turn: input.turnId, outcome, ...(outcome === 'failed' ? { error: 'network timeout' } : {}) });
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
  // The probe is injected; endpoints only need to be present so that probing is on.
  if (!readJson<{ endpoints?: unknown }>(join(home, 'data', 'recovery', 'settings.json'), {}).endpoints) {
    writePluginSettings(home, 'recovery', { endpoints: ['http://127.0.0.1:9/injected'] });
  }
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
    topicOptions: () => { throw new Error('unused'); },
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

test('plans see a failure waiting for the network as a failure, and its retry as progress', async (ctx) => {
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
  // Plans do not know recovery: a failed attempt is a failure, as it would be for a person, until it is retried.
  assert.equal((await plan(first)).activity?.kind, 'blocked');
  assert.equal((await plan(first)).activity?.reason, 'failure');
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
  // The network answers, so this failure is not recovery's: it stays with the member-health notice for the owner.
  await until(() => !recoveryWaiting(t, secondReplyId, input.turnId), 'the reachable probe to release the failure');
  for (let tries = 0; (await plan(second)).activity?.kind !== 'blocked'; tries++) {
    if (tries > 300) throw new Error('timed out waiting for the failure to appear as blocked');
    await sleep(10);
  }
  assert.deepEqual((await plan(second)).activity, { kind: 'blocked', reason: 'failure', detail: 'provider quota exceeded' });
  const failCard = notice(t, failKey(secondReplyId));
  assert.ok(failCard, 'the failure notifies the inbox through member health');
  assert.equal(failCard.open, 'chat-' + home.id + '/' + secondReplyId);
  assert.equal(failCard.group?.key, 'member-health:' + ann.id);
  assert.equal(calls.length, 3, 'a failure with the network up is not retried automatically');
});

test('a reachable probe leaves failures to member health: no automatic retry, no recovery card', async (ctx) => {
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
  assert.deepEqual(await entry.invoke('recovery.status', {}, credential), { outage: false, lastProbeAt: null, nextProbeAt: null, items: [] });
  await assert.rejects(entry.invoke('recovery.probe', {}, credential), { status: 403 });
  assert.equal(signals.length, 1, 'concurrent failures share one probe');
  assert.ok(recoveryWaiting(t, first.messageId, first.turnId), 'the failure waits for the probe');
  checked.resolve(true);
  await until(() => !recoveryWaiting(t, second.messageId, second.turnId), 'the reachable probe to release both');
  assert.equal(recoveryGaveUp(t, first.messageId, first.turnId), true);
  assert.deepEqual((await status(t)).items, []);
  assert.equal(notice(t, 'recovery.outage'), undefined);
  await sleep(40);
  assert.equal(calls.length, 2, 'nothing is retried automatically');
  assert.ok(notice(t, failKey(first.messageId)), 'the first failure keeps its member-health notice');
  assert.ok(notice(t, failKey(second.messageId)), 'the second failure keeps its member-health notice');
  assert.equal(t.host.runtime.get('notices').list().filter((item) => item.key?.startsWith('recovery.')).length, 0);
  const canceled = await reply(t, calls, a.id, ann, 'canceled');
  assert.equal(notice(t, failKey(canceled.messageId)), undefined);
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
  assert.ok(notice(t, failKey(first.messageId)), 'the failed retry is left to member health for manual handling');
  assert.equal(checks, countAtRecovery, 'the exhausted attempt is not probed again');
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
  const current = await status(t);
  assert.equal(current.lastProbeAt, probe.lastProbeAt);
  const expectedFrame = `event: recovery\ndata: ${JSON.stringify({ op: 'replace', items: [current] })}\n\n`;
  assert.ok(frames.includes(expectedFrame), 'probe pushes the GET /api/recovery status directly');
  assert.doesNotMatch(frames, /^event: recovery\.changed$/m);
});

test('the bundled configuration reload replaces endpoints and leaves pending replies to member health', async (test) => {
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
  const saveOutage = (overrides: Parameters<typeof defaultOutagePolicy>[0]) =>
    api(t, 'POST', '/api/recovery/policies', { policies: [defaultOutagePolicy(overrides)] });
  assert.deepEqual((await read()).fields.map(({ key }) => key), ['endpoints', 'probeTimeoutSeconds', 'runKeepDays']);
  assert.equal(existsSync(pendingFile(t)), false);
  await save({ endpoints: JSON.stringify(['http://127.0.0.1:' + port + '/health']), probeTimeoutSeconds: '1' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Reload' });
  const failed = await reply(t, calls, topic.id, ann, 'failed');
  await until(() => !!notice(t, 'recovery.outage'), 'the configured source to fail');
  assert.equal(visits, 1);

  await saveOutage({ enabled: false });
  assert.ok(notice(t, failKey(failed.messageId)));
  assert.equal(notice(t, 'recovery.outage'), undefined);
  assert.deepEqual((await status(t)).items, []);
  const next = await reply(t, calls, topic.id, ann, 'failed');
  assert.ok(notice(t, failKey(next.messageId)), 'with outage policy off, member health still notifies');
  assert.equal(t.messages.get(next.messageId)?.terminal?.status, 'failed');
  assert.equal(visits, 1);

  await saveOutage({ enabled: true });
  await save({ endpoints: '[]' });
  assert.equal((await api<{ reachable: boolean | null }>(t, 'POST', '/api/recovery/probe')).reachable, null);
  reachable = true;
  await save({ endpoints: JSON.stringify(['http://127.0.0.1:' + port + '/new']) });
  assert.equal((await api<{ reachable: boolean }>(t, 'POST', '/api/recovery/probe')).reachable, true);
  assert.equal(visits, 2);
  await t.close();
});

test('every failure gets one member-health notice that clears on retry, queue, delete, archive, roster or disable', async (ctx) => {
  const { t, calls } = await fixture({ probe: async () => true, backoffMs: [10_000] });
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
  const released = (replyId: string, turnId: string) =>
    until(() => !recoveryWaiting(t, replyId, turnId), 'the reachable probe to release the failure');

  // 1. Any failure -> one notice grouped by member, with jump, pause and retry; no recovery card when the network is up.
  const emptyTurn = await startTurn(topic.id, ann);
  emptyTurn.call.emit({ type: 'turn_end', turn: emptyTurn.turnId, outcome: 'failed', error: 'client stopped' });
  const emptyCard = notice(t, failKey(emptyTurn.messageId));
  assert.ok(emptyCard);
  assert.deepEqual(emptyCard.from, { kind: 'member', id: ann.id });
  assert.equal(emptyCard.group?.key, 'member-health:' + ann.id);
  assert.equal(emptyCard.open, 'chat-' + topic.id + '/' + emptyTurn.messageId);
  assert.match(emptyCard.text, /client stopped/);
  const retry = retryAction(emptyCard);
  assert.equal(retry.path, '/api/member-health/' + encodeURIComponent(ann.id) + '/retry');
  assert.deepEqual(retry.body, { attempts: [{ replyId: emptyTurn.messageId, turnId: emptyTurn.turnId }] });
  assert.ok(emptyCard.actions!.some((action) => action.path?.endsWith('/pause')));
  await released(emptyTurn.messageId, emptyTurn.turnId);
  assert.deepEqual((await status(t)).items, []);
  assert.equal(notice(t, 'recovery.outage'), undefined);

  // Clicking the retry action starts a retry and clears the notice; failing again replaces it with the new turnId.
  await api(t, 'POST', retry.path!, retry.body);
  await until(() => calls.length === 2, 'manual retry to dispatch');
  assert.equal(notice(t, failKey(emptyTurn.messageId)), undefined);
  const retriedTurnId = calls[1]!.input.turnId;
  calls[1]!.emit({ type: 'turn_end', turn: retriedTurnId, outcome: 'failed', error: 'unknown crash' });
  const replacedCard = notice(t, failKey(emptyTurn.messageId));
  assert.ok(replacedCard);
  assert.match(replacedCard.text, /unknown crash/);
  assert.deepEqual(retryAction(replacedCard).body, { attempts: [{ replyId: emptyTurn.messageId, turnId: retriedTurnId }] });
  await released(emptyTurn.messageId, retriedTurnId);

  // While the member is busy on another turn, retrying queues the attempt and immediately clears the notice.
  const busyTurn = await startTurn(topic.id, ann);
  const queued = await api<{ queued: string[] }>(t, 'POST', retryAction(replacedCard).path!, retryAction(replacedCard).body);
  assert.deepEqual(queued.queued, [emptyTurn.messageId]);
  assert.equal(notice(t, failKey(emptyTurn.messageId)), undefined);
  finish(busyTurn.call, 'completed');
  await until(() => calls.length === 4, 'queued retry to run after busy turn finishes');
  finish(calls[3]!, 'completed');
  await until(() => t.a2a.live(topic.id).length === 0, 'queued retry to complete');
  assert.equal(notice(t, failKey(emptyTurn.messageId)), undefined);

  // 2. Hidden & canceled turns never produce a notice.
  const hidden = await startTurn(topic.id, ann, [ann.id]);
  hidden.call.emit({ type: 'turn_end', turn: hidden.turnId, outcome: 'failed', error: 'secret error' });
  assert.equal(notice(t, failKey(hidden.messageId)), undefined);

  const canceled = await startTurn(topic.id, ann);
  canceled.call.emit({ type: 'turn_end', turn: canceled.turnId, outcome: 'canceled' });
  assert.equal(notice(t, failKey(canceled.messageId)), undefined);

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
});

test('failure notices still appear when outage policy is off and survive a recovery reload', async (ctx) => {
  const calls: Call[] = [];
  const t = await testHost(undefined, [controlled(calls)]);
  ctx.after(() => t.close());
  await api(t, 'POST', '/api/recovery/policies', { policies: [defaultOutagePolicy({ enabled: false })] });
  await api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates: { endpoints: '[]' } });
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
  assert.deepEqual(retryAction(notice(t, failKey(messageId))!).body, { attempts: [{ replyId: messageId, turnId }] });
});

test('a failure during an active outage joins the wait without another probe and retries when the network returns', async (ctx) => {
  let reachable = false, probes = 0;
  const { t, calls } = await fixture({ probe: async () => { probes++; return reachable; }, backoffMs: [60_000] });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Outage mix' });
  const other = t.topics.create({ title: 'Outage mix 2' });

  const netTurn = await reply(t, calls, topic.id, ann, 'failed');
  await until(() => !!notice(t, 'recovery.outage'), 'network outage to be confirmed');
  const probesBefore = probes;
  const later = await reply(t, calls, other.id, ann, 'failed');
  await untilStatus(t, (value) => value.items.length === 2, 'the later failure to join the outage');
  assert.equal(probes, probesBefore, 'the outage polls on its own schedule');
  assert.ok(notice(t, failKey(later.messageId)), 'member health notifies while recovery waits');

  reachable = true;
  await api(t, 'POST', '/api/recovery/probe');
  await until(() => calls.length === 4, 'both failures to retry in place');
  assert.equal(notice(t, failKey(netTurn.messageId)), undefined, 'the automatic retry clears the notice');
  assert.equal(notice(t, failKey(later.messageId)), undefined);
  finish(calls[2]!, 'completed');
  finish(calls[3]!, 'completed');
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
  const deadline = performance.now() + 5_000;
  for (;;) {
    const value = await status(t);
    if (check(value)) return value;
    if (performance.now() > deadline) throw new Error('Timed out waiting for ' + message);
    await sleep(10);
  }
};
const failTurn = ({ input, emit }: Call, error: string) => {
  emit({ type: 'turn_end', turn: input.turnId, outcome: 'failed', error });
};
async function startInThread(t: Host, calls: Call[], topicId: string, member: Member, content = 'work in a floor') {
  const start = calls.length;
  const root = t.a2a.send({ topicId, from: owner, targets: [member.id], content, threadable: true }).message;
  await until(() => calls.length > start, 'the turn to reach the client');
  const live = t.a2a.live(topicId).find((item) => item.memberId === member.id)!;
  return { root, call: calls[start]!, messageId: live.messageId, turnId: live.turnId };
}

test('new floor progress cancels outage recovery, while unrelated or non-progress messages do not', async (ctx) => {
  let reachable = false;
  const { t, calls } = await fixture({ probe: async () => reachable, backoffMs: [20, 20], maxWaitMs: 60_000 });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'recovery-test' });
  const carol = t.members.save({ name: 'Carol', handle: 'carol', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Floor guards' });

  // Different-floor progress, system notes and failed replies do not cancel the wait.
  const first = await startInThread(t, calls, topic.id, ann);
  failTurn(first.call, 'quota exhausted');
  await untilStatus(t, (value) => value.items.some((item) => item.replyId === first.messageId), 'first outage wait');
  t.a2a.send({ topicId: topic.id, from: owner, content: 'another floor', threadable: true });
  t.messages.publish({ topicId: topic.id, from: { kind: 'system', id: 'test' }, content: 'system note', replyTo: first.root.id });
  t.a2a.send({ topicId: topic.id, from: { kind: 'system', id: 'test' }, targets: [bob.id], content: 'bob tries in the floor', replyTo: first.root.id, visibility: [bob.id, owner.id] });
  await until(() => t.a2a.live(topic.id).some((item) => item.memberId === bob.id), 'bob failure turn to start');
  const failedBobTurn = t.a2a.live(topic.id).find((item) => item.memberId === bob.id)!;
  await until(() => calls.some((call) => call.input.turnId === failedBobTurn.turnId), 'bob turn to reach the client');
  failTurn(calls.find((call) => call.input.turnId === failedBobTurn.turnId)!, 'bob quota');
  await untilStatus(t, (value) => value.items.length === 2, 'bob failure to join the wait');
  assert.ok((await status(t)).items.some((item) => item.replyId === first.messageId));
  t.messages.publish({ topicId: topic.id, from: owner, content: 'human progress', replyTo: first.root.id });
  await untilStatus(t, (value) => !value.items.some((item) => item.replyId === first.messageId), 'human progress in the floor to cancel the wait');

  // A completed member reply in the same floor also cancels the wait.
  const completedTopic = t.topics.create({ title: 'Completed floor guard' });
  const second = await startInThread(t, calls, completedTopic.id, ann);
  failTurn(second.call, 'quota exhausted');
  await untilStatus(t, (value) => value.items.some((item) => item.replyId === second.messageId), 'second outage wait');
  t.a2a.send({ topicId: completedTopic.id, from: { kind: 'system', id: 'test' }, targets: [carol.id], content: 'carol please answer', replyTo: second.root.id, visibility: [carol.id, owner.id] });
  await until(() => t.a2a.live(completedTopic.id).some((item) => item.memberId === carol.id), 'carol completion turn to start');
  const bobTurn = t.a2a.live(completedTopic.id).find((item) => item.memberId === carol.id)!;
  await until(() => calls.some((call) => call.input.turnId === bobTurn.turnId), 'carol turn to reach the client');
  finish(calls.find((call) => call.input.turnId === bobTurn.turnId)!, 'completed');
  await untilStatus(t, (value) => !value.items.some((item) => item.replyId === second.messageId), 'completed member reply to cancel the wait');

  // A member that reads the floor and says nothing leaves an empty reply. That is not progress: the wait stays.
  const quietTopic = t.topics.create({ title: 'Quiet floor guard' });
  const quiet = await startInThread(t, calls, quietTopic.id, ann);
  failTurn(quiet.call, 'quota exhausted');
  await untilStatus(t, (value) => value.items.some((item) => item.replyId === quiet.messageId), 'quiet outage wait');
  t.a2a.send({ topicId: quietTopic.id, from: { kind: 'system', id: 'test' }, targets: [carol.id], content: 'carol, only if needed', replyTo: quiet.root.id, visibility: [carol.id, owner.id] });
  await until(() => t.a2a.live(quietTopic.id).some((item) => item.memberId === carol.id), 'carol quiet turn to start');
  const quietTurn = t.a2a.live(quietTopic.id).find((item) => item.memberId === carol.id)!;
  await until(() => calls.some((call) => call.input.turnId === quietTurn.turnId), 'carol quiet turn to reach the client');
  calls.find((call) => call.input.turnId === quietTurn.turnId)!.emit({ type: 'turn_end', turn: quietTurn.turnId, outcome: 'completed' });
  await until(() => !t.a2a.live(quietTopic.id).some((item) => item.memberId === carol.id), 'carol quiet turn to settle');
  await sleep(40);
  assert.equal(recoveryWaiting(t, quiet.messageId, quiet.turnId), true, 'an empty reply does not cancel the wait');
  t.messages.publish({ topicId: quietTopic.id, from: owner, content: 'handled', replyTo: quiet.root.id });
  await untilStatus(t, (value) => !value.items.some((item) => item.replyId === quiet.messageId), 'owner progress to cancel the quiet wait');

  // Network outage recovery is pruned by the same floor progress and does not retry when connectivity returns.
  const beforeNetwork = calls.length;
  const networkTopic = t.topics.create({ title: 'Network floor guard' });
  const network = await startInThread(t, calls, networkTopic.id, ann);
  finish(network.call, 'failed');
  await untilStatus(t, (value) => value.items.some((item) => item.replyId === network.messageId), 'network failure to enter outage recovery');
  t.messages.publish({ topicId: networkTopic.id, from: owner, content: 'handled in the floor', replyTo: network.root.id });
  await untilStatus(t, (value) => !value.items.some((item) => item.replyId === network.messageId), 'floor progress to prune outage pending');
  assert.equal(recoveryGaveUp(t, network.messageId, network.turnId), true);
  reachable = true;
  await api(t, 'POST', '/api/recovery/probe');
  await sleep(80);
  assert.ok(!calls.slice(beforeNetwork + 1).some((call) => call.topicId === networkTopic.id), 'the progressed network failure is not retried');
});

test('an outage item that is expired or floor-advanced is dropped without an automatic retry', async (ctx) => {
  const maxWaitMs = 50;
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let reachable = false;
  const { t, calls } = await fixture({ probe: async () => reachable, backoffMs: [60_000], maxWaitMs });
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
  finish(calls.find((call) => call.input.turnId === carolTurn.turnId)!, 'completed');
  const afterProgress = await untilStatus(t, (value) => value.items.length === 1, 'floor progress to remove the second wait');
  assert.equal(afterProgress.items[0]?.replyId, first.messageId);

  ctx.mock.timers.tick(maxWaitMs + 1);
  reachable = true;
  const beforeProbe = calls.length;
  await api(t, 'POST', '/api/recovery/probe');
  await untilStatus(t, (value) => value.items.length === 0, 'expired wait to leave the queue');
  assert.equal(calls.length, beforeProbe, 'neither the expired nor the floor-advanced outage item is retried automatically');
  assert.ok(notice(t, failKey(first.messageId)), 'the expired failure stays with its member-health notice for manual handling');
});

test('afterSeq ignores floor messages predating an in-place second failure', async (ctx) => {
  const { t, calls } = await fixture({ probe: async () => false, backoffMs: [60_000], maxWaitMs: 60_000 });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Reused sequence' });
  const first = await startInThread(t, calls, topic.id, ann);
  failTurn(first.call, 'first quota failure');
  await untilStatus(t, (value) => value.items.some((item) => item.replyId === first.messageId), 'first failure to wait for the network');
  t.messages.publish({ topicId: topic.id, from: owner, content: 'context before the second attempt', replyTo: first.root.id });
  t.a2a.retry(topic.id, first.messageId, first.turnId);
  await until(() => calls.length === 2, 'the in-place retry to start');
  const secondTurnId = calls[1]!.input.turnId;
  failTurn(calls[1]!, 'second quota failure');
  await until(() => recoveryWaiting(t, first.messageId, secondTurnId), 'second failure to wait for the network');
  assert.equal((await status(t)).items.length, 1, 'the older human message does not block the second failure');
});

test('expired automatic outage waits fall back to manual handling, while manual retry-all still retries pending items', async (ctx) => {
  const maxWaitMs = 50;
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let reachable = false;
  const automatic = await fixture({ probe: async () => reachable, backoffMs: [60_000], maxWaitMs });
  ctx.after(() => automatic.t.close());
  const ann = automatic.t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = automatic.t.topics.create({ title: 'Expired automatic outage' });
  const failed = await startInThread(automatic.t, automatic.calls, topic.id, ann);
  finish(failed.call, 'failed');
  await untilStatus(automatic.t, (value) => value.items.length === 1, 'outage pending');
  ctx.mock.timers.tick(maxWaitMs + 1);
  reachable = true;
  await api(automatic.t, 'POST', '/api/recovery/probe');
  await until(() => !!notice(automatic.t, failKey(failed.messageId)), 'expired outage to become an individual manual card');
  assert.equal(automatic.calls.length, 1, 'expired automatic outage wait is not retried');
  assert.deepEqual((await status(automatic.t)).items, []);

  const manual = await fixture({ probe: async () => false, backoffMs: [60_000], maxWaitMs });
  ctx.after(() => manual.t.close());
  const manualAnn = manual.t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const manualTopic = manual.t.topics.create({ title: 'Manual retry despite expiry' });
  const manualFailed = await startInThread(manual.t, manual.calls, manualTopic.id, manualAnn);
  finish(manualFailed.call, 'failed');
  await untilStatus(manual.t, (value) => value.items.length === 1, 'manual outage pending');
  ctx.mock.timers.tick(maxWaitMs + 1);
  await api(manual.t, 'POST', '/api/recovery/retry-all');
  await until(() => manual.calls.length === 2, 'manual retry-all still retries an expired pending item');
  assert.equal(manual.t.a2a.live(manualTopic.id)[0]?.messageId, manualFailed.messageId);
  finish(manual.calls[1]!, 'completed');
});

test('work handed over or paused from member health while the network is down is not retried when it returns', async (ctx) => {
  let online = false;
  const { t, calls } = await fixture({ probe: async () => online, backoffMs: [60_000] });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'recovery-test' });
  const a = t.topics.create({ title: 'handed' }), b = t.topics.create({ title: 'skipped' });
  t.topics.update(b.id, { members: [ann.id] });
  const handed = await reply(t, calls, a.id, ann, 'failed');
  const skipped = await reply(t, calls, b.id, ann, 'failed');
  await untilStatus(t, (value) => value.items.length === 2, 'both failures to wait in the outage');
  const newest = t.host.runtime.get('notices').list().find((card) => card.group?.key === 'member-health:' + ann.id && card.group?.actions)!;
  const handoff = newest.group!.actions!.find((action) => action.path?.endsWith('/handoff'))!;
  const result = await api<{ handed: string[]; skipped: { replyId: string }[] }>(t, 'POST', handoff.path!, { ...handoff.body, to: bob.id });
  assert.deepEqual(result.handed, [handed.messageId]);
  assert.deepEqual(result.skipped.map(({ replyId }) => replyId), [skipped.messageId]);
  assert.deepEqual((await status(t)).items.map(({ replyId }) => replyId), [skipped.messageId], 'the handed attempt stops waiting');
  await until(() => calls.length === 3, 'Bob starts');
  finish(calls[2]!, 'completed');

  online = true;
  await api(t, 'POST', '/api/recovery/probe');
  await until(() => calls.length === 4, 'the skipped work retries');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(calls.length, 4, 'Ann does not redo the handed work');
  assert.ok(t.a2a.live(b.id).some((live) => live.messageId === skipped.messageId && live.memberId === ann.id));
  finish(calls[3]!, 'completed');
});

test('a new failure in a member group leaves the older notices and their times alone', async (ctx) => {
  const { t, calls } = await fixture({ probe: async () => true });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const group = () => t.host.runtime.get('notices').list().filter((card) => card.group?.key === 'member-health:' + ann.id);
  for (const title of ['A', 'B']) await reply(t, calls, t.topics.create({ title }).id, ann, 'failed');
  const before = group().map(({ id, at }) => [id, at]);
  const third = await reply(t, calls, t.topics.create({ title: 'C' }).id, ann, 'failed');
  assert.deepEqual(group().map(({ id, at }) => [id, at]).slice(0, 2), before);
  const newest = [...group()].sort((x, y) => y.at - x.at)[0]!;
  assert.equal(newest.key, failKey(third.messageId));
  assert.equal((newest.group!.actions!.at(-1)!.body!.attempts as unknown[]).length, 3);
});

for (const via of ['pause', 'handoff-and-pause'] as const) {
  test(`pausing from one failure notice covers every topic and refuses a stale view: ${via}`, async (ctx) => {
    const { t, calls } = await fixture({ probe: async () => false, backoffMs: [60_000] });
    ctx.after(() => t.close());
    const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
    const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
    t.config.set('settings', 'a2a.defaultMember', bob.id);
    const scopes = ['A', 'B', 'C'].map((title) => t.topics.create({ title }));
    const card = (replyId: string) => t.host.runtime.get('notices').list().find((notice) => notice.key === failKey(replyId))!;
    const action = (replyId: string) => card(replyId).actions!.find((one) => one.path!.endsWith(via === 'pause' ? '/pause' : '/handoff'))!;
    const body = (replyId: string) => ({ ...action(replyId).body, ...(via === 'pause' ? {} : { to: bob.id, pause: true }) });
    const first = await reply(t, calls, scopes[0]!.id, ann, 'failed');
    await reply(t, calls, scopes[1]!.id, ann, 'failed');
    const seenBeforeC = body(first.messageId);
    await reply(t, calls, scopes[2]!.id, ann, 'failed');
    const stale = await fetch(t.host.url + action(first.messageId).path!, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(seenBeforeC) });
    assert.equal(stale.status, 409, 'a view that missed the third failure is refused');
    assert.equal(t.members.get(ann.id)?.enabled, true);
    await api(t, 'POST', action(first.messageId).path!, body(first.messageId));
    assert.equal(t.members.get(ann.id)?.enabled, false);
    const handoffs = scopes.map((topic) => t.messages.page(topic.id).filter((message) => message.from.id === 'recovery' && message.to.includes(bob.id)).length);
    assert.deepEqual(handoffs, [1, 1, 1], 'every topic\'s work is handed over');
    assert.deepEqual((await status(t)).items, []);
  });
}

test('a handoff that also pauses hands over only the confirmed attempts, not a failure the owner dismissed', async (ctx) => {
  const { t, calls } = await fixture({ probe: async () => true });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const carol = t.members.save({ name: 'Carol', handle: 'carol', adapter: 'echo' });
  t.config.set('settings', 'a2a.defaultMember', carol.id);
  const scopes = ['A', 'B', 'C'].map((title) => t.topics.create({ title }));
  const failed = [];
  for (const topic of scopes) failed.push(await reply(t, calls, topic.id, ann, 'failed'));
  await api(t, 'DELETE', '/api/notices/' + notice(t, failKey(failed[2]!.messageId))!.id);
  const handoff = notice(t, failKey(failed[0]!.messageId))!.actions!.find((action) => action.path!.endsWith('/handoff'))!;
  assert.equal((handoff.body!.current as unknown[]).length, 2);
  await api(t, 'POST', handoff.path!, { ...handoff.body, to: bob.id, pause: true });
  const handed = scopes.map((topic) => t.messages.page(topic.id).filter((message) => message.from.id === 'recovery')
    .map((message) => message.to.map((id) => t.members.get(id)?.name)));
  assert.deepEqual(handed, [[['Bob']], [['Carol']], []]);
});

test('recovery pushes its GET /api/recovery status directly without forwarding recovery.changed to consoles', async (ctx) => {
  const { t, calls } = await fixture({ probe: async () => false, backoffMs: [60_000] });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'recovery push' });
  const pushes: Array<{ op: string; items?: Status[] }> = [];
  let legacyConsolePushes = 0;
  let internalEvents = 0;
  t.watchPush('recovery', (payload) => pushes.push(payload as { op: string; items?: Status[] }));
  t.watchPush('recovery.changed', () => void legacyConsolePushes++);
  t.host.runtime._listen('recovery.changed', () => void internalEvents++);

  await reply(t, calls, topic.id, ann, 'failed');
  await untilStatus(t, (value) => value.outage && value.items.length === 1, 'outage state recorded');
  const outageSnapshot = await status(t);
  assert.deepEqual(pushes.at(-1), { op: 'replace', items: [outageSnapshot] });
  assert.ok(internalEvents > 0, 'host-internal recovery.changed event still emits for plugins such as plans');

  await api(t, 'POST', '/api/recovery/cancel');
  const clearedSnapshot = await status(t);
  assert.deepEqual(pushes.at(-1), { op: 'replace', items: [clearedSnapshot] });
  assert.equal(clearedSnapshot.outage, false);
  assert.deepEqual(clearedSnapshot.items, []);
  assert.equal(legacyConsolePushes, 0, 'legacy recovery.changed signal is no longer forwarded to consoles');
});

test('a plan handed over from a failed turn settles only its assignment; the rest is retried alone, also after a reload', async (ctx) => {
  let online = false;
  const { t, calls } = await fixture({ probe: async () => online, backoffMs: [60_000] });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const home = t.topics.create({ title: 'Work' });
  const source = t.messages.publish({ topicId: home.id, from: owner, content: 'Where the plan came from' });
  t.a2a.hold(true);
  const { id: planId } = await api<{ id: string }>(t, 'POST', '/api/topics/' + home.id + '/plans', { title: 'Plan work', message: source.id });
  await api(t, 'POST', '/api/plans/' + planId + '/start', { topic: home.id, member: ann.id });
  const other = t.a2a.send({ topicId: home.id, from: owner, targets: [ann.id], content: 'OTHER WORK in the same turn' }).message;
  t.a2a.hold(false);
  await until(() => calls.length === 1, 'one turn with both');
  const failed = t.a2a.live(home.id)[0]!;
  const assignment = failed.delivered.find((id) => id !== other.id)!;
  assert.deepEqual(new Set(failed.delivered), new Set([assignment, other.id]));
  assert.notEqual(assignment, source.id, 'the plan was handed over by its own message, not where it came from');
  finish(calls[0]!, 'failed');
  await untilStatus(t, (value) => value.items.length === 1, 'the failure to wait in the outage');

  // Reassigning the plan settles only its old assignment on Ann's failed turn; member-health is decoupled from plans
  // and hands off the whole failed turn, whereas plans itself owns settling its reassigned assignment via a2a.settleFailed.
  await api(t, 'PATCH', '/api/plans/' + planId, { member: bob.id });
  const waiting = () => t.a2a.pending({ topicId: home.id, memberId: ann.id }).map(({ messageId }) => messageId);
  // The plan's old assignment is settled for Ann; the other work of that turn is not. (Plans may tell her of the move.)
  assert.ok(!waiting().includes(assignment), 'the plan assignment is settled for Ann');
  assert.ok(waiting().includes(other.id), 'the other work of the failed turn is still hers');
  assert.deepEqual((await status(t)).items.map(({ replyId }) => replyId), [failed.messageId], 'the other work still waits');

  await t.host.runtime.reload('recovery');
  assert.deepEqual((await status(t)).items.map(({ replyId }) => replyId), [failed.messageId], 'and still after a reload');
  online = true;
  await api(t, 'POST', '/api/recovery/probe');
  // Plans may have told Ann of the move in an ordinary turn of her own; the retry is the turn on the failed reply.
  const retried = () => t.a2a.live(home.id).find((live) => live.memberId === ann.id && live.messageId === failed.messageId);
  const finished = new Set<string>();
  await until(() => {
    for (const live of t.a2a.live(home.id)) {
      const call = calls.find((one) => one.input.turnId === live.turnId);
      if (live.memberId === ann.id && live.messageId !== failed.messageId && call && !finished.has(live.turnId)) {
        finished.add(live.turnId);
        finish(call, 'completed');
      }
    }
    return !!retried() && calls.some((call) => call.input.turnId === retried()!.turnId);
  }, 'Ann retries the failed reply');
  const retry = calls.find((call) => call.input.turnId === retried()!.turnId)!;
  assert.deepEqual(retried()!.delivered, [other.id]);
  assert.match(retry.input.text, /OTHER WORK in the same turn/, 'the retry states what is left');
  assert.doesNotMatch(retry.input.text, /接着刚才中断/, 'a narrowed retry is replayed, not continued');
  finish(retry, 'completed');
});

test('a handoff refuses an attempt whose retry is already queued: no second assignment, nothing settled', async (ctx) => {
  const { t, calls } = await fixture({ probe: async () => false, backoffMs: [60_000] });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'queued' });
  const failed = await reply(t, calls, topic.id, ann, 'failed');
  const card = notice(t, failKey(failed.messageId))!;
  const handoff = card.actions!.find((action) => action.path?.endsWith('/handoff'))!;
  // Ann is busy here, so a retry of the failed attempt waits in the queue.
  t.a2a.send({ topicId: topic.id, from: owner, targets: [ann.id], content: 'something else first' });
  await until(() => calls.length === 2, 'Ann busy');
  assert.ok('queued' in t.a2a.retry(topic.id, failed.messageId, failed.turnId));
  const response = await fetch(t.host.url + handoff.path!, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...handoff.body, to: bob.id }) });
  const result = await response.json() as { handed?: string[]; skipped?: unknown[] };
  assert.ok(response.status === 409 || (result.handed ?? []).length === 0, JSON.stringify(result));
  assert.equal(t.messages.page(topic.id).filter((m) => m.from.id === 'recovery' && m.to.includes(bob.id)).length, 0, 'Bob gets nothing');
  assert.ok(t.a2a.pending({ topicId: topic.id, memberId: ann.id }).length > 0, 'Ann still owes the work');
  finish(calls[1]!, 'completed');
});

const handoffOf = (card: Notice) => card.actions!.find((action) => action.path?.endsWith('/handoff'))!;
const handedTo = (t: Host, topicId: string, memberId: string) =>
  t.messages.page(topicId).filter((m) => m.from.id === 'recovery' && m.to.includes(memberId)).map((m) => m.content);
const waitingFor = (t: Host, topicId: string, memberId: string) => t.a2a.pending({ topicId, memberId }).map(({ messageId }) => messageId);
const liveOf = (t: Host, topicId: string, memberId: string) => t.a2a.live(topicId).find((live) => live.memberId === memberId);

test('a handoff gives only what the failed attempt still owes: a deferred input the next turn took stays with its member', async (ctx) => {
  const { t, calls } = await fixture({ probe: async () => false, backoffMs: [60_000] });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'deferred' });
  t.a2a.hold(true);
  const x = t.a2a.send({ topicId: topic.id, from: owner, targets: [ann.id], content: 'X to hand over' }).message;
  const y = t.a2a.send({ topicId: topic.id, from: owner, targets: [ann.id], content: 'Y put off' }).message;
  t.a2a.hold(false);
  await until(() => calls.length === 1, 'one turn with both');
  const failed = liveOf(t, topic.id, ann.id)!;
  assert.deepEqual(failed.delivered, [x.id, y.id]);
  t.a2a.defer(topic.id, ann.id, [y.id]);
  finish(calls[0]!, 'failed');
  await until(() => calls.length === 2, 'the next turn takes Y');
  assert.deepEqual(liveOf(t, topic.id, ann.id)!.delivered, [y.id]);

  const handoff = handoffOf(notice(t, failKey(failed.messageId))!);
  const result = await api<{ handed: string[] }>(t, 'POST', handoff.path!, { ...handoff.body, to: bob.id });
  assert.deepEqual(result.handed, [failed.messageId]);
  const handed = handedTo(t, topic.id, bob.id);
  assert.equal(handed.length, 1);
  assert.ok(handed[0]!.includes(x.id) && !handed[0]!.includes(y.id), handed[0]);
  const waiting = waitingFor(t, topic.id, ann.id);
  assert.ok(!waiting.includes(x.id), 'X went to Bob');
  assert.ok(waiting.includes(y.id), 'Y stays with the turn that has it');
  finish(calls[1]!, 'completed');
});

test('a handoff skips a failure that no longer owes anything: its input settled, or taken by reading now', async (ctx) => {
  const { t, calls } = await fixture({ probe: async () => false, backoffMs: [60_000] });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  for (const how of ['settled', 'read now'] as const) {
    const topic = t.topics.create({ title: how });
    const failed = await reply(t, calls, topic.id, ann, 'failed');
    const [input] = waitingFor(t, topic.id, ann.id);
    const handoff = handoffOf(notice(t, failKey(failed.messageId))!);
    let taken: ReturnType<typeof liveOf>;
    if (how === 'settled') assert.equal(t.a2a.markRead(topic.id, ann.id, input), 1);
    else {
      const start = calls.length;
      await t.a2a.readNow(topic.id, ann.id);
      await until(() => calls.length > start, 'a new reply reads it now');
      taken = liveOf(t, topic.id, ann.id);
      assert.deepEqual(taken?.delivered, [input]);
    }
    const result = await api<{ handed: string[]; skipped: { replyId: string }[] }>(t, 'POST', handoff.path!, { ...handoff.body, to: bob.id });
    assert.deepEqual(result.handed, [], how);
    assert.deepEqual(result.skipped.map(({ replyId }) => replyId), [failed.messageId], how);
    assert.deepEqual(handedTo(t, topic.id, bob.id), [], how + ': Bob gets nothing');
    if (how === 'settled') assert.deepEqual(waitingFor(t, topic.id, ann.id), []);
    else {
      assert.deepEqual(waitingFor(t, topic.id, ann.id), [input], 'the new reply still has it');
      assert.deepEqual(liveOf(t, topic.id, ann.id), taken);
      finish(calls.at(-1)!, 'completed');
    }
  }
});

test('an old failure card cannot reassign a plan whose assignment a newer attempt of its member took', async (ctx) => {
  const { t, calls } = await fixture({ probe: async () => false, backoffMs: [60_000] });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const home = t.topics.create({ title: 'Work' });
  const source = t.messages.publish({ topicId: home.id, from: owner, content: 'Plan first agreed here' });
  const { id: planId } = await api<{ id: string }>(t, 'POST', '/api/topics/' + home.id + '/plans', { title: 'Transfer case', message: source.id });
  await api(t, 'POST', '/api/plans/' + planId + '/start', { topic: home.id, member: ann.id });
  await until(() => calls.length === 1, 'the assignment reaches Ann');
  const [assignment] = liveOf(t, home.id, ann.id)!.delivered;
  finish(calls[0]!, 'failed');
  await until(() => !!memberNotice(t, ann.id), 'the failure notice');
  const handoff = handoffOf(memberNotice(t, ann.id)!);
  await t.a2a.readNow(home.id, ann.id);
  await until(() => calls.length === 2, 'a new reply reads the assignment now');
  assert.ok(liveOf(t, home.id, ann.id)!.delivered.includes(assignment!));

  const result = await api<{ handed: string[] }>(t, 'POST', handoff.path!, { ...handoff.body, to: bob.id });
  assert.deepEqual(result.handed, []);
  assert.equal((await api<{ assignee?: string }>(t, 'GET', '/api/plans/' + planId)).assignee, ann.id, 'the plan stays with Ann');
  assert.equal(t.messages.page(home.id).filter((m) => m.to.includes(bob.id)).length, 0, 'Bob gets nothing');
  assert.ok(waitingFor(t, home.id, ann.id).includes(assignment!), 'the new reply still has the assignment');
  finish(calls[1]!, 'completed');
});

test('changing recovery outage settings and outage policy applies live without reloading the plugin, dropping services/routes, or losing failure cache', async (ctx) => {
  const calls: Call[] = [];
  const port = await listen(ctx, createServer((_req, res) => res.writeHead(204).end()));
  const t = await testHost(undefined, [controlled(calls)]);
  ctx.after(() => t.close());
  const save = (updates: Record<string, string>) => api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates });
  const saveOutage = (overrides: Parameters<typeof defaultOutagePolicy>[0]) =>
    api(t, 'POST', '/api/recovery/policies', { policies: [defaultOutagePolicy(overrides)] });
  await saveOutage({ enabled: false });
  await save({ endpoints: '[]' });

  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topicA = t.topics.create({ title: 'Cache A' });
  const topicB = t.topics.create({ title: 'Cache B' });
  const failed = await reply(t, calls, topicA.id, ann, 'failed');
  await new Promise((resolve) => setTimeout(resolve, 15));
  const beforeComplete = calls.length;
  t.a2a.send({ topicId: topicB.id, from: owner, content: 'healthy follow-up', targets: [ann.id] });
  await until(() => calls.length > beforeComplete, 'healthy turn reaches Ann');
  const liveB = t.a2a.live(topicB.id).find((item) => item.memberId === ann.id)!;
  finish(calls[beforeComplete]!, 'completed');
  assert.equal(t.messages.get(liveB.messageId)?.status, 'completed');
  const failedNotice = notice(t, failKey(failed.messageId))!;
  assert.ok(failedNotice);

  const memberHealthBefore = t.host.runtime.get('memberHealth');
  const pdlRevision = async () => ((await api<{ plugin: string; revision: string }[]>(t, 'GET', '/api/console/pdl'))
    .find((row) => row.plugin === 'recovery')!).revision;
  const revBefore = await pdlRevision();
  const pluginEvents: { name: string; kind: string }[] = [];
  const unlisten = t.host.runtime._listen('plugin.changed', (event) => {
    pluginEvents.push(event as { name: string; kind: string });
  });
  const pdlPushes: unknown[] = [];
  const unwatchPdl = t.watchPush('console.pdl', (change) => pdlPushes.push(change));
  ctx.after(() => { unlisten(); unwatchPdl(); });

  await save({
    endpoints: JSON.stringify(['http://127.0.0.1:' + port + '/health']),
    probeTimeoutSeconds: '2',
  });
  await saveOutage({ enabled: true, maxAttemptsPerReply: 3, maxWaitMinutes: 120 });
  await saveOutage({ enabled: false });
  await saveOutage({ enabled: true });
  await save({ probeTimeoutSeconds: '4' });

  assert.equal(t.host.runtime.get('memberHealth'), memberHealthBefore, 'memberHealth service is not torn down on config or policy edit');
  assert.equal(await pdlRevision(), revBefore, '#recovery PDL fragment revision is untouched');
  assert.deepEqual(pdlPushes, [], 'console.pdl emits zero churn so #recovery stays mounted');
  assert.deepEqual(
    pluginEvents.filter((event) => event.name === 'recovery').map((event) => event.kind),
    ['configured', 'configured'],
    'only configured events fire, never reloaded',
  );

  // Dismissing the earlier failure still clears immediately because lastCompletedAt survived in memory.
  await api(t, 'DELETE', '/api/notices/' + failedNotice.id);
  assert.equal(t.host.runtime.get('memberHealth').status(ann.id, owner.id).state, 'ok');
});

test('updating endpoints or outage policy during an active outage reconciles live without plugin reload', async (ctx) => {
  const calls: Call[] = [];
  const deadPort = await listen(ctx, createServer((req) => req.socket.destroy()));
  let liveVisits = 0;
  const livePort = await listen(ctx, createServer((_req, res) => { liveVisits++; res.writeHead(204).end(); }));
  const t = await testHost(undefined, [controlled(calls)]);
  ctx.after(() => t.close());
  const save = (updates: Record<string, string>) => api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates });
  const saveOutage = (overrides: Parameters<typeof defaultOutagePolicy>[0]) =>
    api(t, 'POST', '/api/recovery/policies', { policies: [defaultOutagePolicy(overrides)] });
  const reloaded: unknown[] = [];
  const unlisten = t.host.runtime._listen('plugin.changed', (event) => {
    const change = event as { name: string; kind: string };
    if (change.name === 'recovery' && change.kind === 'reloaded') reloaded.push(change);
  });
  ctx.after(unlisten);

  await save({ endpoints: JSON.stringify(['http://127.0.0.1:' + deadPort + '/dead']), probeTimeoutSeconds: '1' });
  await saveOutage({ enabled: true, maxAttemptsPerReply: 1 });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topicA = t.topics.create({ title: 'Outage swap endpoint' });
  const topicB = t.topics.create({ title: 'Outage disable policy' });

  // 1. Failure enters outage against deadPort, then fixing endpoints to livePort recovers and auto-retries in place.
  const first = await reply(t, calls, topicA.id, ann, 'failed');
  await until(() => !!notice(t, 'recovery.outage'), 'first failure enters outage');
  await save({ endpoints: JSON.stringify(['http://127.0.0.1:' + livePort + '/live']) });
  await until(() => calls.length === 2, 'switching to a reachable endpoint triggers automatic retry', 6_000);
  assert.equal(liveVisits >= 1, true);
  assert.equal(t.a2a.live(topicA.id)[0]?.messageId, first.messageId);
  assert.equal(notice(t, 'recovery.outage'), undefined);

  // Raise maxAttemptsPerReply from 1 -> 2 live, fail the retried attempt again, and confirm the same reply is still eligible.
  await save({ endpoints: JSON.stringify(['http://127.0.0.1:' + deadPort + '/dead']) });
  await saveOutage({ enabled: true, maxAttemptsPerReply: 2 });
  finish(calls[1]!, 'failed');
  await until(() => !!notice(t, 'recovery.outage'), 'raising maxAttemptsPerReply live lets the same reply re-enter outage');
  assert.deepEqual((await status(t)).items.map((item) => item.replyId), [first.messageId]);

  // 2. Disabling the outage policy during an active outage drops pending items, clears recovery.outage, and keeps member-health notice.
  await saveOutage({ enabled: false });
  assert.equal((await status(t)).outage, false);
  assert.deepEqual((await status(t)).items, []);
  assert.equal(notice(t, 'recovery.outage'), undefined);
  assert.ok(notice(t, failKey(first.messageId)));

  // Re-enabling the outage policy with maxAttemptsPerReply: 1 and hitting a fresh failure in topicB still works without reload.
  await saveOutage({ enabled: true, maxAttemptsPerReply: 1 });
  const second = await reply(t, calls, topicB.id, ann, 'failed');
  await until(() => !!notice(t, 'recovery.outage'), 'fresh failure re-enters outage under re-enabled policy');
  assert.deepEqual((await status(t)).items.map((item) => item.replyId), [second.messageId]);
  assert.deepEqual(reloaded, [], 'no plugin reload occurred across any config or policy transition');
});

test('legacy settings.json outage fields migrate cleanly into default network-outage-retry policy', async (ctx) => {
  // 1) Fresh host with only legacy settings.json inherits maxAutoRetries + maxWaitMinutes without writing policies.json.
  const home1 = testDirectory('recovery-legacy-fresh-');
  writePluginSettings(home1, 'recovery', { endpoints: [], maxAutoRetries: 3, maxWaitMinutes: 90 });
  const t1 = await testHost(home1);
  ctx.after(() => t1.close());
  const pol1 = await api<{ approved: boolean; policies: Array<{ id: string; enabled: boolean; guard: { maxAttemptsPerReply: number }; actions: Array<{ kind: string; maxWaitMinutes?: number }> }> }>(t1, 'GET', '/api/recovery/policies');
  assert.equal(pol1.approved, true);
  assert.equal(pol1.policies.length, 1);
  assert.equal(pol1.policies[0]!.id, 'network-outage-retry');
  assert.equal(pol1.policies[0]!.enabled, true);
  assert.equal(pol1.policies[0]!.guard.maxAttemptsPerReply, 3);
  assert.deepEqual(pol1.policies[0]!.actions, [{ kind: 'wait_network_retry', maxWaitMinutes: 90 }]);

  // 2) Existing approved policies.json + legacy settings.json (exact 4170 upgrade path):
  //    prepends network-outage-retry with inherited settings, keeps approved=true, and cleans retired settings keys.
  const home2 = testDirectory('recovery-legacy-approved-');
  writePluginSettings(home2, 'recovery', { endpoints: [], maxAutoRetries: 2, maxWaitMinutes: 120, autoRetry: true });
  const existingBundle = {
    policies: [{
      id: 'agy-failover', enabled: true, dryRun: false,
      when: { path: 'issue.quotaFull', equals: true },
      actions: [{ kind: 'switch_credential', retry: true }],
      guard: { adapters: ['agy'], maxAttemptsPerReply: 1, cooldownSeconds: 3600 },
    }],
  };
  writeJson(join(home2, 'data', 'recovery', 'policies.json'), {
    bundle: existingBundle,
    approved: { by: 'owner', at: Date.now(), digest: bundleDigest(existingBundle) },
  });
  const t2 = await testHost(home2);
  ctx.after(() => t2.close());
  const pol2 = await api<{ approved: boolean; policies: Array<{ id: string; guard: { maxAttemptsPerReply: number }; actions: Array<{ kind: string; maxWaitMinutes?: number }> }> }>(t2, 'GET', '/api/recovery/policies');
  assert.equal(pol2.approved, true);
  assert.deepEqual(pol2.policies.map((p) => p.id), ['network-outage-retry', 'agy-failover']);
  assert.equal(pol2.policies[0]!.guard.maxAttemptsPerReply, 2);
  assert.deepEqual(pol2.policies[0]!.actions, [{ kind: 'wait_network_retry', maxWaitMinutes: 120 }]);
  const cleanedSettings = readJson<Record<string, unknown>>(join(home2, 'data', 'recovery', 'settings.json'), {});
  assert.equal('autoRetry' in cleanedSettings, false);
  assert.equal('maxAutoRetries' in cleanedSettings, false);
  assert.equal('maxWaitMinutes' in cleanedSettings, false);
  assert.deepEqual(cleanedSettings.endpoints, []);

  // 3) Legacy approved policy whose issue.reason literal contains "networkUnreachable" MUST NOT skip default outage migration.
  const home3 = testDirectory('recovery-legacy-literal-');
  writePluginSettings(home3, 'recovery', { endpoints: [], maxAutoRetries: 2, maxWaitMinutes: 90, autoRetry: true });
  const literalBundle = {
    policies: [{
      id: 'legacy-alert', enabled: true, dryRun: false,
      when: { path: 'issue.reason', contains: 'networkUnreachable' },
      actions: [{ kind: 'notify' }],
      guard: { adapters: ['agy'], maxAttemptsPerReply: 1, cooldownSeconds: 60 },
    }],
  };
  writeJson(join(home3, 'data', 'recovery', 'policies.json'), {
    bundle: literalBundle,
    approved: { by: 'owner', at: Date.now(), digest: bundleDigest(literalBundle) },
  });
  const t3 = await testHost(home3);
  ctx.after(() => t3.close());
  const pol3 = await api<{ approved: boolean; policies: Array<{ id: string; guard: { maxAttemptsPerReply: number }; actions: Array<{ kind: string; maxWaitMinutes?: number }> }> }>(t3, 'GET', '/api/recovery/policies');
  assert.equal(pol3.approved, true);
  assert.deepEqual(pol3.policies.map((p) => [p.id, p.guard.maxAttemptsPerReply]), [['network-outage-retry', 2], ['legacy-alert', 1]]);
  assert.deepEqual(pol3.policies[0]!.actions, [{ kind: 'wait_network_retry', maxWaitMinutes: 90 }]);
  const cleanedSettings3 = readJson<Record<string, unknown>>(join(home3, 'data', 'recovery', 'settings.json'), {});
  assert.equal('maxAutoRetries' in cleanedSettings3, false);
});

test('exhausting outage retry limit still probes and blocks fallback to a later generic retry while offline', async (ctx) => {
  let reachable = false;
  let probes = 0;
  const { t, calls } = await fixture({
    probe: async () => {
      probes += 1;
      return reachable;
    },
    backoffMs: [60_000],
  });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const topic = t.topics.create({ title: 'Outage cap then generic retry' });

  await api(t, 'POST', '/api/recovery/policies', {
    policies: [
      defaultOutagePolicy({ enabled: true, maxAttemptsPerReply: 1 }),
      {
        id: 'generic-retry', enabled: true, dryRun: false,
        when: { path: 'issue.topicId', exists: true },
        actions: [{ kind: 'retry' }],
        guard: { topicIds: [topic.id], maxAttemptsPerReply: 1, cooldownSeconds: 60 },
      },
    ],
  });

  // 1) First failure while offline -> probe #1 (false) -> waits in outage.
  await reply(t, calls, topic.id, ann, 'failed');
  await until(() => !!notice(t, 'recovery.outage'), 'entered outage on first failure');
  assert.equal(probes, 1);
  assert.equal(calls.length, 1);

  // 2) Network recovers -> probe #2 (true) -> automatic retry #1 starts turn 2 (exhausting outage cap 1/1).
  reachable = true;
  await api(t, 'POST', '/api/recovery/probe');
  await until(() => calls.length === 2, 'automatic outage retry dispatched');
  assert.equal(probes, 2);

  // 3) Network drops again -> turn 2 fails -> MUST probe #3 (false), hit exhausted outage policy exclusively,
  //    and NEVER fall through to generic-retry while still offline.
  reachable = false;
  finish(calls[1]!, 'failed');
  await until(() => probes === 3, 'third probe confirms still offline before evaluating later generic policy');
  await sleep(120);
  assert.equal(probes, 3);
  assert.equal(calls.length, 2, 'no third adapter call while still offline');
});
