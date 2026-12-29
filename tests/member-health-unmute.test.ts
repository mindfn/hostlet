// Review regressions from Dex (@codex): a failure hidden by a mute stays handled after the mute is lifted.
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
import { echoAdapter } from '../tests/fixtures/echo-adapter.ts';
import { readPluginPackage } from '../src/core/plugins/plugin-manifest.ts';
import { recoveryPlugin } from '../src/plugins/recovery/index.ts';
import { networkReachable, parseEndpoints } from '../src/plugins/recovery/probe.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import { testDirectory, testHost, until, writePluginSettings } from '../tests/helpers.ts';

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

for (const mode of ['pause','handoff-pause','new-failure','category'] as const) {
  test('unmuting receives only new notices and the freshly loaded actions work: ' + mode, async ctx => {
    const { t, calls } = await fixture({ probe: async () => true });
    ctx.after(() => t.close());
    const ann = t.members.save({ name:'Ann', handle:'ann', adapter:'recovery-test' });
    const bob = t.members.save({ name:'Bob', handle:'bob', adapter:'echo' });
    const carol = t.members.save({ name:'Carol', handle:'carol', adapter:'echo' });
    t.config.set('settings','a2a.defaultMember',carol.id);
    const [a,b,c,d] = ['A','B','C','D'].map(title=>t.topics.create({title}));
    const failed = await reply(t,calls,c.id,ann,'failed');
    const item = notice(t,failKey(failed.messageId))!;
    const muted = await api<{id:string}>(t,'POST','/api/notices/'+item.id+'/mute',{scope:mode==='category'?'category':'item'});
    const cards = async () => (await api<Notice[]>(t,'GET','/api/notices')).filter(n=>n.group?.key===item.group?.key);
    const topicsOf = (rows: Notice[]) => rows.map(n=>[a,b,c,d].find(topic=>n.open?.includes(topic.id))?.title);
    if (mode==='category') {
      await reply(t,calls,b.id,ann,'failed');
    } else {
      t.a2a.retry(c.id,failed.messageId,failed.turnId);
      await until(()=>calls.length===2,'retry C');
      finish(calls[1]!, 'failed');
      await reply(t,calls,a.id,ann,'failed');
      await reply(t,calls,b.id,ann,'failed');
    }
    const before = topicsOf(await cards());
    assert.deepEqual(before,mode==='category'?[]:['A','B']);
    await api(t,'DELETE','/api/notices/muted/'+muted.id);
    const fresh = await cards();
    assert.deepEqual(topicsOf(fresh),before);
    if (mode==='new-failure'||mode==='category') {
      await reply(t,calls,d.id,ann,'failed');
      const current = await cards();
      const expected = [...before,'D'];

      assert.deepEqual(topicsOf(current),expected);
      return;
    }
    const send = async (list: Notice[]) => {
      const action = mode==='pause' ? list[0]!.group!.actions!.find(a=>a.path?.endsWith('/pause'))! :
        list[0]!.actions!.find(a=>a.path?.endsWith('/handoff'))!;
      const body = {...action.body,...(mode==='pause'?{}:{pause:true,to:bob.id})};
      const res = await fetch(t.host.url+action.path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
      return {http:res.status,body:await res.json()};
    };
    const first=await send(fresh);
    const refreshed=await cards();
    const retry = first.http===409 ? await send(refreshed) : undefined;
    const handed = [a,b,c].map(topic=>t.messages.page(topic.id).filter(m=>m.from.id==='recovery').map(m=>m.to.map(id=>t.members.get(id)?.name)));

    assert.equal(first.http,200);
    assert.deepEqual(handed,[[[mode==='pause'?'Carol':'Bob']],[['Carol']],[]]);
  });
}

test('restart keeps the suppressed attempt as a health fact, and the next attempt can notify', async ctx => {
  const first = await fixture({probe:async()=>true});
  const {t,calls} = first;
  const ann = t.members.save({name:'Ann',handle:'ann',adapter:'recovery-test'});
  const c = t.topics.create({title:'C'});
  const failed=await reply(t,calls,c.id,ann,'failed');
  const key=failKey(failed.messageId);
  const muted=await api<{id:string}>(t,'POST','/api/notices/'+notice(t,key)!.id+'/mute',{scope:'item'});
  t.a2a.retry(c.id,failed.messageId,failed.turnId);
  await until(()=>calls.length===2,'retry C during mute');
  finish(calls[1]!,'failed');
  const mutedTurn=calls[1]!.input.turnId;
  assert.equal(notice(t,key),undefined);
  const home=t.home;
  await t.close(true);
  const path=join(home,'data','recovery','failures.json');
  const records=readJson<{turnId:string;dismissed?:true}[]>(path,[]);
  const suppressed=records.find(r=>r.turnId===mutedTurn)!;
  assert.ok(suppressed);
  assert.equal(suppressed.dismissed,true);
  const second=await fixture({probe:async()=>true},home);
  ctx.after(()=>second.t.close());
  const host=second.t;
  assert.equal(notice(host,key),undefined);
  await api(host,'DELETE','/api/notices/muted/'+muted.id);
  host.topics.update(c.id,{title:'C renamed'});
  const replayed=!!notice(host,key);
  const health=host.host.runtime.get('memberHealth').status(ann.id,owner.id).failures.some(it=>it.turnId===mutedTurn);
  host.a2a.retry(c.id,failed.messageId,mutedTurn);
  await until(()=>second.calls.length===1,'retry C again after unmute');
  finish(second.calls[0]!,'failed');
  const newNotified=(retryAction(notice(host,key)!).body as { attempts: { turnId: string }[] }).attempts[0]!.turnId===second.calls[0]!.input.turnId;
  assert.deepEqual({replayed,health,newNotified},{replayed:false,health:true,newNotified:true});
});
