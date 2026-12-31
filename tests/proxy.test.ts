import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setEnv } from '#platform';
import { layerEnv, spawnEnv, startChild, withLoopback } from '../src/core/spawn.ts';
import type { Adapter, QuotaContext, StartInput } from '../src/core/types.ts';
import { mention, testHost, until } from './helpers.ts';

const SPELLINGS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'].flatMap((name) => [name, name.toLowerCase()]);
/** Each test starts from no proxy at all, whatever the developer's shell has. */
const setProxyEnv = (env: Record<string, string> = {}) => {
  // Removed first, then set: on Windows both spellings are one variable, and removing the other would take it away.
  for (const name of SPELLINGS) delete process.env[name];
  Object.assign(process.env, env);
};
setProxyEnv();
const readProxyEnv = () => SPELLINGS.map((name) => process.env[name]);

async function fakeProxy(t: TestContext) {
  const tunnels: string[] = [];
  const server = createServer((_req, res) => res.writeHead(502).end());
  server.on('connect', (req, socket) => {
    tunnels.push(req.url!);
    socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { address: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, tunnels };
}

test('a proxy variable is one name in either case, the nearest layer wins and removals carry through', () => {
  const host = { PATH: '/bin', https_proxy: 'http://low.example', HTTPS_PROXY: 'http://up.example', HTTP_PROXY: 'http://host.example' };
  const env = layerEnv(host, { http_proxy: 'http://near.example' });
  assert.equal(env.PATH, '/bin');
  assert.deepEqual([env.HTTPS_PROXY, env.https_proxy], ['http://low.example', 'http://low.example'], 'within a layer lowercase wins');
  assert.deepEqual([env.HTTP_PROXY, env.http_proxy], ['http://near.example', 'http://near.example'], 'a layer replaces both spellings below');
  const direct = layerEnv({ HTTP_PROXY: undefined, HTTPS_PROXY: undefined }, { NO_PROXY: '.corp' });
  const stacked = layerEnv(host, direct);
  for (const name of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy']) {
    assert.ok(Object.hasOwn(stacked, name) && stacked[name] === undefined, `${name} stays removed`);
  }
  assert.equal(stacked.no_proxy, '.corp');
});

test('a layer replaces a variable spelled in another case on Windows only', () => {
  const set = (platform: NodeJS.Platform) => {
    const env: NodeJS.ProcessEnv = { Path: 'host', KEEP: '1' };
    setEnv(env, 'PATH', 'member', platform);
    return env;
  };
  assert.deepEqual(set('win32'), { KEEP: '1', PATH: 'member' });
  assert.deepEqual(set('linux'), { Path: 'host', KEEP: '1', PATH: 'member' });
  assert.deepEqual(layerEnv({ Path: 'host', KEEP: '1' }, { PATH: 'member' }), set(process.platform));
  assert.equal(Object.entries(layerEnv({ Token: 'host' }, { TOKEN: undefined })).some(([, value]) => value === 'host'), process.platform !== 'win32');
});

test('a proxied environment keeps loopback direct without repeating it', () => {
  assert.deepEqual(withLoopback({ NO_PROXY: '.corp' }), { NO_PROXY: '.corp' }, 'nothing is proxied');
  assert.equal(withLoopback({ HTTPS_PROXY: 'http://p', NO_PROXY: '.corp' }).no_proxy, '.corp,localhost,127.0.0.1,::1');
  assert.equal(withLoopback({ ALL_PROXY: 'socks5://p' }).NO_PROXY, 'localhost,127.0.0.1,::1');
  assert.equal(withLoopback({ HTTPS_PROXY: 'http://p', NO_PROXY: '*' }).NO_PROXY, '*');
  assert.equal(withLoopback({ HTTPS_PROXY: 'http://p', no_proxy: '127.0.0.1,localhost,::1' }).no_proxy, '127.0.0.1,localhost,::1');
  const spawned = spawnEnv({ HTTPS_PROXY: 'http://p', HOME: undefined });
  assert.equal(spawned.NO_PROXY, 'localhost,127.0.0.1,::1', 'every way the host starts a child keeps loopback direct');
  assert.equal(Object.hasOwn(spawned, 'HOME'), false, 'and drops what a layer removed');
});

test('a child gets the nearest proxy in both spellings, nothing that was removed, and loopback direct', async (t) => {
  setProxyEnv({ https_proxy: 'http://process.example:1', HTTP_PROXY: 'http://process.example:2' });
  t.after(() => setProxyEnv());
  const lines: string[] = [];
  const script = `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(SPELLINGS)}.map((n) => [n, process.env[n] ?? null]))))`;
  const child = startChild(process.execPath, ['-e', script], {
    cwd: process.cwd(), env: { HTTPS_PROXY: 'http://near.example:3', http_proxy: undefined, no_proxy: '.corp' }, onLine: (line) => lines.push(line),
  });
  await child.exited;
  const loopback = '.corp,localhost,127.0.0.1,::1';
  assert.deepEqual(JSON.parse(lines.join('')), {
    HTTP_PROXY: null, http_proxy: null, HTTPS_PROXY: 'http://near.example:3', https_proxy: 'http://near.example:3',
    ALL_PROXY: null, all_proxy: null, NO_PROXY: loopback, no_proxy: loopback,
  });
});

test('a child gets a proxy the host has in either spelling', (t) => {
  t.after(() => setProxyEnv());
  for (const name of ['HTTPS_PROXY', 'https_proxy']) {
    setProxyEnv({ [name]: 'http://host.example:1' });
    const env = spawnEnv();
    assert.deepEqual([env.HTTPS_PROXY, env.https_proxy], ['http://host.example:1', 'http://host.example:1'], name);
  }
  // As the network settings leave it: written in both spellings, which are one variable on Windows.
  setProxyEnv({ HTTPS_PROXY: 'http://settings.example:1', https_proxy: 'http://settings.example:1' });
  assert.equal(spawnEnv().HTTPS_PROXY, 'http://settings.example:1');
});

test('system proxy settings apply to the host at once, fall back to the starting environment and are undone on stop', async (t) => {
  const proxy = await fakeProxy(t);
  setProxyEnv({ https_proxy: 'http://started.example:1' });
  t.after(() => setProxyEnv());
  const started = readProxyEnv();
  const h = await testHost();
  t.after(() => h.close());
  assert.equal(process.env.HTTPS_PROXY, 'http://started.example:1', 'the starting value counts in either spelling');
  h.config.set('settings', 'HTTP_PROXY', proxy.address);
  h.config.set('settings', 'HTTPS_PROXY', proxy.address);
  assert.deepEqual([process.env.http_proxy, process.env.HTTPS_PROXY], [proxy.address, proxy.address]);
  await assert.rejects(fetch('http://outside.test/ready'));
  assert.deepEqual(proxy.tunnels, ['outside.test:80'], 'the host\'s own requests take the system proxy');
  assert.equal((await fetch(h.host.url + '/api/keys')).status, 200, 'loopback stays direct');
  assert.equal(proxy.tunnels.length, 1);
  h.config.set('settings', 'HTTPS_PROXY', 'http://user:topsecret@[bad');
  const hostLog = readFileSync(join(h.home, 'logs', 'host.log'), 'utf8');
  assert.match(hostLog, /\[proxy\].*ERR_PROXY_INVALID_CONFIG/, 'an unusable address is reported');
  assert.doesNotMatch(hostLog, /topsecret/, 'without the address itself');
  h.config.set('settings', 'HTTPS_PROXY', null);
  assert.equal(process.env.https_proxy, 'http://started.example:1', 'clearing a setting goes back to the starting value');
  await h.close();
  assert.equal(process.env.https_proxy, 'http://started.example:1');
  assert.deepEqual(readProxyEnv(), started, 'stopping restores the environment exactly');
  assert.equal(process.env.http_proxy, undefined);
  await assert.rejects(fetch('http://outside.test/ready', { signal: AbortSignal.timeout(2_000) }));
  assert.equal(proxy.tunnels.length, 1, 'and puts the host\'s own requests back as they were');
});

test('a proxy the host was started with in upper case only stays while it runs and after it stops', async (t) => {
  setProxyEnv({ HTTPS_PROXY: 'http://started.example:1' });
  t.after(() => setProxyEnv());
  const started = readProxyEnv();
  const h = await testHost();
  t.after(() => h.close());
  assert.deepEqual([process.env.HTTPS_PROXY, process.env.https_proxy], ['http://started.example:1', 'http://started.example:1']);
  h.config.set('settings', 'HTTPS_PROXY', 'http://set.example:2');
  h.config.set('settings', 'HTTPS_PROXY', null);
  assert.equal(process.env.HTTPS_PROXY, 'http://started.example:1');
  await h.close();
  assert.deepEqual(readProxyEnv(), started);
});

test('a credential proxy goes beneath the member env, and direct removes the host proxy', async (t) => {
  setProxyEnv({ HTTPS_PROXY: 'http://host.example:1', HTTP_PROXY: 'http://host.example:1' });
  t.after(() => setProxyEnv());
  const h = await testHost();
  t.after(() => h.close());
  const starts: StartInput[] = [];
  const quotas: QuotaContext[] = [];
  let quotaFails = false;
  const adapter: Adapter = {
    title: 'Proxy fixture', protocols: ['openai'],
    applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
    quota: async (context) => {
      quotas.push(context!);
      if (quotaFails) throw new Error(`tunnel through ${context?.memberEnv?.HTTPS_PROXY} refused`);
      return [];
    },
    open({ emit }) {
      return {
        async start(input) { starts.push(input); return 'proxy-session-' + starts.length; },
        send(input) { emit({ type: 'turn_end', turn: input.turnId, outcome: 'completed' }); },
        async interrupt() {}, answer() {}, async stop() {},
      };
    },
  };
  h.registerAdapter('proxy-fixture', adapter);
  const entry = h.host.runtime.get('entry');
  const { id } = await entry.invoke('keys.save', { name: 'Gateway', protocol: 'openai', apiKey: 'sk-fixture' }) as { id: string };
  const saved = 'http://user:secret@credential.example:2';
  const shown = await entry.invoke('keys.proxy_set', { id, proxy: saved }) as { proxy?: string };
  assert.equal(shown.proxy, 'http://user:****@credential.example:2', 'lists mask the password');
  await entry.invoke('keys.proxy_set', { id, proxy: shown.proxy });
  const stored = () => (JSON.parse(readFileSync(join(h.home, 'data', 'keys', 'keys.json'), 'utf8')) as { id: string; proxy?: string }[]).find((one) => one.id === id);
  assert.equal(stored()?.proxy, saved, 'the masked address sent back keeps the saved one');
  for (const [raw, masked] of [
    ['http://user:p@ss:word@credential.example:2/p@th?q=@1', 'http://user:****@credential.example:2/p@th?q=@1'],
    ['socks5://user:p\\ss@credential.example:1080', 'socks5://user:****@credential.example:1080'],
  ] as const) {
    const res = await entry.invoke('keys.proxy_set', { id, proxy: raw }) as { proxy?: string };
    assert.equal(res.proxy, masked, `masks password in ${raw}`);
    await entry.invoke('keys.proxy_set', { id, proxy: res.proxy });
    assert.equal(stored()?.proxy, raw, `round-trips masked ${raw}`);
  }
  await entry.invoke('keys.proxy_set', { id, proxy: saved });
  await assert.rejects(entry.invoke('keys.proxy_set', { id, proxy: 'ftp://nowhere' }), /代理地址/);

  await entry.invoke('keys.quota', { name: 'proxy-fixture', key: id, fresh: true });
  assert.equal(quotas.at(-1)?.memberEnv?.HTTPS_PROXY, saved, 'a credential\'s quota read uses its proxy');
  assert.deepEqual(quotas.at(-1)?.key, { protocol: 'openai', apiKey: 'sk-fixture' });
  quotaFails = true;
  await assert.rejects(entry.invoke('keys.quota', { name: 'proxy-fixture', key: id, fresh: true }), (error: Error) => {
    assert.doesNotMatch(error.message, /secret/, 'a quota error does not show the proxy password');
    return true;
  });
  quotaFails = false;

  const member = h.members.save({ name: 'Ann', handle: 'ann', adapter: 'proxy-fixture', key: id, env: { https_proxy: 'http://member.example:3' } });
  const topic = h.topics.create({ title: 'proxy' });
  h.say(topic.id, `${mention('ann')} first`);
  const turns = (n: number) => until(() => !h.a2a.live(topic.id).length && h.a2a.turns(topic.id).length === n, `turn ${n} to finish`);
  await turns(1);
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0]!.key, { protocol: 'openai', apiKey: 'sk-fixture' }, 'an API key that carries variables is still a key');
  assert.equal(starts[0]!.env, undefined);
  assert.equal(starts[0]!.memberEnv?.HTTPS_PROXY, 'http://member.example:3', 'the member env wins over the credential');
  assert.equal(starts[0]!.memberEnv?.http_proxy, saved, 'the credential wins over the host');

  await entry.invoke('keys.proxy_set', { id, proxy: 'direct' });
  await until(() => !h.instances.list().some((instance) => instance.memberId === member.id), 'the idle instance to stop');
  h.say(topic.id, `${mention('ann')} second`);
  await turns(2);
  assert.equal(starts.length, 2, 'the changed proxy started a fresh instance');
  const direct = starts[1]!.memberEnv!;
  assert.ok(Object.hasOwn(direct, 'HTTP_PROXY') && direct.HTTP_PROXY === undefined, 'direct removes the host proxy');
  assert.equal(direct.HTTPS_PROXY, 'http://member.example:3');
});

test('an account takes a proxy the same way and answers with its account record', async (t) => {
  const h = await testHost();
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  const account = await entry.invoke('keys.account_add', { adapter: 'kimi', name: 'Work' }) as { id: string; dir: string };
  for (const proxy of ['direct', 'direct', null]) {
    const answer = await entry.invoke('keys.proxy_set', { id: account.id, proxy }) as { id: string; dir?: string; adapterTitle?: string; proxy?: string };
    assert.equal(answer.dir, account.dir, `${proxy} answers with the account record, changed or not`);
    assert.ok(answer.adapterTitle);
    assert.equal(answer.proxy, proxy ?? undefined);
  }
});
