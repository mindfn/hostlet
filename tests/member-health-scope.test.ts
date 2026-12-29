// Review regressions from Dex (@codex), review of 36bed01: tmp/dex-unify-36bed01/scope.test.ts.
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


for (const mode of ['retry', 'pause', 'handoff-pause', 'old-handoff', 'old-retry'] as const) {
  test('operations cover only the visible notices: ' + mode, async ctx => {
    const { t, calls } = await fixture({ probe: async () => true });
    ctx.after(() => t.close());
    const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'recovery-test' });
    const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
    const carol = t.members.save({ name: 'Carol', handle: 'carol', adapter: 'echo' });
    t.config.set('settings','a2a.defaultMember',carol.id);
    const topics = ['A','B','C'].map(title => t.topics.create({ title }));
    const failures = [];
    for (const topic of topics) failures.push(await reply(t,calls,topic.id,ann,'failed'));
    const item = notice(t,failKey(failures[2].messageId))!;
    const actionSet = item.group!.actions!;
    const stale = mode.startsWith('old-');
    if (stale) {
      await api(t,'DELETE','/api/notices/'+item.id);
    } else {
      await api(t,'POST','/api/notices/'+item.id+'/mute',{scope:'item'});
      t.a2a.retry(topics[2].id, failures[2].messageId, failures[2].turnId);
      await until(() => calls.length === 4, 'retry C');
      finish(calls[3],'failed');
    }
    const visible = (await api<Notice[]>(t,'GET','/api/notices')).filter(n=>n.group?.key===item.group?.key);
    assert.equal(visible.length,2);
    const actions = (stale ? actionSet : mode==='handoff-pause' ? visible[0]!.actions : visible[0]!.group!.actions)!;
    const action=actions.find(a=>a.path!.endsWith('/'+(mode.includes('handoff')?'handoff':mode.endsWith('retry')?'retry':'pause')));
    const body: Record<string, unknown> & { attempts: unknown[]; current?: unknown[] }={...action!.body as { attempts: unknown[] },...(mode.includes('handoff')?{to:bob.id,pause:mode==='handoff-pause'}:{})};
    const response=await fetch(t.host.url+action!.path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    const result=await response.json() as { feedback?: string };
    const handled = topics.map(topic=>({topic:topic.title, handoff:t.messages.page(topic.id).filter(m=>m.from.id==='recovery').map(m=>m.to.map(id=>t.members.get(id)?.name)),live:t.a2a.live(topic.id).some(turn=>turn.memberId===ann.id)}));
    console.log(JSON.stringify({mode,visible:visible.length,attempts:body.attempts.length,current:body.current?.length,http:response.status,feedback:result.feedback,handled}));
    assert.deepEqual(handled[2],{topic:'C',handoff:[],live:false});
  });
}
