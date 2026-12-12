import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Plugin } from '../src/runtime/runtime.ts';
import { object } from '../src/core/ops.ts';
import type { Card } from '../src/core/types.ts';
import { testHost, until } from './helpers.ts';

const state: { runs: string[]; version: number; pendingFlip?: Promise<string> } = { runs: [], version: 1 };

const demo: Plugin = {
  name: 'consent-demo',
  needs: ['entry'],
  start(ctx) {
    const entry = ctx.get('entry');
    const what = object({ what: { type: 'string' } }, ['what']);
    ctx.effect(entry.group('demo', 'owner consent'));
    ctx.effect(entry.op({
      name: 'demo.flip', about: 'flip', input: what, http: ['POST', '/api/demo/flip'], agent: 'approve',
      bind: ({ what }) => `${what}|v${state.version}`,
      run: ({ what }) => { state.runs.push(`flip ${what}`); return state.pendingFlip ?? 'flipped'; },
    }));
    ctx.effect(entry.op({
      name: 'demo.label', about: 'label this topic', input: object({ topicId: { type: 'string' }, label: { type: 'string' } }, ['topicId', 'label']),
      http: ['POST', '/api/demo/label'], agent: 'approve', topic: 'topicId',
      bind: ({ topicId, label }) => JSON.stringify([topicId, label]),
      run: ({ label }) => { state.runs.push(`label ${label}`); return label; },
    }));
    ctx.effect(entry.op({
      name: 'demo.fail', about: 'fails', input: what, http: ['POST', '/api/demo/fail'], agent: 'approve',
      bind: ({ what }) => what, run: () => { throw new Error('demo failed'); },
    }));
    ctx.effect(entry.op({
      name: 'demo.loose', about: 'no snapshot', input: what, http: ['POST', '/api/demo/loose'], agent: 'approve',
      run: () => { state.runs.push('loose'); return 'ok'; },
    }));
    ctx.effect(entry.op({
      name: 'demo.secret', about: 'needs a secret', input: object({ key: { type: 'string', secret: true } }),
      http: ['POST', '/api/demo/secret'], agent: 'approve', bind: () => 'secret', run: () => { state.runs.push('secret'); return 'ok'; },
    }));
    ctx.effect(entry.op({
      name: 'demo.rules', about: 'changes who approves', http: ['POST', '/api/demo/rules'], agent: 'approve', bind: () => 'rules',
      consent: () => '审批规则只能由机主在卡上确认',
      run: () => { state.runs.push('rules'); return 'ok'; },
    }));
  },
};

const channels: Record<string, import('../src/core/members.ts').PluginMember> = {};
const im: Plugin = {
  name: 'owner-im',
  needs: ['members', 'a2a'],
  start(ctx) {
    const members = ctx.get('members');
    channels.mine = members.register(ctx, { namespace: 'mine', name: '我的私聊', handle: 'mine-im', ownerChannel: true, receive: () => {} });
    channels.group = members.register(ctx, { namespace: 'group', name: '群聊', handle: 'group-im' });
  },
};

async function consentHost(home?: string) {
  state.runs = [];
  state.version = 1;
  const t = await testHost(home, [demo, im]);
  const ann = t.members.list().find((one) => one.handle === 'ann') ?? t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.list().find((one) => one.handle === 'bob') ?? t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.list().find((one) => one.title === 't') ?? t.topics.create({ title: 't' });
  const entry = t.host.runtime.get('entry');
  const cards = t.host.runtime.get('cards');
  const card = (id: string) => cards.get(id)!.parts[0] as Card;
  const as = (member: typeof ann) => ({ member, topicId: topic.id, why: 'test' });
  /** Run an operation as a member; refusals come back as their message. */
  const call = async (name: string, args: object, member = ann) => {
    try {
      return String(await entry.say(name, args, as(member)));
    } catch (error) {
      return `ERR ${(error as Error).message}`;
    }
  };
  const ask = async (name: string, args: object, member = ann) => {
    const reply = await call(name, args, member);
    const found = cards.pending({ topicId: topic.id }).find((one) => reply.includes(one.id));
    assert.ok(found, reply);
    return found.id;
  };
  /** The owner says something in the console, replying to a message. */
  const say = async (content: string, place: { replyTo?: string; quote?: string; thread?: string; targets?: string[] } = {}) => {
    const res = await fetch(`${t.host.url}/api/topics/${topic.id}/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: t.host.url },
      body: JSON.stringify({ content, targets: [], ...place }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return (JSON.parse(text) as { message: { id: string; to: string[] } }).message;
  };
  const consent = (id: string, member = ann) => call('host.approval_consent', { consent: id }, member);
  const outcome = async (id: string) => { await until(() => !!card(id).outcome, `outcome of ${id}`); return card(id).outcome!; };
  return { ...t, ann, bob, topic, entry, cards, card, call, ask, say, consent, outcome };
}

for (const method of ['PATCH','DELETE']) test('revocation is reflected on the source card: '+method,async suite=>{
  const t=await consentHost(); suite.after(()=>t.close());
  const id=await t.ask('schedule.create',{when:{kind:'once',at:Date.now()+3600000},op:'demo.flip',args:{what:'a'}});
  await t.consent((await t.say('可以',{replyTo:id})).id);
  const start=await t.outcome(id);
  assert.equal(start.pending,true);
  const url=t.host.url+'/api/schedule/tasks';
  const tasks=async()=>await (await fetch(url)).json() as any[];
  const task=(await tasks()).find(one=>one.approval?.card===id);
  assert.ok(task);
  const r=await fetch(url+'/'+task.id,{method,headers:{origin:t.host.url,'content-type':'application/json'},...(method==='PATCH'?{body:JSON.stringify({enabled:false})}:{})});
  assert.equal(r.status,200,await r.text());
  await delay(400);
  const current=(await tasks()).find(one=>one.id===task.id);
  const outcome=t.card(id).outcome;
  console.log('REVOKE',JSON.stringify({method,exists:!!current,enabled:current?.enabled,approved:!!current?.approval,outcome,runs:state.runs}));
  assert.equal(current?.approval,undefined);
  assert.deepEqual(state.runs,[]);
  assert.notEqual(outcome?.pending,true,'the task is no longer waiting for execution');
});
test('two confirmed pending proposals stay ambiguous after routine chat traffic',async suite=>{
  const t=await consentHost();suite.after(()=>t.close());
  const binding='mine-1';
  const chat=channels.mine!;
  const proposal=async(what:string)=>{
    const result=await t.call('host.approval_propose',{items:[{name:'demo.flip',args:{what}}],why:'演示 '+what});
    const id=result.match(/msg_[a-z0-9]+/)?.[0];assert.ok(id,result);
    chat.delivered({message:id,binding});
    return id;
  };
  const shortReply=()=>chat.send({topicId:t.topic.id,content:'好',targets:[],owner:{binding,at:Date.now()}}).message.id;
  const first=await proposal('a');
  const second=await proposal('b');
  const before=await t.consent(shortReply());
  assert.match(before,/不是直接回复/);
  for(let i=0;i<199;i++){
    const note=await t.say('例行消息 '+i,{targets:[chat.id]});
    chat.delivered({message:note.id,binding});
  }
  const after=await t.consent(shortReply());
  await delay(250);
  console.log('BUSY',JSON.stringify({first,second,before,after,runs:state.runs}));
  assert.deepEqual(state.runs,[]);
  assert.match(after,/不是直接回复/);
});

for(const action of ['edit','clear','archive'])test('a waiting card shows the final state after '+action,async suite=>{
  const t=await consentHost();suite.after(()=>t.close());
  const id=await t.ask('schedule.create',{when:{kind:'once',at:Date.now()+3600000},op:'demo.flip',args:{what:'a'}});
  await t.consent((await t.say('可以',{replyTo:id})).id);
  assert.equal((await t.outcome(id)).pending,true);
  const base=t.host.url+'/api/schedule';
  const list=async()=>await (await fetch(base+'/tasks')).json() as any[];
  const task=(await list()).find(one=>one.approval?.card===id);
  assert.ok(task);assert.equal(task.topicId,t.topic.id);
  if(action==='archive'){
    t.topics.archive(t.topic.id);
    t.topics.unarchive(t.topic.id);
  }else{
    const res=action==='clear'
      ?await fetch(base+'/topics/'+t.topic.id+'/pending',{method:'DELETE',headers:{origin:t.host.url}})
      :await fetch(base+'/tasks/'+task.id,{method:'PATCH',headers:{origin:t.host.url,'content-type':'application/json'},body:JSON.stringify({args:{what:'b'}})});
    const result=await res.text();
    assert.equal(res.status,200,result);
    if(action==='clear')assert.equal(JSON.parse(result).tasks,1);
  }
  await delay(350);
  const current=(await list()).find(one=>one.id===task.id);
  const outcome=t.card(id).outcome;
  console.log('FINAL',JSON.stringify({action,taskPresent:!!current,approval:!!current?.approval,outcome,runs:state.runs}));
  assert.equal(!!current,action==='edit');
  assert.equal(current?.approval,undefined);
  assert.deepEqual(state.runs,[]);
  assert.notEqual(outcome?.pending,true,'source card should stop waiting once the approval has been withdrawn');
  assert.match(outcome?.text??'',/撤销|取消|未执行/);
});

for (const kind of ['once', 'every'] as const) {
  test(`interrupted ${kind} run is unconfirmed on its card until superseded`, async (suite) => {
    let t = await consentHost();
    const home = t.home;
    const finish = Promise.withResolvers<string>();
    suite.after(async () => {
      delete state.pendingFlip;
      finish.resolve('release');
      await t.close();
    });
    state.pendingFlip = finish.promise;
    const at = Date.now() + 2500;
    const when = kind === 'once' ? { kind, at } : { kind, minutes: 1, from: at - 60_000 };
    const id = await t.ask('schedule.create', { when, op: 'demo.flip', args: { what: 'a' } });
    assert.match(await t.consent((await t.say('同意', { replyTo: id })).id), /已按机主原话批准/);
    assert.equal((await t.outcome(id)).pending, true);
    const current = async () => {
      const rows = await (await fetch(t.host.url + '/api/schedule/tasks')).json() as { id: string; next: number; approval?: { card: string } }[];
      return rows.find((row) => row.approval?.card === id);
    };
    const task = await current();
    assert.ok(task);
    await until(() => state.runs.length === 1, 'first scheduled invocation');
    assert.deepEqual(state.runs, ['flip a']);
    await t.close(true);
    finish.resolve('closed');
    delete state.pendingFlip;
    t = await consentHost(home);
    await delay(2400); // Also wait through the schedule's startup catch-up.
    const day = new Date(at);
    const date = [day.getFullYear(), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0')].join('-');
    const view = await (await fetch(t.host.url + '/api/schedule/day?date=' + date)).json() as { ran: { taskId: string; error?: string }[] };
    const rows = view.ran.filter((one) => one.taskId === task.id);
    assert.equal(rows.length, 1);
    assert.match(rows[0]!.error ?? '', /中断/);
    assert.deepEqual(state.runs, []);
    const outcome = t.card(id).outcome;
    assert.notEqual(outcome?.pending, true);
    assert.equal(outcome?.unconfirmed, true);
    assert.match(outcome?.text ?? '', /核实|核对|确认/);
    if (kind === 'every') {
      assert.equal((await current())?.next, at + 60_000);
      const res = await fetch(t.host.url + '/api/schedule/tasks/' + task.id + '/run', { method: 'POST', headers: { origin: t.host.url } });
      assert.equal(res.status, 200, await res.text());
      assert.match(t.card(id).outcome?.text ?? '', /手动提前执行成功/);
      assert.deepEqual(state.runs, ['flip a']);
    } else {
      assert.equal(await current(), undefined);
    }
    const latest = t.card(id);
    await t.close(true);
    t = await consentHost(home);
    assert.equal(t.card(id).rev, latest.rev, 'recovery must not rewrite a settled result');
    assert.deepEqual(t.card(id).outcome, latest.outcome);
    assert.deepEqual(state.runs, []);
  });
}
