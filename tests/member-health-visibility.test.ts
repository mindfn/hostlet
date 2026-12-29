// Review regressions from Dex (@codex), review of 36bed01: tmp/dex-unify-36bed01/visibility.test.ts.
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
import { testDirectory, testHost, until, writePluginSettings } from './helpers.ts';

// Exercise the process/home precedence without sending requests through the developer's real proxy.
const proxyVars = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'];
for (const name of proxyVars) delete process.env[name];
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


test('a failure muted by reply key stays outside a batch handoff after an in-place retry fails', async ctx => {
  const { t, calls } = await fixture({ probe: async () => true });
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topics = ['A', 'B', 'C'].map(title => t.topics.create({title}));
  const c = await reply(t, calls, topics[2].id, ann, 'failed');
  const item = notice(t, failKey(c.messageId))!;
  const muted = await api<{ key: string }>(t, 'POST', '/api/notices/' + item.id + '/mute', {scope:'item'});
  assert.equal(muted.key, item.key);
  t.a2a.retry(topics[2].id, c.messageId, c.turnId);
  await until(() => calls.length === 2, 'retry from original reply to reach the client');
  finish(calls[1], 'failed');
  const a = await reply(t, calls, topics[0].id, ann, 'failed');
  const b = await reply(t, calls, topics[1].id, ann, 'failed');
  const visible = (await api<Notice[]>(t, 'GET', '/api/notices')).filter(n => n.group?.key === item.group?.key);
  assert.deepEqual(visible.map(n => n.key).sort(), [failKey(a.messageId), failKey(b.messageId)].sort());
  const handoff = visible.at(-1)!.group!.actions!.find(action => action.path!.endsWith('/handoff'))!;
  const result = await api<{ feedback: string }>(t,'POST',handoff.path!,{...handoff.body,to:bob.id,pause:false});
  const handed = topics.map(topic => t.messages.page(topic.id).filter(m=>m.from.id==='recovery').map(m=>m.to.map(id=>t.members.get(id)?.name)));
  console.log(JSON.stringify({muted:muted.key,visible:visible.map(n=>n.key),batch:(handoff.body!.attempts as { replyId: string }[]).map(a=>a.replyId),feedback:result.feedback,handed}));
  assert.deepEqual(handed, [[['Bob']],[['Bob']],[]]);
});
