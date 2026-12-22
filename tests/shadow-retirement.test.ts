// Regression cases from Dex (@codex)'s reviews of the shadow retirement (0c1d979f, 84d0ebc1), plus the offline conversion.
import { test, type TestContext } from 'node:test';
import type { InstanceContext, Member, TurnInput } from 'hostlet/sdk';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { basename, join } from 'node:path';
import { testHost, until } from './helpers.ts';
import { echoAdapter } from './fixtures/echo-adapter.ts';
import { topicResource } from '../src/core/resource.ts';
import { migrateShadowVisibility } from '../scripts/migrate-shadow-visibility.ts';

type Call = { input: TurnInput; emit: InstanceContext['emit'] };
type Ref = { annotationId: string };

async function fixture(t: TestContext) {
  const calls: Call[]=[];
  const h=await testHost(undefined,[{name:'reviewer-held',start(ctx){
    ctx.implement('adapter',{name:'held',adapter:{...echoAdapter,open(i: InstanceContext){
      return {...echoAdapter.open(i),send(input: TurnInput){calls.push({input,emit:i.emit});}, async append(){}};
    }}});
  }}]);
  t.after(()=>h.close());
  const [a,b,c]=['amy','bob','cam'].map(handle=>h.members.save({name:handle,handle,adapter:'held'}));
  const topic=h.topics.create({title:'Review'}), id=topic.id;
  const invoke=h.host.runtime.get('entry').invoke as (name: string, args?: object, caller?: object) => Promise<any>;
  const run=(op: string,args: object={},member?: Member)=>member ? invoke('annotations.'+op,args,{topicId:id,member})
    : invoke('annotations.'+op,{id,...args});
  const locator={text:'selectedSample42',prefix:'leftSample41',suffix:'rightSample43'};
  writeFileSync(join(topic.dir,'artifacts','doc.md'),locator.prefix+locator.text+locator.suffix);
  const card=async(): Promise<Ref>=>({annotationId:(await run('create',{resource:topicResource(id,'doc.md'),locator,body:'card conversation'})).id});
  const ask=(ref: Ref,member: Member,by?: Member)=>run('ask',{...ref,to:[member.id]},by);
  const pending=(who: Member=a!)=>h.a2a.pending({topicId:id,memberId:who.id}).map(x=>x.messageId);
  const end=(i: number,status: 'completed' | 'failed'='completed')=>{
    const {input:{turnId:turn},emit}=calls[i]!;
    if(status==='completed')emit({type:'text',turn,delta:'NO_REPLY'});
    emit({type:'turn_end',turn,outcome:status,...(status==='failed'?{error:'fixture failure'}:{})});
  };
  return {h,a,b,c,id,topic,calls,run,card,ask,pending,locator,end,invoke};
}

test('link contains neither selected passage nor context and identifies a single annotation',async t=>{
  const {h,a,card,ask,pending,locator}=await fixture(t);
  h.a2a.hold(true);
  const x=await card(),y=await card();
  await ask(x,a);await ask(y,a);
  const [first,second]=pending().map(mid=>h.messages.forMember('owner').get(mid)!.content) as [string,string];
  const target=(s: string)=>s.match(/\]\((#chat-[^)]*)\)/)![1]!;
  const result={containsText:decodeURIComponent(first).includes(locator.text),context:[locator.prefix,locator.suffix].every(s=>decodeURIComponent(first).includes(s)),
    sameLink:target(first)===target(second),hasCardId:target(first).includes(x.annotationId)};
  console.log('link',JSON.stringify(result));
  assert.deepEqual(result,{containsText:false,context:false,sameLink:false,hasCardId:true});
});
test('no recipient reports failure to caller',async t=>{
  const {h,a,b,id,calls,card,ask,pending,end}=await fixture(t);
  const ref=await card();
  h.a2a.send({topicId:id,from:{kind:'member',id:'owner'},targets:[a.id],visibility:[a.id],content:'narrow scope'});
  await until(()=>calls.length===1,'scoped turn');
  let response: any, error: string | undefined;
  try{response=await ask(ref,b!,a);}catch(e){error=(e as Error).message;}
  console.log('zero',JSON.stringify({error:error??null,returned:response?.delivery?.status,pending:pending(b).length}));
  end(0);
  assert.ok(error,'caller must receive an error on zero delivery');
});
test('a deleted request can no longer settle via annotation writeback',async t=>{
  const {h,a,id,calls,card,ask,run,pending,end}=await fixture(t);
  const ref=await card();
  await ask(ref,a); await until(()=>calls.length===1,'turn');
  const [request]=pending();
  h.messages.remove(request,'owner');
  const outstanding=pending().length, unclaimed=h.a2a.live(id)[0].unclaimed.includes(request);
  let error: string | undefined;
  try{await run('append',{...ref,body:'late answer',request},a);}catch(e){error=(e as Error).message;}
  const count=(await run('read',ref)).entries.length;
  console.log('delete',JSON.stringify({outstanding,unclaimed,error:error??null,count}));
  end(0);
  assert.equal(count,1,'late answer must not mutate the card');
});
test('failed question still retries on its original reply after plugin reload',async t=>{
  const {h,a,id,calls,card,ask,run,pending,end}=await fixture(t);
  const ref=await card();
  await ask(ref,a); await until(()=>calls.length===1,'turn');
  const [request]=pending(), reply=h.a2a.live(id)[0]!.messageId;
  end(0,'failed');
  await until(()=>!h.a2a.live(id).length,'failure');
  const before=(await run('read',ref)).delivery?.status;
  await h.host.runtime.reload('annotations');
  const after=(await run('read',ref)).delivery?.status;
  let error: string | undefined;
  try{await ask(ref,a!);}catch(e){error=(e as Error).message;}
  const same=h.a2a.live(id)[0]?.messageId===reply;
  console.log('retry',JSON.stringify({before,after,originalPending:pending().includes(request),same,error:error??null}));
  assert.equal(same,true);
});
test('a recorded answer survives a plugin reload during the other recipient’s turn',async t=>{
  const {h,a,b,id,card,run,pending,calls,end}=await fixture(t);
  const ref=await card();
  await run('ask',{...ref,to:[a!.id,b!.id]});
  await until(()=>calls.length===2,'both recipients dispatched');
  const [request]=pending(a);
  const aTurn=h.a2a.live(id).find(turn=>turn.memberId===a!.id)!;
  const n=calls.findIndex(c=>c.input.turnId===aTurn.turnId);
  await run('append',{...ref,body:'answer by A',request},a);
  assert.deepEqual(pending(a),[]);
  assert.deepEqual(pending(b),[request]);
  await h.host.runtime.reload('annotations');
  end(n);
  await until(()=>h.a2a.live(id).length===1,'A ended');
  const shown=await run('read',ref);
  const answer=shown.entries.some((e: any)=>e.request===request&&e.by===a!.id);
  const status=(who: Member)=>shown.delivery?.targets.find((m: any)=>m.memberId===who.id)?.status;
  console.log('written',JSON.stringify({answer,a:status(a!)??null,b:status(b!)??null}));
  end(1-n);
  assert.ok(answer);
  assert.equal(status(a!),undefined);
});
test('unwritten settled requests do not stay subscribed to all channel changes',async t=>{
  const {h,a,id,topic,calls,card,ask,run,pending,end}=await fixture(t);
  const ref=await card();
  await ask(ref,a); await until(()=>calls.length===1,'turn');
  end(0);await until(()=>!h.a2a.live(id).length,'settled');
  await new Promise(resolve=>setTimeout(resolve,50));
  const seen: string[]=[];
  const off=h.watchPush('annotations',(change: any)=>{if(change.items?.some((c: any)=>c.id===ref.annotationId))seen.push(change.op);});
  for (let i=0;i<3;i++) h.a2a.send({topicId:id,from:{kind:'member',id:'owner'},targets:[],content:'unrelated '+i});
  await new Promise(resolve=>setTimeout(resolve,30));
  (off as () => void)();
  const disk=JSON.parse(readFileSync(join(topic.dir,'annotations.json'),'utf8'))[0];
  console.log('unwritten',JSON.stringify({pending:pending().length,status:(await run('read',ref)).delivery?.status,asks:disk.asks?.length??0,pushes:seen.length}));
  assert.equal(disk.asks?.length??0,0);
  assert.equal(seen.length,0);
});
test('a historical turn without a reply is visible only to a viewer of its inputs',async t=>{
  const {h,a,b,id,invoke}=await fixture(t);
  const source=h.messages.publish({topicId:id,from:{kind:'member',id:'owner'},visibility:[a!.id,b!.id],content:'scoped source'});
  const db=h.host.runtime.get('store').db;
  db.prepare("INSERT INTO a2a_turns (id,topic_id,member_id,status,origin,reply_id,started_at,ended_at,trace) VALUES (?,?,?,'completed','host',?,?,?,?)")
    .run('turn_legacy',id,a!.id,'msg_no_saved_reply',Date.now()-30,Date.now(),JSON.stringify({read:[source.id],delivered:[source.id],deferred:[],replies:[]}));
  const result=async(viewer?: Member)=>{
    const turns=viewer?await invoke('channel.turns',{summary:true},{member:viewer,topicId:id}):await invoke('channel.turns',{id,summary:true});
    const person=h.participants(id,viewer?.id??'owner').find(p=>p.memberId===a!.id);
    return {history:turns.length,participant:person?.turnCount??0,last:person?.lastTurn?.id??null};
  };
  const owner=await result(),allowed=await result(b!);
  console.log('noReply',JSON.stringify({owner,allowed}));
  assert.equal(allowed.history,1);
  assert.deepEqual(owner,{history:0,participant:0,last:null});
});

async function signals(t: TestContext) {
  const f=await fixture(t);
  const {h,invoke,id}=f;
  const inbox=h.topics.all().find(x=>x.plugin==='signals')!,topicId=inbox.id;
  const {id:item}=await invoke('signals.add',{id,title:'Review',url:'https://example.test/demo'});
  const ask=(member: Member)=>invoke('signals.summarize',{id,item,member:member.id});
  const read=async()=>(await invoke('signals.inbox',{topicId,selected:item})).detail[0];
  const write=(member: Member,request: string)=>invoke('signals.set_summary',{item,request,text:'summary'},{topicId,member});
  const pending=()=>h.a2a.pending({topicId}).map(r=>r.messageId);
  const path=join(inbox.dir,'signals.json');
  const disk=()=>JSON.parse(readFileSync(path,'utf8')).items.find((x: any)=>x.id===item);
  return {...f,topicId,ask,write,read,pending,path,disk};
}
test('signal reassign fails after file save and the old request can still be answered',async t=>{
  const {h,a,b,topicId,ask,read,write,pending,calls,end}=await signals(t);
  h.a2a.hold(true);await ask(a!);const [first]=pending();
  const off=h.messages.onAppend(m=>{if(m.topicId===topicId)throw Error('fixture: abort after file save');});
  try{await assert.rejects(ask(b!),/abort after file save/);}finally{off();}
  assert.equal((await read()).summaryRequest,first);
  assert.deepEqual(pending(),[first]);
  h.a2a.hold(false);
  await until(()=>calls.length===1,'original reaches A');
  await write(a!,first!);end(0);
  assert.deepEqual(pending(),[]);
});
test('signal reassign after interruption cannot orphan an earlier outstanding delivery',async t=>{
  const {h,a,b,c,topicId,ask,read,pending,path,disk}=await signals(t);
  h.a2a.hold(true);
  await ask(a!);const prior=disk().summaryRequest;
  const fresh=h.a2a.send({topicId,from:{kind:'system',id:'fixture'},targets:[b!.id],content:'second'}).message;
  const saved=JSON.parse(readFileSync(path,'utf8'));
  saved.items[0].summaryRequest={messageId:fresh.id,by:b!.id,replaces:prior};
  writeFileSync(path,JSON.stringify(saved));
  assert.equal(pending().length,2);
  let refused=false;
  try {await ask(c!);} catch(e){const status=(e as { status?: number; statusCode?: number });if(status.status!==409 && status.statusCode!==409)throw e;refused=true;}
  const current=disk().summaryRequest;
  const orphans=pending().filter(id=>![current?.messageId,current?.replaces?.messageId].includes(id));
  console.log('signal reassign after interruption',JSON.stringify({refused,pending:pending().length,orphaned:orphans.length,oldStillPending:orphans.includes(prior.messageId)}));
  assert.deepEqual(orphans,[]);
});
test('signal cross-floor writeback preserves an unrelated human request',async t=>{
  const {h,a,topicId,ask,write,pending,calls,end,disk}=await signals(t);
  const from={kind:'member',id:'owner'} as const;
  const head=h.messages.publish({topicId,from,content:'thread'});
  const human=h.a2a.send({topicId,from,targets:[a!.id],replyTo:head.id,content:'human'}).message;
  await until(()=>calls.length===1,'human delivered');
  await ask(a!);
  const request=disk().summaryRequest.messageId;
  await until(()=>h.a2a.live(topicId)[0]?.unclaimed.includes(request),'cross-floor append');
  const turn=h.a2a.live(topicId)[0]!;
  assert.deepEqual(turn.read,[human.id]);
  const result=await write(a!,request);
  assert.equal(result.turnId,turn.turnId);
  assert.deepEqual(pending(),[human.id]);
  const {emit,input}=calls[0]!;
  emit({type:'text',turn:input.turnId,delta:'answered human'});
  emit({type:'turn_end',turn:input.turnId,outcome:'completed'});
  const reply=h.messages.stored(turn.messageId)!;
  assert.equal(reply.replyTo,human.id);
  assert.deepEqual(reply.read,[human.id]);
  // The owner's new unread is the answer. Only the member's two original inputs must be settled.
  assert.deepEqual(h.a2a.pending({topicId,memberId:a!.id}),[]);
  assert.deepEqual(pending(),[reply.id]);
  assert.deepEqual(reply.to,['owner']);
});
test('signal held detail follows a request settled without writeback',async t=>{
  const {h,a,ask,read,pending,calls,end}=await signals(t);
  const updates: any[]=[];
  const off=h.watchPush('signals.inbox',(event: any)=>{if(event.op==='replace'&&event.items[0]?.detail[0])updates.push(event.items[0].detail[0]);});
  await read();
  await ask(a!);
  await until(()=>calls.length===1 && updates.some(row=>row.summaryPending===a!.id),'pending reached view');
  end(0);
  await new Promise(resolve=>setTimeout(resolve,350));
  (off as () => void)();
  const latest=updates.at(-1);
  const now=await read();
  console.log('signal settled without writeback',JSON.stringify({pending:pending().length,viewWaiting:!!latest.summaryPending,queryWaiting:!!now.summaryPending}));
  assert.equal(latest.summaryPending,now.summaryPending);
});

test('stored shadow messages convert offline to their recipients or author, nothing else changes', async (t) => {
  const h = await testHost();
  const a = h.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = h.topics.create({ title: 'Old shadow' });
  h.a2a.hold(true);
  const kept = h.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: 'public stays' });
  const request = h.messages.publish({ topicId: topic.id, from: { kind: 'system', id: 'old' }, to: [a.id], content: 'old request' });
  const reply = h.messages.publish({ topicId: topic.id, from: { kind: 'member', id: a.id }, content: 'old reply' });
  h.a2a.markRead(topic.id, a.id, request.id);
  await h.close(true);
  // What the retired plugins wrote: rewrite both rows as shadow in the channel file and the index.
  const channel = join(topic.dir, 'channel.jsonl');
  writeFileSync(channel, readFileSync(channel, 'utf8').split('\n').map((line) => {
    if (!line.trim()) return line;
    const row = JSON.parse(line);
    return [request.id, reply.id].includes(row.id) ? JSON.stringify({ ...row, visibility: 'shadow' }) : line;
  }).join('\n'));
  const db = new DatabaseSync(join(h.home, 'hostlet.db'));
  db.prepare(`UPDATE messages SET to_members = json_object('to', json(CASE WHEN json_type(to_members) = 'array' THEN to_members ELSE json_extract(to_members, '$.to') END), 'visibility', 'shadow') WHERE id IN (?, ?)`).run(request.id, reply.id);
  db.close();
  const before = readFileSync(channel, 'utf8').split('\n');

  assert.deepEqual(await migrateShadowVisibility(h.home), { converted: 2, requests: 1, replies: 1, topics: 1, messages: 3, dryRun: true });
  const out = join(h.home, '..', 'shadow-out-' + topic.id);
  t.after(() => import('node:fs').then(({ rmSync }) => rmSync(out, { recursive: true, force: true })));
  await assert.rejects(migrateShadowVisibility(h.home, h.home), /HOME 之外/);
  const report = await migrateShadowVisibility(h.home, out);
  assert.equal('written' in report && report.written, 1);
  const converted = new DatabaseSync(join(out, 'hostlet.db'), { readOnly: true });
  const route = (id: string) => JSON.parse((converted.prepare('SELECT to_members FROM messages WHERE id = ?').get(id) as { to_members: string }).to_members);
  assert.deepEqual(route(request.id), { to: [a.id], visibility: [a.id] });
  assert.deepEqual(route(reply.id), { to: [], visibility: [a.id] });
  assert.equal((converted.prepare("SELECT COUNT(*) AS n FROM a2a_addressed WHERE read_at IS NULL").get() as { n: number }).n, 0);
  converted.close();
  const after = readFileSync(join(out, 'topics', basename(topic.dir), 'channel.jsonl'), 'utf8').split('\n');
  assert.equal(after.length, before.length);
  assert.equal(after.find((line) => line.includes(kept.id)), before.find((line) => line.includes(kept.id)), 'other lines stay byte for byte');
  assert.ok(!after.join('\n').includes('"visibility":"shadow"'));
  assert.ok(existsSync(join(h.home, 'hostlet.db')) && readFileSync(channel, 'utf8').includes('"visibility":"shadow"'), 'HOME is only read');
  await assert.rejects(migrateShadowVisibility(h.home, out), /还不存在/);
});

test('a failed request is still retryable after another 20 turns by its recipient',async (t: TestContext)=>{
  const {h,a,id,calls,card,ask,run,pending,end}=await fixture(t);
  const ref=await card();
  await ask(ref,a!); await until(()=>calls.length===1,'ask');
  const [request]=pending(), {messageId:reply,turnId:original}=h.a2a.live(id)[0]!;
  end(0,'failed');
  await until(()=>!h.a2a.live(id).length,'failed');
  const status=async()=>(await run('read',ref)).delivery?.status as string | undefined;
  const states=[await status()];
  for (let i=1;i<=20;i++) {
    h.a2a.send({topicId:id,from:{kind:'member',id:'owner'},targets:[a!.id],content:'other '+i});
    await until(()=>calls.length===i+1,'real ordinary turn '+i);
    assert.equal(h.a2a.live(id)[0]!.delivered.includes(request!),false);
    end(i);await until(()=>!h.a2a.live(id).length,'settle '+i);
    if(i>=19)states.push(await status());
  }
  assert.deepEqual(pending(),[request]);
  await h.host.runtime.reload('annotations');
  states.push(await status());
  let error: string | undefined;
  try {await ask(ref,a!);} catch(e){ error=(e as Error).message; }
  let retried=h.a2a.live(id)[0]?.messageId===reply;
  const direct=error? JSON.stringify(h.a2a.retry(id,reply,original)) : undefined;
  console.log('older-retry', JSON.stringify({states,unsettled:pending().includes(request),retried,error,direct}));
  assert.equal(retried,true);
});

test('a restricted failed request only shows its error to its readers',async (t: TestContext)=>{
  const {h,a,b,c,id,calls,card,ask,run,pending,end}=await fixture(t);
  const ref=await card();
  h.a2a.send({topicId:id,from:{kind:'member',id:'owner'},targets:[a!.id],visibility:[a!.id,b!.id],content:'narrow scope'});
  await until(()=>calls.length===1,'scoped turn');
  await ask(ref,b!,a);
  await until(()=>calls.length===2,'b dispatched');
  const [request]=pending(b!);
  assert.ok(request && !h.messages.forMember('owner').get(request));
  const reply=h.a2a.live(id).find(x=>x.memberId===b!.id)!.messageId;
  end(1,'failed');end(0);
  await until(()=>!h.a2a.live(id).length,'failure');
  const delivery=async(who?: Member)=>(await run('read',ref,who)).delivery?.targets.find((e: any)=>e.memberId===b!.id);
  const allowed=await delivery(b!), owner=await delivery(), other=await delivery(c!);
  console.log('failed-display',JSON.stringify({ownerSeesReply:!!h.messages.forMember('owner').get(reply), allowedError:allowed?.error, ownerError:owner?.error, otherError:other?.error, ownerTurn:!!owner?.turnId}));
  assert.equal(allowed.error,'fixture failure');
  assert.equal(owner?.error,undefined);
  assert.equal(other?.error,undefined);
});

test('the held signal detail switches to the remaining request if the newer one settles without writing',async (t: TestContext)=>{
  const {h,a,b,topicId,ask,read,pending,path,disk,calls,end}=await signals(t);
  h.a2a.hold(true);
  await ask(a!); const prior=disk().summaryRequest;
  const fresh=h.a2a.send({topicId,from:{kind:'system',id:'fixture'},targets:[b!.id],content:'second'}).message;
  const saved=JSON.parse(readFileSync(path,'utf8'));
  saved.items[0].summaryRequest={messageId:fresh.id,by:b!.id,replaces:prior};
  writeFileSync(path,JSON.stringify(saved));
  assert.equal(pending().length,2);
  const views: any[]=[];
  const off=h.watchPush('signals.inbox',(event: any)=>{if(event.op==='replace'&&event.items[0]?.detail[0])views.push(event.items[0].detail[0]);});
  const previous=await read();
  assert.equal(previous.summaryPending,b!.id);
  h.a2a.hold(false);
  await until(()=>calls.length===2,'both');
  const n=calls.findIndex(c=>c.input.turnId===h.a2a.live(topicId).find(x=>x.memberId===b!.id)!.turnId);
  end(n);
  await until(()=>h.a2a.live(topicId).length===1,'b ended');
  await new Promise(resolve=>setTimeout(resolve,450));
  (off as () => void)();
  const latest=views.at(-1)??previous;
  const now=await read();
  console.log('signal-switch',JSON.stringify({open:pending().length,viewStillB:latest.summaryPending===b!.id,queryIsA:now.summaryPending===a!.id,pushes:views.length}));
  end(1-n);
  assert.equal(now.summaryPending,a!.id);
  assert.equal(latest.summaryPending,now.summaryPending);
});

test('edit_entry by a recipient who did not author the entry also counts as a writeback',async (t: TestContext)=>{
  const {h,a,b,id,calls,card,run,pending,end}=await fixture(t);
  const ref=await card();
  const entry=(await run('read',ref)).entries[0];
  await run('ask',{...ref,to:[a!.id,b!.id]});
  await until(()=>calls.length===2,'both dispatched');
  const [request]=pending(a!);
  const aTurn=h.a2a.live(id).find(turn=>turn.memberId===a!.id)!;
  const n=calls.findIndex(c=>c.input.turnId===aTurn.turnId);
  await run('edit_entry',{...ref,entryId:entry.id,body:'edit by A',request},a);
  assert.deepEqual(pending(a!),[]);
  assert.deepEqual(pending(b!),[request]);
  end(n);
  await until(()=>h.a2a.live(id).length===1,'A ended');
  const shown=await run('read',ref);
  const edit=shown.entries.find((e: any)=>e.id===entry.id);
  const status=(who: Member)=>shown.delivery?.targets.find((m: any)=>m.memberId===who.id)?.status;
  console.log('edit-written',JSON.stringify({edited:edit.editedBy===a!.id,originalAuthor:edit.by===entry.by,requestSaved:edit.request===request,turnSaved:edit.turnId===aTurn.turnId,a:status(a!)??null,b:status(b!)??null}));
  end(1-n);
  assert.equal(edit.turnId,aTurn.turnId);
  assert.equal(status(a!),undefined);
});

test('a rolled-back send is not tracked as an active card after reload',async (t: TestContext)=>{
  const {h,a,id,topic,card,ask,run,pending}=await fixture(t);
  const ref=await card();
  h.a2a.hold(true);
  const fail=h.messages.onAppend(m=>{if(m.topicId===id)throw Error('fixture: abort after file save');});
  try{await assert.rejects(ask(ref,a!),/abort after file save/);}finally{fail();}
  assert.deepEqual(pending(),[]);
  await h.host.runtime.reload('annotations');
  await new Promise(resolve=>setTimeout(resolve,80));
  const seen: string[]=[];
  const off=h.watchPush('annotations',(change: any)=>{if(change.items?.some((c: any)=>c.id===ref.annotationId))seen.push(change.op);});
  for(let i=0;i<3;i++) h.a2a.send({topicId:id,from:{kind:'member',id:'owner'},targets:[],content:'other '+i});
  await new Promise(resolve=>setTimeout(resolve,80));(off as () => void)();
  const disk=JSON.parse(readFileSync(join(topic.dir,'annotations.json'),'utf8'))[0];
  console.log('abort-asks',JSON.stringify({pending:pending().length,status:(await run('read',ref)).delivery?.status??null,asks:disk.asks?.length??0,pushes:seen.length}));
  assert.equal(seen.length,0);
});
