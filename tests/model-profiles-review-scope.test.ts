// Edge cases from Vela's reviews of 1ce51619, 7411977e and 2062fac6 and a0b7f87f (tmp/review-1ce51619-repro.sh, review-7411977e-batches.sh, review-2062fac6-notices.sh, review-a0b7f87f-lifecycle.sh), kept as regression tests.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { actionableEvidenceForModel } from '../src/plugins/model-profiles/rules.ts';
import { ROLES, type Observation, type ProfileRecord, type SourceKind } from '../src/plugins/model-profiles/types.ts';
import { testHost } from './helpers.ts';

const DAY = 86_400_000;
const key = 'model-tested';
const empty = {strengths: [], cautions: [], review: []};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const quietAdapter: any = {
  name: 'review-fixture-adapter', needs: ['instances'],
  start(ctx: any) {
    ctx.effect(ctx.get('instances').registerAdapter('review-fixture', {
      title:'review fixture', append:false, applies:{prompt:'restart',tools:'restart',model:'restart',options:'restart'},
      async quota(){return [{label:'unit',usedPercent:0}]},
      open(){return {start:async()=>'fixture',send:async()=>{},interrupt:async()=>{},answer(){},stop:async()=>{},onEvent:()=>()=>{}}}
    }));
  }
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fixture(body: (f: any) => Promise<void>) {
  const host = await testHost(undefined, [quietAdapter]);
  const nowReal = Date.now;
  try {
    const entry = host.host.runtime.get('entry'), mp = host.host.runtime.get('modelProfiles');
    const db = host.host.runtime.get('store').db;
    const work = host.topics.create({title:'Fixture work'});
    const profileTopic = host.topics.all().find(t=>t.plugin==='model-profiles');
    const idModel = new Map<string, string>();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const users: any[] = [];
    let targetReply = '';
    for (const [i, model] of [key, 'judge-model-a', 'judge-model-b'].entries()) {
      const member = host.members.save({name:'Fixture '+i,handle:'user'+i,adapter:'review-fixture'});
      users.push(member);
      idModel.set(member.id,model);
      const m = host.messages.publish({topicId:work.id, from:{kind:'member',id:member.id},content:'fixture reply '+i});
      if (i===0) targetReply=m.id;
      db.prepare("INSERT INTO a2a_turns (id,topic_id,member_id,status,origin,reply_id,started_at,ended_at,session_id,model,trace,usage) VALUES (?,?,?,'completed','host',?,?,?,'fixture',?,'{}',NULL)").run('seed'+i,work.id,member.id,m.id,Date.now()-2500,Date.now()-1000,model);
      await entry.invoke('profiles.write',{model,baseVersion:0,families:['family-'+i],...(i===0?{lines:empty}:{})});
    }
    await entry.invoke('profiles.rebuild',{});
    const ownerMsg = host.messages.publish({topicId:work.id,from:{kind:'member',id:'owner'},content:'Fixture requirement'});
    const liveOrig = host.a2a.live.bind(host.a2a);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let fakeLive: any = null;
    host.a2a.live = (tid: string) => fakeLive && tid===work.id ? [fakeLive] : liveOrig(tid);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const makeObs = async (actor: any, sign: '+' | '-', note: string): Promise<any> => {
      const plan: any = await entry.invoke('plans.note',{title:note,message:ownerMsg.id},{member:actor,topicId:work.id});
      fakeLive={memberId:actor.id,topicId:work.id,turnId:'live'+actor.id,model:idModel.get(actor.id)};
      try {return await entry.invoke('profiles.observe',{
        member:'@user0',role:'实现',kind:sign==='+'?'亮点':'缺陷',sign,
        link:'#chat-'+work.id+'/'+targetReply,note,plan:plan.id
      },{member:actor,topicId:work.id})} finally {fakeLive=null}
    };
    const positiveLine = (obs: { id: string }[]) =>({role:'实现',text:'归纳错误原因',evidence:obs.map(o=>o.id)});
    const negativeLine = (obs: { id: string }[]) =>({role:'实现',text:'复查超时处理',evidence:obs.map(o=>o.id)});
    await body({ host, entry, mp, users, makeObs, profileTopic, positiveLine, negativeLine });
  } finally {
    Date.now = nowReal;
    await host.close();
  }
}

test('later arrivals are still due after the reviewer writes from the earlier notification', async()=>{
  await fixture(async({ host, entry, mp, users, makeObs, profileTopic, positiveLine, negativeLine })=>{
    const earlier = [await makeObs(users[1],'+','A1'),await makeObs(users[2],'+','A2')];
    const now = Date.now();
    const first = (await mp.checkWakeup(now)).woke.find((w: any)=>w.model===key);
    assert.ok(first);
    const msg = host.messages.get(first.messageId);
    assert.ok(earlier.every(o=>msg.content.includes(o.id)));
    const later = [await makeObs(users[1],'-','B1'),await makeObs(users[2],'-','B2'),await makeObs(users[1],'-','B3')];
    assert.ok(later.every(o=>!msg.content.includes(o.id)));
    const sentTo = users.find((m: any)=>m.id===first.memberId);
    const profile = await entry.invoke('profiles.write',{model:key,baseVersion:1,lines:{...empty,strengths:[positiveLine(earlier)]}},{member:sentTo,topicId:profileTopic.id});
    const next = await mp.checkWakeup(now+DAY+5000);
    const actual = next.woke.some((w: any)=>w.model===key) || next.deferred.includes(key);
    const accepted = await entry.invoke('profiles.write',{model:key,baseVersion:profile.version,lines:{...profile.lines,cautions:[negativeLine(later)]}});
    assert.equal(accepted.lines.cautions.length,1);
    assert.ok(actual,'3 never-delivered, writable observations should stay pending after a write from the previous notice');
  });
});

test('an unchanged active line survives default rebuild while one of its two observations has aged out', async()=>{
  await fixture(async ({ entry, mp, users, makeObs, positiveLine }: any)=>{
    const base = Date.now();
    let time = base;
    Date.now = ()=>time;
    const older = await makeObs(users[1],'+','旧亮点');
    time = base+5*DAY;
    const recent = await makeObs(users[2],'+','新亮点');
    const outcome = await entry.invoke('profiles.write',{model:key,baseVersion:1,lines:{...empty,strengths:[positiveLine([older,recent])]}});
    time = base+15*DAY;
    await entry.invoke('profiles.rebuild',{});
    const found = await entry.invoke('profiles.evidence',{model:key,source:'member'});
    const evidence = new Set(found.observations.map((o: any)=>o.id));
    assert.ok(!evidence.has(older.id) && evidence.has(recent.id));
    const expiry = await mp.checkExpiry(time);
    assert.ok(!expiry.demoted.some((d: any)=>d.key===key));
    const active = (await entry.invoke('profiles.get',{model:key})).profile;
    assert.equal(active.lines.strengths.length,1);
    let error: Error | undefined;
    try {
      await entry.invoke('profiles.write',{model:key,baseVersion:active.version,lines:{...outcome.lines,review:[{text:'只更新待复核栏',evidence:[]}]}});
    } catch(e){error=e as Error}
    assert.ifError(error);
  });
});

test('the notification remains within 20 observations when multiple roles qualify at once',()=>{
  const now=Date.now(), model='sample';
  const sourceKinds = new Map<string, SourceKind>([['member', 'judgment']]);
  const os: Observation[] = ROLES.flatMap(role=>['+','-'].flatMap(sign=>[1,2].map(j=>({
    id:role+sign+j,source:'member',at:now,member:'target',model,role,kind:sign==='+'?'亮点':'缺陷',sign:sign as '+' | '-',domain:'d',link:'#plans/q'+j,
    workId:role+sign+'work'+j,judge:{member:'judge'+j,model:'judge'+j}
  }))));
  const act=actionableEvidenceForModel({observations:os,model,targetFamilies:[model],familiesOf:m=>(m?[m]:[]),sourceKinds,existing:undefined,now});
  assert.ok(act.shouldWake);
  assert.ok(act.displayEvidence.length<=20);
  // Every combination promised in this batch has both witnesses shown; the rest stay unshown for a later batch.
  const shown = new Set(act.displayEvidence.map((o) => o.id));
  const promised = [...act.batchStrengthRoles.map((r) => [r, '+'] as const), ...act.batchCautionRoles.map((r) => [r, '-'] as const)];
  assert.equal(promised.length, 10);
  for (const [role, sign] of promised) assert.ok(shown.has(role + sign + 1) && shown.has(role + sign + 2), `${role}${sign} complete`);
  assert.equal(shown.size, 20);
});

test('a late reply to one notice cannot settle another member’s newer batch', async () => {
  await fixture(async ({ host, entry, mp, users, makeObs, profileTopic, positiveLine, negativeLine }: any) => {
    const initial = [await makeObs(users[1], '+', 'Initial A'), await makeObs(users[2], '+', 'Initial B')];
    const time = Date.now();
    const first = (await mp.checkWakeup(time)).woke.find((w: any) => w.model === key);
    assert.ok(first);
    const added = [
      await makeObs(users[1], '-', 'Later A'),
      await makeObs(users[2], '-', 'Later B'),
      await makeObs(users[1], '-', 'Later C'),
    ];
    const second = (await mp.checkWakeup(time + DAY + 1000)).woke.find((w: any) => w.model === key);
    assert.ok(second);
    assert.notEqual(first.memberId, second.memberId);
    const oldNotice = host.messages.get(first.messageId).content;
    const newNotice = host.messages.get(second.messageId).content;
    assert.ok(added.every((o: any) => !oldNotice.includes(o.id) && newNotice.includes(o.id)));
    const firstWriter = users.find((u: any) => u.id === first.memberId);
    const secondWriter = users.find((u: any) => u.id === second.memberId);
    const saved = await entry.invoke('profiles.write', {
      model: key, baseVersion: 1, lines: {...empty, strengths:[positiveLine(initial)]},
    }, {member:firstWriter, topicId:profileTopic.id});
    await assert.rejects(() => entry.invoke('profiles.write', {
      model:key, baseVersion:1, lines:{...empty,cautions:[negativeLine(added)]},
    }, {member:secondWriter, topicId:profileTopic.id}), /版本冲突/);
    const third = await mp.checkWakeup(time + 2 * DAY + 2000);
    const due = third.woke.some((w: any) => w.model === key) || third.deferred.includes(key);
    const control = await entry.invoke('profiles.write', {
      model:key, baseVersion:saved.version, lines:{...saved.lines,cautions:[negativeLine(added)]},
    });
    assert.equal(control.lines.cautions.length,1);
    assert.ok(due, 'the first writer never saw the three new observations, and the second writer did not complete the review');
  });
});

test('available daily notification slots let an existing backlog be seen before it expires', () => {
  const model='sample', time=Date.now(), reviewed = new Set<string>(), freshPerDay: number[] = [];
  const evidence: Observation[]=Array.from({length:50}, (_,i) => ({
    id:'o'+i,source:'member',at:time-60_000-i,member:'observed',model,role:'实现',kind:'亮点',sign:'+' as const,domain:'d',
    link:'#plans/work'+i,workId:'work'+i,judge:{member:'j'+(i%2),model:'j-model'+(i%2)},
  }));
  const params={
    observations:evidence,model,targetFamilies:[model],familiesOf:(m: string | null | undefined)=>m?[m]:[],sourceKinds:new Map<string, SourceKind>([['member','judgment']]),
    existing:{lines:{strengths:[],cautions:[],review:[]}} as unknown as ProfileRecord,
  };
  for (let day=0; day<14; day++) {
    const evaluation=actionableEvidenceForModel({...params, reviewedEvidenceIds:[...reviewed], now:time+day*DAY});
    if (!evaluation.shouldWake) continue;
    assert.ok(evaluation.displayEvidence.length<=20);
    freshPerDay.push(evaluation.displayEvidence.filter(o=>!reviewed.has(o.id)).length);
    for (const o of evaluation.displayEvidence) reviewed.add(o.id);
  }
  const expired=actionableEvidenceForModel({...params,reviewedEvidenceIds:[...reviewed],now:time+14*DAY});
  assert.equal(expired.qualifying.length,0);
  assert.ok(reviewed.size>=48, 'unseen observations that number at least three deserve useful space in subsequent notices');
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readReviewed(host: any): Set<string> {
  const state = JSON.parse(readFileSync(join(host.home, 'data', 'model-profiles', 'wakeup.json'), 'utf8'));
  return new Set(state.models[key].reviewedEvidenceIds ?? []);
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function due(check: any): boolean {
  return check.woke.some((item: any) => item.model === key) || check.deferred.includes(key);
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function threeNotes(makeObs: any, users: any[], sign: '+' | '-'): Promise<any[]> {
  const notes: any[] = [];
  for (const index of [1, 2, 1]) notes.push(await makeObs(users[index], sign, 'work ' + sign + notes.length));
  return notes;
}

test('a manual write in another topic acknowledges only the evidence it cites', async () => {
  await fixture(async ({ host, entry, mp, users, makeObs, profileTopic, positiveLine, negativeLine }: any) => {
    let time = Date.now();
    Date.now = () => time;
    const pending = await threeNotes(makeObs, users, '+');
    const notice = (await mp.checkWakeup(time)).woke.find((item: any) => item.model === key);
    assert.ok(notice && pending.every((obs: any) => host.messages.get(notice.messageId).content.includes(obs.id)));
    const writer = users.find((member: any) => member.id === notice.memberId);

    const otherTopic = host.topics.create({title:'Independent profile maintenance'});
    const separate = [await makeObs(users[1], '-', 'other work A'), await makeObs(users[2], '-', 'other work B')];
    assert.ok(separate.every((obs: any) => !host.messages.get(notice.messageId).content.includes(obs.id)));
    const saved = await entry.invoke('profiles.write', {
      model:key, baseVersion:1, lines:{...empty,cautions:[negativeLine(separate)]},
    }, {member:writer,topicId:otherTopic.id});
    const reviewed = readReviewed(host);
    assert.ok(separate.every((obs: any) => reviewed.has(obs.id)));
    await assert.rejects(() => entry.invoke('profiles.write', {
      model:key, baseVersion:1, lines:{...empty,strengths:[positiveLine(pending)]},
    }, {member:writer,topicId:profileTopic.id}), /版本冲突/);
    time += DAY + 1000;
    const next = due(await mp.checkWakeup(time));
    const valid = await entry.invoke('profiles.write', {
      model:key, baseVersion:saved.version, lines:{...saved.lines,strengths:[positiveLine(pending)]},
    });
    assert.equal(valid.lines.strengths.length, 1);
    const unexpected = pending.filter((obs: any) => reviewed.has(obs.id)).length;
    assert.deepEqual([unexpected, next], [0, true]);
  });
});

test('replying to an older notice leaves a later notice to the same member pending', async () => {
  await fixture(async ({ host, entry, mp, users, makeObs, profileTopic, positiveLine, negativeLine }: any) => {
    let time = Date.now();
    Date.now = () => time;
    const firstNotes = [await makeObs(users[1], '+', 'first work A'), await makeObs(users[2], '+', 'first work B')];
    const notice = async () => {
      const next = (await mp.checkWakeup(time)).woke.find((item: any) => item.model === key);
      assert.ok(next);
      return next;
    };
    const first = await notice();
    time += DAY + 1000;
    const second = await notice();
    assert.notEqual(first.memberId, second.memberId);
    // The fixture client stays busy until stopped. A's first turn ends before writing its profile.
    await host.a2a.stop(profileTopic.id, first.memberId, {force:true});
    time += DAY + 1000;
    const later = await threeNotes(makeObs, users, '-');
    const third = await notice();
    assert.equal(third.memberId, first.memberId);
    assert.notEqual(third.messageId, first.messageId);
    assert.ok(later.every((obs: any) => !host.messages.get(first.messageId).content.includes(obs.id)
      && !host.messages.get(second.messageId).content.includes(obs.id)
      && host.messages.get(third.messageId).content.includes(obs.id)));

    const writer = users.find((member: any) => member.id === first.memberId);
    const caller = {member:writer,topicId:profileTopic.id};
    const saved = await entry.invoke('profiles.write', {
      model:key, baseVersion:1, lines:{...empty,strengths:[positiveLine(firstNotes)]},
    }, caller);
    const reviewed = readReviewed(host);
    await assert.rejects(() => entry.invoke('profiles.write', {
      model:key, baseVersion:1, lines:{...empty,cautions:[negativeLine(later)]},
    }, caller), /版本冲突/);
    time += DAY + 1000;
    const next = due(await mp.checkWakeup(time));
    const valid = await entry.invoke('profiles.write', {
      model:key, baseVersion:saved.version, lines:{...saved.lines,cautions:[negativeLine(later)]},
    });
    assert.equal(valid.lines.cautions.length, 1);
    const unexpected = later.filter((obs: any) => reviewed.has(obs.id)).length;
    assert.deepEqual([unexpected, next], [0, true]);
  });
});

test('a write that names its notice settles that notice, and only cross-family members may answer it', async () => {
  await fixture(async ({ host, entry, mp, users, makeObs, profileTopic }: any) => {
    let time = Date.now();
    Date.now = () => time;
    await threeNotes(makeObs, users, '+');
    const notice = (await mp.checkWakeup(time)).woke.find((item: any) => item.model === key);
    assert.ok(notice);
    const writer = users.find((member: any) => member.id === notice.memberId);
    // Answering a notice needs the reviewed sections; a families-only write is refused before any version change.
    await assert.rejects(() => entry.invoke('profiles.write', {
      model: key, baseVersion: 1, notice: notice.messageId, families: ['family-0'],
    }, { member: writer, topicId: profileTopic.id }), /回应通知要传 lines/);
    assert.equal((await entry.invoke('profiles.get', { model: key })).profile.version, 1);
    assert.ok(stored(host).notices[notice.messageId]);
    // The observed model's own member cannot settle its notice, even with empty sections.
    await assert.rejects(() => entry.invoke('profiles.write', {
      model: key, baseVersion: 1, notice: notice.messageId, lines: { strengths: [], cautions: [], review: [] },
    }, { member: users[0], topicId: profileTopic.id }), /系列都已核实且互不重叠/);
    await assert.rejects(() => entry.invoke('profiles.write', {
      model: key, baseVersion: 1, notice: 'msg_unknown', lines: { strengths: [], cautions: [], review: [] },
    }, { member: writer, topicId: profileTopic.id }), /待回应的画像唤醒通知/);
    // The reviewer looked at the batch and deliberately writes nothing new: the whole notice is settled.
    await entry.invoke('profiles.write', {
      model: key, baseVersion: 1, notice: notice.messageId, lines: { strengths: [], cautions: [], review: [] },
    }, { member: writer, topicId: profileTopic.id });
    const shown = host.messages.get(notice.messageId).content;
    const reviewed = readReviewed(host);
    assert.ok(reviewed.size >= 3 && [...reviewed].every((id) => shown.includes(id)));
    time += 2 * DAY;
    assert.equal(due(await mp.checkWakeup(time)), false);
  });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stored(host: any): any {
  return JSON.parse(readFileSync(join(host.home, 'data', 'model-profiles', 'wakeup.json'), 'utf8')).models[key];
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function noticeFor(mp: any, time: number, reason: string): Promise<any> {
  const notice = (await mp.checkWakeup(time)).woke.find((item: any) => item.model === key);
  assert.equal(notice?.reason, reason);
  return notice;
}

test('answering a particular notice keeps another for the same recipient usable after a conflict', async () => {
  await fixture(async ({ host, entry, mp, users, makeObs, profileTopic, negativeLine }: any) => {
    let time = Date.now();
    Date.now = () => time;
    const initial = [await makeObs(users[1], '+', 'one'), await makeObs(users[2], '+', 'two')];
    const first = await noticeFor(mp, time, 'evidence');
    time += DAY + 1000;
    const second = await noticeFor(mp, time, 'evidence');
    assert.notEqual(second.memberId, first.memberId);
    await host.a2a.stop(profileTopic.id, first.memberId, {force:true});
    time += DAY + 1000;
    const later = [];
    for (const i of [1, 2, 1]) later.push(await makeObs(users[i], '-', 'later ' + later.length));
    const third = await noticeFor(mp, time, 'evidence');
    assert.equal(third.memberId, first.memberId);
    for (const obs of later) {
      assert.ok(!host.messages.get(first.messageId).content.includes(obs.id));
      assert.ok(host.messages.get(third.messageId).content.includes(obs.id));
    }
    const caller = {member:users.find((user: any) => user.id === first.memberId),topicId:profileTopic.id};
    const saved = await entry.invoke('profiles.write', {model:key,baseVersion:1,notice:first.messageId,lines:empty}, caller);
    const afterFirst = stored(host);
    assert.deepEqual(new Set(afterFirst.reviewedEvidenceIds), new Set(initial.map((obs: any) => obs.id)));
    assert.ok(!afterFirst.notices[first.messageId] && afterFirst.notices[third.messageId] && afterFirst.notices[second.messageId]);
    const thirdWrite = {model:key, notice:third.messageId, lines:{...empty,cautions:[negativeLine(later)]}};
    await assert.rejects(() => entry.invoke('profiles.write', {...thirdWrite,baseVersion:1}, caller), /版本冲突/);
    assert.deepEqual(stored(host), afterFirst);
    const retried = await entry.invoke('profiles.write', {...thirdWrite,baseVersion:saved.version}, caller);
    assert.equal(retried.lines.cautions.length, 1);
    assert.ok(!stored(host).notices[third.messageId] && stored(host).notices[second.messageId]);
  });
});

test('a member can remove a demoted conclusion by following the expiry notice with no recent observations', async () => {
  await fixture(async ({ host, entry, mp, users, makeObs, profileTopic, positiveLine }: any) => {
    let time = Date.now();
    Date.now = () => time;
    const pair = [await makeObs(users[1], '+', 'old A'), await makeObs(users[2], '+', 'old B')];
    await entry.invoke('profiles.write', {model:key,baseVersion:1,lines:{...empty,strengths:[positiveLine(pair)]}});
    time += 15 * DAY;
    const expired = await mp.checkExpiry(time);
    assert.ok(expired.demoted.some((row: any) => row.key === key && row.count === 1));
    const notice = await noticeFor(mp, time, 'expired');
    const msg = host.messages.get(notice.messageId);
    assert.ok(!msg.content.includes('近期观察：') && msg.content.includes('删掉过时结论'));
    const base = (await entry.invoke('profiles.get', {model:key})).profile;
    assert.equal(base.lines.review.length, 1);
    assert.ok(msg.content.includes('baseVersion: ' + base.version));
    const asksForNotice = msg.content.includes('notice');
    const input = {model:key,baseVersion:base.version,lines:empty};
    const caller = {member:users.find((user: any) => user.id === notice.memberId),topicId:profileTopic.id};
    const registered = !!stored(host).notices?.[notice.messageId];
    let saved, error;
    try {
      saved = await entry.invoke('profiles.write', {...input,...(asksForNotice ? {notice:notice.messageId} : {})}, caller);
    } catch (e) { error = e; }
    if (error) {
      const afterFailure = (await entry.invoke('profiles.get', {model:key})).profile;
      assert.equal(afterFailure.version, base.version);
      assert.equal(afterFailure.lines.review.length, 1);
      time += DAY + 1000;
      await mp.checkExpiry(time);
      const next = await mp.checkWakeup(time);
      const reminded = next.woke.some((item: any) => item.model === key) || next.deferred.includes(key);
      const control = await entry.invoke('profiles.write', input, caller);
      assert.equal(control.lines.review.length, 0);
    } else {
      assert.equal(saved.lines.review.length, 0);
    }
    assert.ifError(error);
  });
});

test('an unanswered evidence notice ages out even when the model receives no further notice', async () => {
  await fixture(async ({ host, entry, mp, users, makeObs, profileTopic }: any) => {
    let time = Date.now();
    Date.now = () => time;
    await makeObs(users[1], '+', 'work A');
    await makeObs(users[2], '+', 'work B');
    const notice = await noticeFor(mp, time, 'evidence');
    const caller = {member:users.find((user: any) => user.id === notice.memberId),topicId:profileTopic.id};
    time += 15 * DAY;
    await mp.checkExpiry(time);
    const next = await mp.checkWakeup(time);
    assert.ok(!next.woke.some((item: any) => item.model === key) && !next.deferred.includes(key));
    const stillStored = !!stored(host).notices?.[notice.messageId];
    const current = (await entry.invoke('profiles.get', {model:key})).profile;
    let accepted = false;
    try {
      await entry.invoke('profiles.write', {model:key,baseVersion:current.version,notice:notice.messageId,lines:empty}, caller);
      accepted = true;
    } catch (e) { assert.match((e as Error).message, /通知|notice/i); }
    const after = (await entry.invoke('profiles.get', {model:key})).profile;
    assert.deepEqual([stillStored, accepted, after.version], [false, false, current.version]);
  });
});

test('a handed-over notice can be settled by the member who took it over, once', async () => {
  await fixture(async ({ host, entry, mp, users, makeObs, profileTopic, positiveLine }: any) => {
    let time = Date.now();
    Date.now = () => time;
    const shownFirst = await threeNotes(makeObs, users, '+');
    const first = (await mp.checkWakeup(time)).woke.find((item: any) => item.model === key);
    assert.ok(first);
    const recipient = users.find((member: any) => member.id === first.memberId);
    const taker = users.find((member: any) => member.id !== first.memberId && member.id !== users[0].id);
    time += DAY + 1000;
    const later = await threeNotes(makeObs, users, '-');
    const second = (await mp.checkWakeup(time)).woke.find((item: any) => item.model === key);
    assert.ok(second && second.messageId !== first.messageId);
    const extra = await makeObs(users[1], '-', 'arrived after both notices');

    // The taker hits a version conflict first; the notice stays pending and the same ID can be retried.
    await assert.rejects(() => entry.invoke('profiles.write', {
      model: key, baseVersion: 0, notice: first.messageId, lines: { strengths: [positiveLine(shownFirst.slice(0, 2))], cautions: [], review: [] },
    }, { member: taker, topicId: profileTopic.id }), /版本冲突/);
    assert.ok(stored(host).notices[first.messageId]);
    const saved = await entry.invoke('profiles.write', {
      model: key, baseVersion: 1, notice: first.messageId, lines: { strengths: [positiveLine(shownFirst.slice(0, 2))], cautions: [], review: [] },
    }, { member: taker, topicId: profileTopic.id });
    assert.equal(saved.updatedBy, taker.id);

    const shown = host.messages.get(first.messageId).content;
    const reviewed = readReviewed(host);
    assert.ok(shownFirst.every((obs: any) => reviewed.has(obs.id)));
    assert.ok([...reviewed].every((id) => shown.includes(id)));
    assert.ok(later.every((obs: any) => !reviewed.has(obs.id)) && !reviewed.has(extra.id));
    const notices = stored(host).notices;
    assert.ok(!notices[first.messageId] && notices[second.messageId]);

    // The original recipient replying late with the same ID is refused; the other notice is still answerable.
    await assert.rejects(() => entry.invoke('profiles.write', {
      model: key, baseVersion: saved.version, notice: first.messageId, lines: saved.lines,
    }, { member: recipient, topicId: profileTopic.id }), /待回应的画像唤醒通知/);
    const settledSecond = await entry.invoke('profiles.write', {
      model: key, baseVersion: saved.version, notice: second.messageId, lines: saved.lines,
    }, { member: recipient, topicId: profileTopic.id });
    assert.equal(settledSecond.version, saved.version + 1);
    assert.ok(!readReviewed(host).has(extra.id));
  });
});
