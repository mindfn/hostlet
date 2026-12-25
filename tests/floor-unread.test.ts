import assert from 'node:assert/strict';
import { test } from 'node:test';
import { echoAdapter } from './fixtures/echo-adapter.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import type { Member } from '../src/core/types.ts';
import { mention, registerTestNotifier, runSessionMcp, testHost, until } from './helpers.ts';

type Host = Awaited<ReturnType<typeof testHost>>;

const owner = { kind: 'member', id: 'owner' } as const;
const idleIn = (t: Host, topicId: string) => t.a2a.live(topicId).length === 0 && t.a2a.unread(topicId).every((u) => u.memberId === 'owner');
const waitIdle = (t: Host, topicId: string, what = 'the topic to settle') => until(() => idleIn(t, topicId), what);
const inputOf = (t: Host, topicId: string, memberId: string, index = -1) => {
  const turns = t.a2a.turns(topicId).filter((turn) => turn.memberId === memberId).sort((a, b) => a.startedAt - b.startedAt);
  return t.turnInput(turns.at(index));
};

/** Call the MCP address the host would hand to this member's CLI. */
async function mcp(t: Host, topicId: string, memberId: string) {
  const member = t.members.get(memberId)!;
  const servers = await runSessionMcp(t.host.runtime, { topicId, member });
  const call = async (server: string, method: string, params: unknown = {}) => {
    const { url, headers } = servers.find((s) => s.name === server)!;
    const res = await fetch(url!, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return ((await res.json()) as { result: any }).result;
  };
  const tool = async (server: string, name: string, args: unknown = {}) => {
    const result = await call(server, 'tools/call', { name, arguments: args });
    return { text: result.content[0].text as string, isError: result.isError === true };
  };
  return { call, tool };
}


// Regression by Vela (@astra): looking up an already-handled hand-over must not deepen a new turn.
for(const limit of [0,1]) for(const tool of ['topic_read','message_get']) {
  test('a new owner request in the old floor can be handed on after '+tool+' maxDepth='+limit, async () => {
    const t=await testHost();
    try {
      t.config.set('settings','a2a.autoAllow',false);
      t.config.set('settings','a2a.maxDepth',limit);
      const [bob,pat,ann]=['bob','pat','ann'].map(handle=>t.members.save({name:handle,handle,adapter:'plain'})) as [Member, Member, Member];
      const topicId=t.topics.create({title:'review: new request'}).id;
      const cards=t.host.runtime.get('cards');
      const find=(content: string)=>t.messages.page(topicId,{limit:50}).find(m=>m.content===content);
      const live=()=>t.a2a.live(topicId).find(x=>x.memberId===pat.id)!;
      const turns=()=>t.a2a.turns(topicId).filter(x=>x.memberId===pat.id);
      const waiting=()=>t.a2a.pending({topicId,memberId:pat.id});
      const gate=async ()=>{
        await until(()=>cards.pending({topicId}).length===1,'turn to be waiting for permission');
        const c=cards.pending({topicId})[0]!, v=c.parts[0] as unknown as { ask: string; rev: number };
        return ()=>cards.answer(c.id,'owner',{ask:v.ask,rev:v.rev,picked:['yes']});
      };
      const root=t.a2a.send({topicId,from:owner,targets:[bob.id],content:'old job\n!ask\n!say NO_REPLY'}).message;
      const finishBob=await gate();
      const bobClient=await mcp(t,topicId,bob.id);
      const oldBody='first request to Pat\n!say OLD_JOB_DONE';
      const first=await bobClient.tool('hostlet','post_message',{content:oldBody,replyTo:root.id,targets:[pat.id]});
      assert.equal(first.isError,false,first.text);
      const old=find(oldBody)!;
      finishBob();
      await waitIdle(t,topicId);
      assert.equal(turns().length,1);
      const oldDepth=turns()[0]!.depth;
      assert.equal(oldDepth,1);
      assert.ok(find('OLD_JOB_DONE'));
      assert.equal(waiting().length,0);
      const fresh=t.a2a.send({topicId,from:owner,targets:[pat.id],content:'new owner request\n!ask\n!say NO_REPLY',replyTo:root.id}).message;
      const finishPat=await gate();
      const patClient=await mcp(t,topicId,pat.id);
      const before=live().depth;
      assert.equal(before,0);
      const lookup=await patClient.tool('hostlet',tool,tool==='topic_read'?{thread:old.id}:{ids:[old.id]});
      assert.equal(lookup.isError,false,lookup.text);
      assert.ok(lookup.text.includes(old.id));
      const after=live().depth;
      assert.deepEqual(live().read,[fresh.id]);
      assert.deepEqual(waiting().map(({messageId})=>messageId),[fresh.id]);
      if(!limit) {
        finishPat();
        await waitIdle(t,topicId);
        const next=t.a2a.send({topicId,from:owner,content:'please continue'}).message;
        const target=next.to.map(id=>t.members.get(id)?.handle);
        await waitIdle(t,topicId);
        assert.deepEqual(target,['pat'],'the last owner contact should stay Pat');
        assert.equal(after,0);
        return;
      }
      const next='a new task for Ann';
      const sent=await patClient.tool('hostlet','post_message',{content:next,targets:[ann.id]});
      const delivered=find(next)?.to.includes(ann.id)??false;
      finishPat();
      await waitIdle(t,topicId);
      assert.equal(delivered,true,'a completed request in the same floor must not exhaust a new hand-over');
      assert.equal(after,0);
    } finally {await t.close()}
  });
}

function refusingAppendPlugin(attempts: unknown[]): Plugin {
  return {
    name: 'test-refusing-append-adapter',
    start(ctx) {
      ctx.implement('adapter', { name: 'refusing-append', adapter: {
        ...echoAdapter,
        open(instanceCtx) {
          const instance = echoAdapter.open(instanceCtx);
          return {
            ...instance,
            async append(input) {
              attempts.push(input);
              throw new Error('append refused by the test client');
            },
          };
        },
      } });
    },
  };
}

test('all floors scan a single background window even when the next input is on the main line', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'floors' });
  const topicId = topic.id;
  t.a2a.hold(true);
  const a1 = t.a2a.send({ topicId, from: owner, content: '@ann A1\n!say floor-a-response', targets: [ann.id] }).message;
  t.messages.publish({ topicId, from: owner, content: 'A middle context', replyTo: a1.id });
  t.a2a.hold(false);
  await waitIdle(t, topicId, 'floor A first reply');

  // The next ordinary turn scans this note, wherever its default reply goes.
  t.messages.publish({ topicId, from: owner, content: 'A postscript after the first answer', replyTo: a1.id });
  t.a2a.send({ topicId, from: owner, content: '@ann B1\n!say floor-b-response', targets: [ann.id] });
  await waitIdle(t, topicId, 'floor B reply');
  t.messages.publish({ topicId, from: owner, content: 'mainline during in-floor work' });

  const a2 = t.a2a.send({ topicId, from: owner, content: '@ann A2\n!say floor-a2-response', targets: [ann.id], replyTo: a1.id }).message;
  await waitIdle(t, topicId, 'floor A follow-up');
  const a2Input = inputOf(t, topicId, ann.id);
  assert.match(a2Input, /A2/);
  assert.match(inputOf(t, topicId, ann.id, 0), /A middle context/);
  assert.match(inputOf(t, topicId, ann.id, 1), /A postscript after the first answer/, 'a recent reply is a starting point even with a read root');
  assert.doesNotMatch(a2Input, /A postscript after the first answer|A middle context/);
  assert.match(a2Input, /mainline during in-floor work/);
  assert.doesNotMatch(a2Input, /floor-b-response/, 'own replies stay out of the window');

  const cursorCols = (t.host.runtime.get('store').db.prepare('PRAGMA table_info(a2a_cursors)').all() as { name: string }[]).map((r) => r.name);
  const addressedCols = (t.host.runtime.get('store').db.prepare('PRAGMA table_info(a2a_addressed)').all() as { name: string }[]).map((r) => r.name);
  assert.ok(!cursorCols.includes('floor') && !addressedCols.includes('floor'), 'progress is inferred from the existing records without a migration');

  const main = t.say(topicId, `${mention('ann')} main question`).message;
  await waitIdle(t, topicId, 'main-line reply');
  const mainInput = inputOf(t, topicId, ann.id);
  assert.doesNotMatch(mainInput, /mainline during in-floor work/, 'already scanned by the preceding turn');
  assert.doesNotMatch(mainInput, /floor-a-response|floor-b-response|floor-a2-response/, 'main-line context has no floor replies');
  const mainReply = t.messages.page(topicId, { limit: 200 }).filter((m) => m.from.id === ann.id).at(-1)!;
  assert.equal(mainReply.thread, main.id);
  await t.close();
});

test('first visit to an old floor uses the nearest two parent excerpts without traversing to the head', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'old floor' });
  const topicId = topic.id;
  const head = t.messages.publish({ topicId, from: owner, content: 'old floor head' });
  const x1 = t.messages.publish({ topicId, from: owner, content: 'floor background one', replyTo: head.id });
  const x2 = t.messages.publish({ topicId, from: owner, content: 'floor background two', replyTo: x1.id });
  const x3 = t.messages.publish({ topicId, from: owner, content: 'floor background three', replyTo: x2.id });
  const x4 = t.messages.publish({ topicId, from: owner, content: 'floor background four', replyTo: x3.id });
  t.messages.publish({ topicId, from: owner, content: 'scoped floor secret', replyTo: x4.id, visibility: [ann.id] });
  const x5 = t.messages.publish({ topicId, from: owner, content: 'directly answered background', replyTo: x4.id });
  const direct = t.a2a.send({ topicId, from: owner, content: '@ann please answer the floor', targets: [ann.id], replyTo: x5.id }).message;
  await waitIdle(t, topicId, 'first floor visit');

  const input = inputOf(t, topicId, ann.id);
  for (const text of ['floor background four', 'directly answered background', 'please answer the floor']) assert.match(input, new RegExp(text));
  assert.doesNotMatch(input, /old floor head|floor background one|floor background two|floor background three/, 'oldest background is omitted first');
  assert.doesNotMatch(input, /scoped floor secret/, 'a public turn does not receive scoped floor messages');
  assert.match(input, /共 4 条未读没有展开/);
  assert.ok(input.includes(`topic_read(thread=${direct.id})`));
  assert.equal((input.match(/directly answered background/g) ?? []).length, 1, 'a direct target is deduplicated');

  const again = t.a2a.send({ topicId, from: owner, content: '@ann incremental follow-up', targets: [ann.id], replyTo: direct.id }).message;
  await waitIdle(t, topicId, 'incremental floor revisit');
  const next = inputOf(t, topicId, ann.id);
  assert.match(next, /incremental follow-up/);
  assert.doesNotMatch(next, /old floor head|floor background three|floor background four/, 'a revisit reaches up only two levels');
  assert.ok(again.seq);
  await t.close();
});

test('a long background item costs just one clipped anchor beside a full directed item', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'budget' });
  const topicId = topic.id;
  const head = t.messages.publish({ topicId, from: owner, content: 'budget floor head' });
  const hugeText = `huge-${'好'.repeat(6200)}`;
  t.messages.publish({ topicId, from: owner, content: hugeText });
  const target = t.messages.publish({ topicId, from: owner, content: 'small direct target', replyTo: head.id });
  t.messages.publish({ topicId, from: owner, content: 'small newest background', replyTo: target.id });
  t.a2a.send({ topicId, from: owner, content: '@ann budget question', targets: [ann.id], replyTo: target.id });
  await waitIdle(t, topicId, 'budget floor turn');
  const input = inputOf(t, topicId, ann.id);
  assert.match(input, /budget floor head|small direct target|small newest background|budget question/);
  assert.ok(input.includes('huge-' + '好'.repeat(54) + '…'));
  assert.doesNotMatch(input, /好{55}/);
  assert.ok(input.includes(head.id) && input.includes('message_get'));
  await t.close();
});

test('an oversized floor head has a short anchor while the directed item stays intact', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'oversized floor head' });
  const topicId = topic.id;
  const tail = 'OVERSIZED_HEAD_TAIL';
  const head = t.messages.publish({ topicId, from: owner, content: `${'🙂'.repeat(6100)}${tail}` });
  const target = t.messages.publish({ topicId, from: owner, content: 'small direct target under an oversized head', replyTo: head.id });
  t.messages.publish({ topicId, from: owner, content: 'small newest background under an oversized head', replyTo: target.id });
  t.a2a.send({ topicId, from: owner, content: '@ann answer under the oversized head', targets: [ann.id], replyTo: target.id });
  await waitIdle(t, topicId, 'oversized-head floor turn');
  const input = inputOf(t, topicId, ann.id);
  assert.match(input, /small direct target under an oversized head/, 'the direct target is exempt from the background budget');
  assert.match(input, /answer under the oversized head/, 'the batch is exempt from the background budget');
  assert.match(input, /small newest background under an oversized head/, 'an unread sibling is a short anchor');
  assert.doesNotMatch(input, new RegExp(tail), 'the oversized floor head itself is omitted');
  assert.ok(input.includes(head.id) && input.includes('message_get'));
  assert.ok(input.includes('🙂'.repeat(59) + '…'));
  await t.close();
});

test('a main-line opener accepts both floor and main-line additions without moving', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'main-line floor opener' });
  const topicId = topic.id;
  const cards = t.host.runtime.get('cards');
  t.config.set('settings', 'a2a.autoAllow', false);
  const a1 = t.say(topicId, `${mention('ann')} A1\n!ask\n!say A done`).message;
  await until(() => cards.pending({ topicId }).length === 1, 'floor A turn to wait');
  const live = t.a2a.live(topicId)[0]!;
  assert.equal(live.thread, a1.id, 'a main-line member message opens its own floor');

  const a2 = t.a2a.send({ topicId, from: owner, content: '@ann A2', targets: [ann.id], replyTo: a1.id }).message;
  await until(() => live.read.includes(a2.id), 'same-floor A2 to append');
  const b1 = t.say(topicId, `${mention('ann')} B1`).message;
  await until(() => live.delivered.includes(b1.id), 'second main-line input to append');
  assert.deepEqual(live.read, [a1.id, a2.id, b1.id]);
  assert.deepEqual(t.a2a.unread(topicId), []);
  assert.equal(live.replyTo, a1.id);

  const ask = cards.pending({ topicId })[0]!.parts[0] as { ask: string; rev: number };
  cards.answer(live.messageId, 'owner', { ask: ask.ask, rev: ask.rev, picked: ['yes'] });
  await waitIdle(t, topicId);
  const replies = t.messages.page(topicId, { limit: 200 }).filter((m) => m.from.id === ann.id);
  assert.equal(replies.length, 1);
  assert.deepEqual([replies[0]!.thread, replies[0]!.read], [a1.id, [a1.id, a2.id, b1.id]]);
  await t.close();
});

test('a client refusing append leaves same-floor input unread for the next turn', async () => {
  const attempts: unknown[] = [];
  const t = await testHost(undefined, [refusingAppendPlugin(attempts)]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'refusing-append' });
  const topic = t.topics.create({ title: 'append refused' });
  const topicId = topic.id;
  const cards = t.host.runtime.get('cards');
  t.config.set('settings', 'a2a.autoAllow', false);
  const a1 = t.say(topicId, `${mention('ann')} A1\n!ask\n!say A done`).message;
  await until(() => cards.pending({ topicId }).length === 1, 'refusing client turn to wait');
  const live = t.a2a.live(topicId)[0]!;

  const a2 = t.a2a.send({ topicId, from: owner, content: '@ann A2', targets: [ann.id], replyTo: a1.id }).message;
  await until(() => attempts.length === 1, 'the running client to refuse the append');
  assert.deepEqual(live.delivered, [a1.id]);
  assert.deepEqual(live.read, [a1.id], 'a refused append is not merged into the running turn');
  assert.deepEqual(t.a2a.unread(topicId).map((u) => u.messageId), [a2.id], 'a refused append stays unread');

  const ask = cards.pending({ topicId })[0]!.parts[0] as { ask: string; rev: number };
  cards.answer(live.messageId, 'owner', { ask: ask.ask, rev: ask.rev, picked: ['yes'] });
  await until(() => t.a2a.turns(topicId).length === 2 && idleIn(t, topicId), 'the waiting input to run after the first turn');
  const replies = t.messages.page(topicId, { limit: 200 }).filter((m) => m.from.id === ann.id);
  assert.equal(replies.length, 2);
  assert.deepEqual([replies[0]!.thread, replies[0]!.read], [a1.id, [a1.id]]);
  assert.deepEqual([replies[1]!.thread, replies[1]!.read], [a1.id, [a2.id]]);
  assert.match(inputOf(t, topicId, ann.id), /@ann A2/);
  await t.close();
});

test('without append, the next turn sees all pending floors, but only takes its own', async () => {
  const t = await testHost();
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'plain' });
  const topic = t.topics.create({ title: 'strict order' });
  const topicId = topic.id;
  const cards = t.host.runtime.get('cards');
  t.config.set('settings', 'a2a.autoAllow', false);
  const a1 = t.say(topicId, `${mention('pat')} A1\n!ask`).message;
  await until(() => cards.pending({ topicId }).length === 1, 'the first plain-client turn to wait');
  const live = t.a2a.live(topicId)[0]!;
  const b1 = t.say(topicId, `${mention('pat')} B1`).message;
  const a2 = t.a2a.send({ topicId, from: owner, content: '@pat A2', targets: [pat.id], replyTo: a1.id }).message;
  const a3 = t.a2a.send({ topicId, from: owner, content: '@pat A3', targets: [pat.id], replyTo: a2.id }).message;
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(live.read, [a1.id], 'a client without append cannot take A2 past B1');
  assert.deepEqual(t.a2a.unread(topicId).map((u) => u.messageId), [b1.id, a2.id, a3.id], 'refused input stays unread');

  const ask = cards.pending({ topicId })[0]!.parts[0] as { ask: string; rev: number };
  cards.answer(live.messageId, 'owner', { ask: ask.ask, rev: ask.rev, picked: ['yes'] });
  await until(() => t.a2a.turns(topicId).length === 3 && idleIn(t, topicId), 'all queued turns to finish');
  const replies = t.messages.page(topicId, { limit: 200 }).filter((m) => m.from.id === pat.id);
  assert.equal(replies.length, 3);
  const second = t.a2a.turns(topicId).reverse()[1]!;
  assert.deepEqual(second.trace?.delivered, [b1.id, a2.id, a3.id]);
  assert.deepEqual(second.trace?.read, [b1.id]);
  assert.deepEqual([replies[0]!.thread, replies[0]!.read], [a1.id, [a1.id]]);
  assert.deepEqual([replies[1]!.thread, replies[1]!.read], [b1.id, [b1.id]], 'B1 runs before the later floor-A messages');
  assert.deepEqual([replies[2]!.thread, replies[2]!.read], [a1.id, [a2.id, a3.id]], 'consecutive same-floor messages batch even without append');
  await t.close();
});

test('bystander filtering keeps useful context and prompt labels directed recipients', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'bystanders' });
  const topicId = topic.id;
  const system = { kind: 'system', id: 'ops' } as const;
  const plugin = await registerTestNotifier(t, 'ops-plugin');
  t.messages.publish({ topicId, from: system, content: 'operational notice for bob', to: [bob.id] });
  t.messages.publish({ topicId, from: { kind: 'member', id: plugin.id }, content: 'plugin operational notice for bob', to: [bob.id] });
  t.messages.publish({ topicId, from: system, content: 'operational broadcast' });
  t.messages.publish({ topicId, from: { kind: 'member', id: plugin.id }, content: 'plugin operational broadcast' });
  t.messages.publish({
    topicId, from: owner, content: '',
    parts: [{ type: 'reference', dir: 'out', address: 'chat-other/msg_receipt', title: 'receipt', summary: 'pure receipt noise' }],
  });
  const external = t.messages.publish({
    topicId, from: owner, content: '',
    parts: [{ type: 'excerpt', text: 'visible external excerpt', title: 'source' }],
  });
  t.messages.publish({ topicId, from: owner, content: 'directed background for bob', to: [bob.id] });
  t.a2a.send({ topicId, from: system, content: '@ann operational self notice', targets: [ann.id] });
  await waitIdle(t, topicId, 'ann turn');

  const input = inputOf(t, topicId, ann.id);
  assert.doesNotMatch(input, /operational notice for bob|plugin operational notice for bob|pure receipt noise/, 'other recipients’ operational notices and pure outgoing receipts are filtered');
  assert.match(input, /operational broadcast/);
  assert.match(input, /plugin operational broadcast/);
  assert.ok(input.includes(external.id) && input.includes('[external excerpt]'), 'the external source has a lookup anchor');
  assert.doesNotMatch(input, /visible external excerpt/);
  const quoted = await (await mcp(t, topicId, ann.id)).tool('hostlet', 'message_get', { ids: [external.id] });
  assert.match(quoted.text, /visible external excerpt/);
  assert.match(input, /→Bob 用户[^\n]*directed background for bob/);
  assert.match(input, /\[给你的消息\]\n① 系统 找你[^\n]*\n@ann operational self notice/);
  await t.close();
});

test('a floor reference excerpt uses sixty Unicode characters and expands only once per turn', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'excerpts' });
  const topicId = topic.id;
  const head = t.a2a.send({ topicId, from: owner, content: `${'🙂'.repeat(70)}`, targets: [ann.id] }).message;
  await waitIdle(t, topicId, 'initial floor turn');
  await t.instances.seal(topicId, ann.id);
  t.a2a.hold(true);
  t.a2a.send({ topicId, from: owner, content: '@ann second in floor', targets: [ann.id], replyTo: head.id });
  t.a2a.send({ topicId, from: owner, content: '@ann third in floor', targets: [ann.id], replyTo: head.id });
  t.a2a.hold(false);
  await waitIdle(t, topicId, 'batched follow-ups');
  const input = inputOf(t, topicId, ann.id);
  assert.equal((input.match(new RegExp(`${'🙂'.repeat(59)}…`, 'u')) ?? []).length, 1, 'the same floor head expands once');
  assert.ok(!input.includes(`${'🙂'.repeat(60)}…`), 'the excerpt is counted in Unicode code points');
  await t.close();
});

test('topic_read paginates floors and cross-floor reads do not settle or merge into the running turn', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'cross-floor reads' });
  const topicId = topic.id;
  const cards = t.host.runtime.get('cards');
  t.config.set('settings', 'a2a.autoAllow', false);
  const a1 = t.say(topicId, `${mention('ann')} A question\n!ask`).message;
  await until(() => cards.pending({ topicId }).length === 1, 'floor A turn to wait');
  const live = t.a2a.live(topicId)[0]!;

  const bHead = t.messages.publish({ topicId, from: owner, content: 'B head' });
  const b1 = t.messages.publish({ topicId, from: owner, content: 'B one', replyTo: bHead.id });
  const b2 = t.messages.publish({ topicId, from: owner, content: 'B two', replyTo: b1.id });
  const bTask = t.a2a.send({ topicId, from: owner, content: '@ann B task', targets: [ann.id], replyTo: b2.id }).message;
  const client = await mcp(t, topicId, ann.id);

  const tail = await client.tool('hostlet', 'topic_read', { thread: bTask.id, limit: 1 });
  assert.equal(tail.isError, false);
  assert.match(tail.text, new RegExp(`#${bTask.seq}[\\s\\S]*B task`));
  assert.doesNotMatch(tail.text, /B one|B two/, 'a tail read of limit 1 returns only the tail');
  const forward = await client.tool('hostlet', 'topic_read', { thread: bHead.id, after: b1.seq, limit: 10 });
  assert.match(forward.text, new RegExp(`#${b2.seq}[\\s\\S]*#${bTask.seq}`));
  const backward = await client.tool('hostlet', 'topic_read', { thread: bHead.id, before: bTask.seq, limit: 1 });
  assert.match(backward.text, new RegExp(`#${b2.seq}`));
  assert.doesNotMatch(backward.text, new RegExp(`#${b1.seq}|#${bTask.seq}`));

  const got = await client.tool('hostlet', 'message_get', { ids: [bTask.id] });
  assert.equal(got.isError, false);
  assert.match(got.text, /B task/);
  assert.deepEqual(live.read, [a1.id], 'cross-floor reads do not merge into floor A');
  assert.deepEqual(t.a2a.pending({ topicId, memberId: ann.id }).map((u) => u.messageId), [a1.id, bTask.id]);
  assert.ok(live.delivered.includes(bTask.id));

  const ask = cards.pending({ topicId })[0]!.parts[0] as { ask: string; rev: number };
  cards.answer(live.messageId, 'owner', { ask: ask.ask, rev: ask.rev, picked: ['yes'] });
  await until(() => t.a2a.turns(topicId).length === 2 && idleIn(t, topicId), 'floor B to run after floor A');
  const replies = t.messages.page(topicId, { limit: 200 }).filter((m) => m.from.id === ann.id);
  assert.equal(replies.length, 2);
  assert.deepEqual(replies[0]!.read, [a1.id]);
  assert.deepEqual(replies[1]!.read, [bTask.id]);
  const bInput = inputOf(t, topicId, ann.id);
  assert.match(bInput, /B one|B two/, 'the unread floor still opens with its own background');
  await t.close();
});

test('a reopened session receives intervening public background from all floors', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'reopen floor' });
  const topicId = topic.id;
  const a1 = t.a2a.send({ topicId, from: owner, content: '@ann floor A opening\n!say floor-a-done', targets: [ann.id] }).message;
  await waitIdle(t, topicId, 'floor A before sealing');
  const bHead = t.messages.publish({ topicId, from: owner, content: 'floor B head' });
  t.messages.publish({ topicId, from: owner, content: 'floor B detail', replyTo: bHead.id });
  await t.instances.seal(topicId, ann.id);
  t.a2a.send({ topicId, from: owner, content: '@ann floor A continuation', targets: [ann.id], replyTo: a1.id });
  await waitIdle(t, topicId, 'reopened floor A session');
  const input = inputOf(t, topicId, ann.id);
  assert.match(input, /floor A opening/, 'the directly answered floor-A original is available to the reopened session');
  assert.match(input, /floor B head[\s\S]*floor B detail/);
  await t.close();
});

test('sealed replay carries the direct anchor without scanning any background', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'replay floor history' });
  const topicId = topic.id;
  const head = t.messages.publish({ topicId, from: owner, content: 'replay floor head' });
  t.messages.publish({ topicId, from: owner, content: 'prior floor context', replyTo: head.id });
  t.a2a.send({ topicId, from: owner, content: '@ann retry me\n!fail', targets: [ann.id], replyTo: head.id });
  await until(() => t.a2a.turns(topicId)[0]?.status === 'failed', 'the original floor turn to fail');
  const [failed] = t.a2a.turns(topicId);
  const otherHead = t.messages.publish({ topicId, from: owner, content: 'another floor head' });
  t.messages.publish({ topicId, from: owner, content: 'LATER IN ANOTHER FLOOR', replyTo: otherHead.id });
  await t.instances.seal(topicId, ann.id);
  assert.equal(t.a2a.retry(topicId, failed!.replyId, failed!.id).mode, 'replay');
  await until(() => t.a2a.turns(topicId).length === 2 && t.a2a.turns(topicId)[0]?.status === 'failed', 'the replayed floor turn to fail again');
  const input = inputOf(t, topicId, ann.id);
  assert.match(input, /\n---\n[\s\S]*@ann retry me/);
  assert.match(input, /replay floor head/);
  assert.doesNotMatch(input, /prior floor context|旁观背景/);
  assert.doesNotMatch(input, /LATER IN ANOTHER FLOOR/);
  await t.close();
});

test('the frozen cutoff keeps later same-floor background in the next window', async () => {
  const t = await testHost();
  t.config.set('settings', 'a2a.autoAllow', false);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topicId = t.topics.create({ title: 'delivered floor progress' }).id;
  const cards = t.host.runtime.get('cards');
  const send = (content: string, args: Record<string, unknown> = {}) =>
    t.a2a.send({ topicId, from: owner, targets: [ann.id], content, ...args }).message;
  const turns = () => t.a2a.turns(topicId).filter((turn) => turn.memberId === ann.id).sort((a, b) => a.startedAt - b.startedAt);

  const head = send('Question A\n!ask\n!say Answering the original question');
  await until(() => cards.pending({ topicId }).length === 1, 'the first floor turn to wait');
  const marker = 'COMMENT_DURING_THE_ANSWER';
  t.a2a.send({ topicId, from: owner, content: marker, targets: [], replyTo: head.id });
  const card = cards.pending({ topicId })[0]!;
  const ask = card.parts[0] as { ask: string; rev: number };
  cards.answer(card.id, 'owner', { ask: ask.ask, rev: ask.rev, picked: ['yes'] });
  await until(() => turns().length >= 1 && idleIn(t, topicId), 'the first floor turn to finish');
  send('Returning to the same question\n!say second answer', { replyTo: head.id });
  await until(() => turns().length >= 2 && idleIn(t, topicId), 'the return floor turn to finish');

  const [first, second] = turns();
  assert.equal(t.turnInput(first).includes(marker), false, 'the comment arrived after the first input was dispatched');
  assert.equal(t.turnInput(second).includes(marker), true, 'delivered-position progress does not skip the concurrent comment');
  await t.close();
});

test('an explicit cross-floor post_message answer settles a message read in that turn', async () => {
  const t = await testHost();
  t.config.set('settings', 'a2a.autoAllow', false);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topicId = t.topics.create({ title: 'explicit cross-floor answer' }).id;
  const cards = t.host.runtime.get('cards');
  const send = (content: string, args: Record<string, unknown> = {}) =>
    t.a2a.send({ topicId, from: owner, targets: [ann.id], content, ...args }).message;
  const turns = () => t.a2a.turns(topicId).filter((turn) => turn.memberId === ann.id).sort((a, b) => a.startedAt - b.startedAt);
  const pending = (id: string) => t.a2a.pending({ topicId, memberId: ann.id }).some((item) => item.messageId === id);

  send('A question\n!ask');
  await until(() => cards.pending({ topicId }).length === 1, 'floor A to wait for permission');
  const bRoot = t.a2a.send({ topicId, from: owner, content: 'B root', targets: [] }).message;
  const request = send('B question', { replyTo: bRoot.id });
  const client = await mcp(t, topicId, ann.id);
  await client.tool('hostlet', 'message_get', { ids: [request.id] });
  assert.equal(pending(request.id), true, 'cross-floor message_get is read-only while floor A is live');
  await client.tool('hostlet', 'post_message', { replyTo: request.id, targets: [], content: 'B explicit answer' });
  assert.equal(pending(request.id), false, 'the explicit answer settles the unread question');
  const published = t.messages.page(topicId, { thread: bRoot.id, after: 0 }).find((m) => m.content === 'B explicit answer');
  assert.deepEqual(published?.read, [request.id]);

  const card = cards.pending({ topicId })[0]!;
  const ask = card.parts[0] as { ask: string; rev: number };
  cards.answer(card.id, 'owner', { ask: ask.ask, rev: ask.rev, picked: ['yes'] });
  await until(() => idleIn(t, topicId), 'floor A and the settled floor to finish');
  assert.equal(turns().length, 1, 'the explicitly answered message does not open another turn');
  await t.close();
});

test('message_get in another topic does not consume that topic pending input', async () => {
  const t = await testHost();
  t.config.set('settings', 'a2a.autoAllow', false);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topicId = t.topics.create({ title: 'calling topic' }).id;
  t.a2a.send({ topicId, from: owner, targets: [ann.id], content: 'A question\n!ask' });
  await until(() => t.host.runtime.get('cards').pending({ topicId }).length === 1, 'the calling turn to wait');
  t.a2a.hold(true);
  const other = t.topics.create({ title: 'other pending topic' }).id;
  const request = t.a2a.send({ topicId: other, from: owner, content: 'A task belonging to another topic', targets: [ann.id] }).message;
  assert.equal(t.a2a.pending({ topicId: other, memberId: ann.id }).some((item) => item.messageId === request.id), true);
  const client = await mcp(t, topicId, ann.id);
  const got = await client.tool('hostlet', 'message_get', { ids: [request.id] });
  assert.equal(got.isError, false);
  assert.match(got.text, /A task belonging to another topic/);
  assert.equal(t.a2a.pending({ topicId: other, memberId: ann.id }).some((item) => item.messageId === request.id), true);
  await t.close();
});

test('sealed replay retains a lookup anchor for the complete directly answered original', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topicId = t.topics.create({ title: 'sealed replay direct original' }).id;
  const head = t.a2a.send({ topicId, from: owner, content: 'Long running discussion', targets: [] }).message;
  const tail = 'ORIGINAL_DECISION_TAIL';
  const parent = t.a2a.send({ topicId, from: owner, content: `Original decision. ${'details '.repeat(30)}${tail}`, targets: [], replyTo: head.id }).message;
  for (let i = 0; i < 6; i++) t.a2a.send({ topicId, from: owner, content: `later background ${i}`, targets: [], replyTo: head.id });
  t.a2a.send({ topicId, from: owner, content: 'Evaluate the original decision\n!fail', targets: [ann.id], replyTo: parent.id });
  await until(() => t.a2a.turns(topicId)[0]?.status === 'failed' && idleIn(t, topicId), 'the first evaluation to fail');
  const original = t.a2a.turns(topicId)[0]!;
  await t.instances.seal(topicId, ann.id);
  assert.equal(t.a2a.retry(topicId, original.replyId, original.id).mode, 'replay');
  await until(() => t.a2a.turns(topicId).length === 2 && t.a2a.turns(topicId).every((turn) => turn.status === 'failed'), 'the replay to fail');
  const replay = t.a2a.turns(topicId).find((turn) => turn.id !== original.id)!;
  for (const turn of [original, replay]) {
    assert.ok(t.turnInput(turn).includes(parent.id) && t.turnInput(turn).includes('Original decision.'));
    assert.doesNotMatch(t.turnInput(turn), new RegExp(tail));
  }
  assert.ok(t.messages.forMember(ann.id).get(parent.id)?.content.endsWith(tail));
  await t.close();
});

test('a fresh session returning to a floor reserves its head before newer background', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topicId = t.topics.create({ title: 'fresh session floor head' }).id;
  const tail = 'FLOOR_HEAD_TAIL';
  const head = t.a2a.send({ topicId, from: owner, content: `Thread origin. ${'details '.repeat(25)}${tail}`, targets: [] }).message;
  const direct = t.a2a.send({ topicId, from: owner, content: 'Specific decision to revisit', targets: [], replyTo: head.id }).message;
  t.a2a.send({ topicId, from: owner, content: 'First visit', targets: [ann.id], replyTo: direct.id });
  await waitIdle(t, topicId, 'the first floor visit');
  await t.instances.seal(topicId, ann.id);
  for (let i = 0; i < 5; i++) t.a2a.send({ topicId, from: owner, content: `new background ${i}`, targets: [], replyTo: head.id });
  t.a2a.send({ topicId, from: owner, content: 'Another visit to the thread', targets: [ann.id], replyTo: direct.id });
  await until(() => t.a2a.turns(topicId).length === 2 && idleIn(t, topicId), 'the fresh-session floor return');
  const first = t.a2a.turns(topicId).find((turn) => t.turnInput(turn).includes('First visit'))!;
  const second = t.a2a.turns(topicId).find((turn) => t.turnInput(turn).includes('Another visit to the thread'))!;
  assert.notEqual(first.sessionId, second.sessionId);
  const secondInput = t.turnInput(second);
  assert.ok(secondInput.includes(head.id) && secondInput.includes('Thread origin'));
  assert.match(secondInput, /Another visit to the thread/);
  assert.ok(!secondInput.includes(tail) && t.messages.forMember(ann.id).get(head.id)?.content.endsWith(tail));
  assert.match(secondInput, /Specific decision to revisit/);
  await t.close();
});

test('ordinary input from a connected conversation identity stays in floor background', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topicId = t.topics.create({ title: 'connected conversation input' }).id;
  let connector!: {
    id: string;
    send: (input: { topicId: string; targets: string[]; replyTo: string; content: string }) => { message: { id: string; thread: string | null } };
  };
  await t.host.runtime.load({
    name: 'test-conversation-connector',
    start(ctx) {
      connector = ctx.get('members').register(ctx, { name: 'Connected chat', handle: 'connectedchat', needsHandling: true, receive() {} });
    },
  });
  const head = t.a2a.send({ topicId, from: owner, content: 'Connected team discussion', targets: [] }).message;
  const marker = 'ORDINARY_CONNECTED_CHAT_DECISION';
  const inbound = connector.send({ topicId, targets: ['owner'], replyTo: head.id, content: marker }).message;
  t.a2a.send({ topicId, from: owner, content: 'Review the discussion in this floor', targets: [ann.id], replyTo: head.id });
  await until(() => t.a2a.live(topicId).length === 0 && t.a2a.turns(topicId).some((turn) => turn.memberId === ann.id), 'the floor review turn');
  assert.equal(t.members.get(connector.id)!.needsHandling, true);
  assert.equal(t.members.canReceive(connector.id), true);
  assert.equal(inbound.thread, head.id);
  assert.match(inputOf(t, topicId, ann.id), new RegExp(marker));
  await t.close();
});

test('reference excerpts do not leak scoped messages into a public turn', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topicId = t.topics.create({ title: 'reference visibility' }).id;
  const hidden = t.messages.publish({
    topicId, from: { kind: 'member', id: bob.id }, content: 'PRIVATE_SECRET_HEAD', visibility: [ann.id, 'owner'],
  });
  t.a2a.send({
    topicId, from: owner, content: 'public follow-up\n!say public-done', targets: [ann.id], replyTo: hidden.id, visibility: 'all',
  });
  await waitIdle(t, topicId, 'the public reference turn');
  const input = inputOf(t, topicId, ann.id);
  assert.match(input, /public follow-up/);
  assert.doesNotMatch(input, /PRIVATE_SECRET_HEAD/, 'the scoped message body is not expanded');
  assert.doesNotMatch(input, new RegExp(`Bob 的 ${hidden.id}「`), 'the scoped message author and excerpt are not expanded');
  await t.close();
});

test('a progress note in the floor does not settle intervening background', async () => {
  const t = await testHost();
  t.config.set('settings', 'a2a.autoAllow', false);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'plain' });
  const topicId = t.topics.create({ title: 'progress note coverage' }).id;
  const cards = t.host.runtime.get('cards');
  const send = (content: string, args: Record<string, unknown> = {}) =>
    t.a2a.send({ topicId, from: owner, targets: [ann.id], content, ...args }).message;
  const turns = () => t.a2a.turns(topicId).filter((turn) => turn.memberId === ann.id).sort((a, b) => a.startedAt - b.startedAt);

  const root = send('Floor root', { targets: [] });
  send('Primary question\n!ask', { replyTo: root.id });
  await until(() => cards.pending({ topicId }).length === 1, 'the primary turn to wait');
  const marker = 'INTERVENING_BACKGROUND_BEFORE_PROGRESS';
  send(marker, { targets: [], replyTo: root.id });
  const client = await mcp(t, topicId, ann.id);
  await client.tool('hostlet', 'post_message', { replyTo: root.id, targets: [], content: 'Progress update on the original question' });
  const posted = t.messages.page(topicId, { thread: root.id, after: 0 }).find((m) => m.content === 'Progress update on the original question');
  assert.deepEqual(posted?.read, [], 'a progress note claims nothing');

  const card = cards.pending({ topicId })[0]!;
  const ask = card.parts[0] as { ask: string; rev: number };
  cards.answer(card.id, 'owner', { ask: ask.ask, rev: ask.rev, picked: ['yes'] });
  await until(() => turns().length === 1 && idleIn(t, topicId), 'the primary turn to finish');
  send('Follow up in the same floor', { replyTo: root.id });
  await until(() => turns().length === 2 && idleIn(t, topicId), 'the follow-up turn to finish');

  const next = t.turnInput(turns()[1]);
  assert.match(next, new RegExp(marker), 'a member’s own floor writing does not advance floor progress past unseen background');
  await t.close();
});

test('a same-floor topic_read during a turn shows the late message but leaves it for its own delivery', async () => {
  const t = await testHost();
  t.config.set('settings', 'a2a.autoAllow', false);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'plain' });
  const topicId = t.topics.create({ title: 'tail-only coverage' }).id;
  const cards = t.host.runtime.get('cards');
  const send = (content: string, args: Record<string, unknown> = {}) =>
    t.a2a.send({ topicId, from: owner, targets: [ann.id], content, ...args }).message;
  const turns = () => t.a2a.turns(topicId).filter((turn) => turn.memberId === ann.id).sort((a, b) => a.startedAt - b.startedAt);
  const pending = (id: string) => t.a2a.pending({ topicId, memberId: ann.id }).some((item) => item.messageId === id);

  const root = send('Floor root', { targets: [] });
  send('Primary question\n!ask', { replyTo: root.id });
  await until(() => cards.pending({ topicId }).length === 1, 'the primary turn to wait');
  const marker = 'UNCOVERED_BODY_BEFORE_TAIL_READ';
  const bg = send(marker, { targets: [], replyTo: root.id });
  const tailInput = send('Addressed supplement at the tail', { replyTo: root.id });
  const client = await mcp(t, topicId, ann.id);
  const read = await client.tool('hostlet', 'topic_read', { thread: tailInput.id, limit: 1 });
  assert.equal(read.isError, false);
  assert.match(read.text, new RegExp(tailInput.id), 'the tail read returns the tail');
  assert.doesNotMatch(read.text, new RegExp(marker), 'the tail read does not reach the earlier background');
  assert.equal(pending(tailInput.id), true, 'reading the addressed tail does not claim it');
  assert.equal(pending(bg.id), false, 'unaddressed background is never pending');

  const card = cards.pending({ topicId })[0]!;
  const ask = card.parts[0] as { ask: string; rev: number };
  cards.answer(card.id, 'owner', { ask: ask.ask, rev: ask.rev, picked: ['yes'] });
  await until(() => turns().length === 2 && idleIn(t, topicId), 'the unclaimed tail to open one more turn');

  const next = t.turnInput(turns()[1]);
  assert.match(next, new RegExp(tailInput.id), 'the tail that was only read is handed over as a task');
  assert.match(next, new RegExp(marker), 'a short tail read does not advance floor progress over uncovered background');
  assert.equal(pending(tailInput.id), false, 'the turn that receives it settles it');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(turns().length, 2, 'reading it earlier costs exactly one extra turn, not a loop');
  await t.close();
});

test('continuous topic_read does not advance the public scan', async () => {
  const t = await testHost();
  t.config.set('settings', 'a2a.autoAllow', false);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'plain' });
  const topicId = t.topics.create({ title: 'continuous coverage' }).id;
  const cards = t.host.runtime.get('cards');
  const send = (content: string, args: Record<string, unknown> = {}) =>
    t.a2a.send({ topicId, from: owner, targets: [ann.id], content, ...args }).message;
  const turns = () => t.a2a.turns(topicId).filter((turn) => turn.memberId === ann.id).sort((a, b) => a.startedAt - b.startedAt);

  const root = send('Floor root', { targets: [] });
  send('Primary question\n!ask', { replyTo: root.id });
  await until(() => cards.pending({ topicId }).length === 1, 'the primary turn to wait');
  const marker = 'COVERED_BY_CONTINUOUS_READ';
  send(marker, { targets: [], replyTo: root.id });
  send('Addressed supplement at the tail', { replyTo: root.id });
  const client = await mcp(t, topicId, ann.id);
  const read = await client.tool('hostlet', 'topic_read', { thread: root.id, after: root.seq });
  assert.equal(read.isError, false);
  assert.match(read.text, new RegExp(marker), 'the continuous read reaches back to the first uncovered message');

  const card = cards.pending({ topicId })[0]!;
  const ask = card.parts[0] as { ask: string; rev: number };
  cards.answer(card.id, 'owner', { ask: ask.ask, rev: ask.rev, picked: ['yes'] });
  await until(() => turns().length === 2 && idleIn(t, topicId), 'the primary turn and the read-but-unclaimed tail to finish');
  assert.match(t.turnInput(turns()[1]), new RegExp(marker), 'only successful ordinary delivery confirms the window');
  send('Follow up after a continuous read', { replyTo: root.id });
  await until(() => turns().length === 3 && idleIn(t, topicId), 'the follow-up turn to finish');

  const next = t.turnInput(turns()[2]);
  assert.doesNotMatch(next, new RegExp(marker), 'covered background is not repeated');
  assert.match(next, /Follow up after a continuous read/);
  await t.close();
});

test('a missing public cursor starts a bounded window without changing delivery history', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topicId = t.topics.create({ title: 'legacy floor revisit' }).id;
  const head = t.messages.publish({ topicId, from: owner, content: 'legacy floor head' });
  t.messages.publish({ topicId, from: owner, content: 'legacy background one', replyTo: head.id });
  const x2 = t.messages.publish({ topicId, from: owner, content: 'legacy background two', replyTo: head.id });
  t.messages.publish({ topicId, from: owner, content: 'legacy background three', replyTo: x2.id });
  const direct = t.a2a.send({ topicId, from: owner, content: '@ann legacy first visit', targets: [ann.id], replyTo: x2.id }).message;
  await waitIdle(t, topicId, 'the legacy first visit');

  const db = t.host.runtime.get('store').db;
  db.prepare('DELETE FROM a2a_cursors WHERE topic_id = ? AND member_id = ?').run(topicId, ann.id);
  assert.deepEqual(t.a2a.turns(topicId)[0]!.trace?.delivered, [direct.id]);

  t.a2a.send({ topicId, from: owner, content: '@ann legacy revisit', targets: [ann.id], replyTo: direct.id });
  await until(() => t.a2a.turns(topicId).length === 2 && idleIn(t, topicId), 'the legacy revisit');
  const next = inputOf(t, topicId, ann.id);
  assert.match(next, /legacy revisit/);
  assert.match(next, /legacy floor head/, 'without evidence the floor head is served again');
  assert.match(next, /legacy background three/, 'recent background is repeated within the budget');
  await t.close();
});

test('public dispatch never turns private history into a background anchor', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topicId = t.topics.create({ title: 'scoped dispatch coverage' }).id;
  const send = (content: string, args: Record<string, unknown> = {}) =>
    t.a2a.send({ topicId, from: owner, targets: [ann.id], content, ...args }).message;
  const root = send('Workshop notes', { targets: [] });
  const scope = ['owner', ann.id];
  const turns = () => t.a2a.turns(topicId).filter((turn) => turn.memberId === ann.id).sort((a, b) => a.startedAt - b.startedAt);
  const idle = (n: number) => until(() => turns().length === n && idleIn(t, topicId), `${n} turns to finish`);

  send('Group planning question', { replyTo: root.id, visibility: scope });
  await idle(1);
  const marker = 'SCOPED_NOTE_BETWEEN_TURNS';
  send(marker, { targets: [], replyTo: root.id, visibility: scope });
  send('Public progress question', { replyTo: root.id });
  await idle(2);
  send('Resume group planning', { replyTo: root.id, visibility: scope });
  await idle(3);

  const [, publicTurn, groupTurn] = turns();
  assert.doesNotMatch(t.turnInput(publicTurn), new RegExp(marker), 'a public turn never receives the scoped note');
  assert.doesNotMatch(t.turnInput(groupTurn), new RegExp(marker), 'only public background can be projected');
  await t.close();
});

test('a public append cannot carry a private anchor', async () => {
  const t = await testHost();
  t.config.set('settings', 'a2a.autoAllow', false);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topicId = t.topics.create({ title: 'scoped append coverage' }).id;
  const cards = t.host.runtime.get('cards');
  const send = (content: string, args: Record<string, unknown> = {}) =>
    t.a2a.send({ topicId, from: owner, targets: [ann.id], content, ...args }).message;
  const root = send('Workshop notes', { targets: [] });
  const scope = ['owner', ann.id];
  const turns = () => t.a2a.turns(topicId).filter((turn) => turn.memberId === ann.id).sort((a, b) => a.startedAt - b.startedAt);

  send('Public planning question\n!ask', { replyTo: root.id });
  await until(() => cards.pending({ topicId }).length === 1, 'the public turn to wait');
  const marker = 'SCOPED_NOTE_DURING_PUBLIC_TURN';
  send(marker, { targets: [], replyTo: root.id, visibility: scope });
  const supplement = send('Additional public question', { replyTo: root.id });
  await until(() => t.a2a.live(topicId).some((turn) => turn.read.includes(supplement.id)), 'the public append to be accepted');

  const card = cards.pending({ topicId })[0]!;
  const ask = card.parts[0] as { ask: string; rev: number };
  cards.answer(card.id, 'owner', { ask: ask.ask, rev: ask.rev, picked: ['yes'] });
  await until(() => turns().length === 1 && idleIn(t, topicId), 'the public turn to finish');
  send('Return to the workshop notes', { replyTo: root.id, visibility: scope });
  await until(() => turns().length === 2 && idleIn(t, topicId), 'the scoped follow-up to finish');

  const [publicTurn, groupTurn] = turns();
  assert.match(t.turnInput(publicTurn), /Additional public question/, 'the public append was delivered');
  assert.doesNotMatch(t.turnInput(publicTurn), new RegExp(marker), 'the public input never carries the scoped note');
  assert.doesNotMatch(t.turnInput(groupTurn), new RegExp(marker), 'only public background can be projected');
  await t.close();
});

test('a short public page cannot reveal scoped background', async () => {
  const t = await testHost();
  t.config.set('settings', 'a2a.autoAllow', false);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'plain' });
  const topicId = t.topics.create({ title: 'scoped page coverage' }).id;
  const cards = t.host.runtime.get('cards');
  const send = (content: string, args: Record<string, unknown> = {}) =>
    t.a2a.send({ topicId, from: owner, targets: [ann.id], content, ...args }).message;
  const root = send('Workshop notes', { targets: [] });
  const scope = ['owner', ann.id];
  const turns = () => t.a2a.turns(topicId).filter((turn) => turn.memberId === ann.id).sort((a, b) => a.startedAt - b.startedAt);

  send('Public planning question\n!ask', { replyTo: root.id });
  await until(() => cards.pending({ topicId }).length === 1, 'the public turn to wait');
  const marker = 'SCOPED_NOTE_BEFORE_PUBLIC_TAIL';
  send(marker, { targets: [], replyTo: root.id, visibility: scope });
  const tail = send('Public calendar update', { targets: [], replyTo: root.id });
  const client = await mcp(t, topicId, ann.id);
  const page = await client.tool('hostlet', 'topic_read', { thread: tail.id, limit: 1 });
  assert.equal(page.isError, false);
  assert.match(page.text, new RegExp(tail.id), 'the tail read returns the public tail');
  assert.doesNotMatch(page.text, new RegExp(marker), 'the public page cannot show the scoped note');

  const card = cards.pending({ topicId })[0]!;
  const ask = card.parts[0] as { ask: string; rev: number };
  cards.answer(card.id, 'owner', { ask: ask.ask, rev: ask.rev, picked: ['yes'] });
  await until(() => turns().length === 1 && idleIn(t, topicId), 'the public turn to finish');
  send('Please check our workshop notes', { replyTo: root.id, visibility: scope });
  await until(() => turns().length === 2 && idleIn(t, topicId), 'the scoped follow-up to finish');

  const groupTurn = turns()[1]!;
  assert.doesNotMatch(t.turnInput(groupTurn), new RegExp(marker), 'only public background can be projected');
  await t.close();
});

test('a restart-style hold append of only the notice does not cover the background before it', async () => {
  let t = await testHost();
  t.config.set('settings', 'a2a.autoAllow', false);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topicId = t.topics.create({ title: 'restart hold append coverage' }).id;
  const send = (content: string, args: Record<string, unknown> = {}) =>
    t.a2a.send({ topicId, from: owner, targets: [ann.id], content, ...args }).message;
  const head = send('Workshop agenda', { targets: [] });
  send('Review the workshop dates\n!ask', { replyTo: head.id });
  const cards = t.host.runtime.get('cards');
  await until(() => cards.pending({ topicId }).length === 1, 'the first turn to wait');
  const live = t.a2a.live(topicId)[0]!;

  const marker = 'ROOM_CHANGED_DURING_RESTART_WAIT';
  send(marker, { targets: [], replyTo: head.id });
  t.a2a.hold(true);
  const notice = t.a2a.appendDuringHold({ topicId, memberId: ann.id, turnId: live.turnId },
    { from: owner, content: '宿主要重启，请在下一个可以停的地方结束这一轮' });
  assert.ok(notice, 'the hold notice is appended');
  await until(() => t.a2a.live(topicId)[0]?.delivered.includes(notice.id), 'the notice append to be accepted');
  t.a2a.hold(false);
  const card = cards.pending({ topicId })[0]!;
  const ask = card.parts[0] as { ask: string; rev: number };
  cards.answer(card.id, 'owner', { ask: ask.ask, rev: ask.rev, picked: ['yes'] });
  await until(() => t.a2a.turns(topicId).length === 1 && idleIn(t, topicId), 'the first turn to finish');

  assert.equal(notice.thread, null);
  assert.equal(t.a2a.turns(topicId)[0]!.trace?.read.includes(notice.id), true);
  assert.deepEqual(t.a2a.pending({ topicId, memberId: ann.id }), []);
  const home = t.home;
  await t.close(true);
  t = await testHost(home);
  t.a2a.send({ topicId, from: owner, targets: [ann.id], content: 'Continue the workshop\n!say done', replyTo: head.id });
  await until(() => t.a2a.turns(topicId).length >= 1 && idleIn(t, topicId), 'the post-restart follow-up to finish');
  const input = inputOf(t, topicId, ann.id);
  assert.equal(t.a2a.turns(topicId).filter((attempt) => attempt.trace?.delivered.includes(notice.id)).length, 1,
    'a successful steer was settled by the exact turn and is not sent again after restart');
  assert.ok(!input.includes(notice.id));
  assert.match(input, new RegExp(marker), 'the notice-only append did not cover the intervening background');
  await t.close();
});

test('a sealed replay that showed only the addressed tail does not cover the gap before it', async () => {
  const t = await testHost();
  t.config.set('settings', 'a2a.autoAllow', false);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'plain' });
  const topicId = t.topics.create({ title: 'sealed replay coverage' }).id;
  const cards = t.host.runtime.get('cards');
  const send = (content: string, args: Record<string, unknown> = {}) =>
    t.a2a.send({ topicId, from: owner, targets: [ann.id], content, ...args }).message;
  const turns = () => t.a2a.turns(topicId).filter((turn) => turn.memberId === ann.id).sort((a, b) => a.startedAt - b.startedAt);
  const decide = async (pick: string) => {
    await until(() => cards.pending({ topicId }).length === 1, 'permission question');
    const pendingCard = cards.pending({ topicId })[0]!;
    const part = pendingCard.parts.findLast((p) => (p as { type: string }).type === 'card') as { ask: string; rev: number };
    return () => cards.answer(pendingCard.id, 'owner', { ask: part.ask, rev: part.rev, picked: [pick] });
  };

  const head = send('Workshop timetable', { targets: [] });
  send('Review the workshop timetable\n!ask\n!say recorded', { replyTo: head.id });
  const settle = await decide('no');
  const marker = 'TIME_CHANGED_DURING_ORIGINAL_TURN';
  send(marker, { targets: [], replyTo: head.id });
  const tail = send('Please also check the location', { replyTo: head.id });
  const client = await mcp(t, topicId, ann.id);
  const page = await client.tool('hostlet', 'topic_read', { thread: tail.id, limit: 1 });
  assert.match(page.text, new RegExp(tail.id), 'the tail read returns the addressed tail');
  assert.doesNotMatch(page.text, new RegExp(marker), 'the tail read does not cover the background');
  settle();
  await until(() => turns()[0]?.status === 'failed' && idleIn(t, topicId), 'the original turn to fail');

  const initial = turns()[0]!;
  await t.instances.seal(topicId, ann.id);
  assert.equal(t.a2a.retry(topicId, initial.replyId, initial.id).mode, 'replay');
  (await decide('yes'))();
  await until(() => turns().length === 3 && idleIn(t, topicId), 'the replay and the read-but-unclaimed tail to finish');

  const later3 = turns().slice(1);
  assert.ok(later3.some((turn) => t.turnInput(turn).includes(tail.id)), 'the tail that was only read gets a delivery of its own');
  assert.ok(later3.some((turn) => t.turnInput(turn).includes(marker)), 'reading the tail did not cover the unread third message');

  const later = send('NEW_TOPIC_NOTE_AFTER_CATCH_UP', { targets: [], replyTo: head.id });
  send('Review the next week\n!say ok', { replyTo: head.id });
  await until(() => turns().length === 4 && idleIn(t, topicId), 'the catch-up turn to finish');
  send('Any other updates?\n!say done', { replyTo: head.id });
  await until(() => turns().length === 5 && idleIn(t, topicId), 'the confirmation turn to finish');
  assert.match(t.turnInput(turns()[3]), new RegExp(later.content), 'new background is served once delivered');
  assert.doesNotMatch(t.turnInput(turns()[4]), new RegExp(later.content), 'new background is not repeated after continuous coverage');
  await t.close();
});

test('an omission notice lets coverage pass over the omitted background', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topicId = t.topics.create({ title: 'omission notice coverage' }).id;
  // The request and its head fit; the two notes (about twenty code points each) do not.
  t.config.set('settings','a2a.inputBudget',45);
  const send = (content: string, args: Record<string, unknown> = {}) =>
    t.a2a.send({ topicId, from: owner, targets: [ann.id], content, ...args }).message;
  const turns = () => t.a2a.turns(topicId).filter((turn) => turn.memberId === ann.id).sort((a, b) => a.startedAt - b.startedAt);
  const head = send('Agenda', { targets: [] });
  send('First agenda note', { targets: [], replyTo: head.id });
  send('Latest agenda note', { targets: [], replyTo: head.id });
  send('Read this agenda\n!say ready', { replyTo: head.id });
  await until(() => turns().length === 1 && idleIn(t, topicId), 'the first turn to finish');
  assert.match(t.turnInput(turns()[0]), /共 2 条未读没有展开。topic_read\(after=1\)/, 'the head anchors the tree and the sibling notes exceed the budget');
  send('Proceed with the agenda\n!say done', { replyTo: head.id });
  await until(() => turns().length === 2 && idleIn(t, topicId), 'the follow-up to finish');
  assert.doesNotMatch(t.turnInput(turns()[1]), /First agenda note/, 'the omitted note counts as covered and is not repeated');
  assert.doesNotMatch(t.turnInput(turns()[1]), /Latest agenda note/, 'delivered background is not repeated either');
  await t.close();
});

test('a turn resumed after a restart can read a later same-floor message without swallowing it', async () => {
  let t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'plain' });
  const topicId = t.topics.create({ title: 'restart resume read' }).id;
  const send = (host: typeof t, content: string, args: Record<string, unknown> = {}) =>
    host.a2a.send({ topicId, from: owner, targets: [ann.id], content, ...args }).message;
  const turns = (host: typeof t) => host.a2a.turns(topicId).filter((turn) => turn.memberId === ann.id).sort((a, b) => a.startedAt - b.startedAt);
  const pending = (host: typeof t, id: string) => host.a2a.pending({ topicId, memberId: ann.id }).some((item) => item.messageId === id);
  const dispatched = () => t.a2a.live(topicId).some((turn) => turn.memberId === ann.id && turn.dispatchedAt !== undefined);

  const root = send(t, 'Floor root', { targets: [] });
  send(t, 'Work through the release\n!slow 3000', { replyTo: root.id });
  await until(dispatched, 'the original turn to reach the client before the restart');
  const home = t.home;
  await t.close(true);
  t = await testHost(home);
  // Recovery of the cut turn is the host's: it may already have started by the time the host is back.
  const interrupted = turns(t)[0]!;
  if (!t.a2a.live(topicId).length && turns(t).length === 1) t.a2a.retry(topicId, interrupted.replyId, interrupted.id);
  await until(dispatched, 'the recovery turn to reach the client');
  const late = send(t, 'One more thing in this floor', { replyTo: root.id });
  const client = await mcp(t, topicId, ann.id);
  const read = await client.tool('hostlet', 'topic_read', { thread: late.id, limit: 1 });
  assert.match(read.text, new RegExp(late.id), 'the recovery turn sees the late message');
  assert.equal(pending(t, late.id), true, 'seeing it does not claim it');
  await until(() => !pending(t, late.id) && idleIn(t, topicId), 'the late message to be delivered after the recovery turn', 15_000);
  assert.ok(t.turnInput(turns(t).at(-1)).includes(late.id), 'it arrives in a turn of its own');
  await t.close();
});

test('fifty unread nodes: directed trees come first and only two old parent excerpts survive', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topicId = t.topics.create({ title: 'bounded trees' }).id;
  // Messages cost what they say, anchors their preview: this leaves no room for the oldest background.
  t.config.set('settings','a2a.inputBudget',400);
  const note = (content: string, replyTo?: string) => t.messages.publish({ topicId, from: owner, content, replyTo });
  const head = note('OLD_ROOT_SECRET');
  const prior = note('OLD_GRAND', head.id);
  const parent = note('OLD_PARENT ' + 'x'.repeat(80) + 'UNCLIPPED', prior.id);
  const ask = (content: string, replyTo?: string) => t.a2a.send({ topicId, from: owner, targets: [ann.id], content, replyTo }).message;
  ask('start scan\n!say started');
  await waitIdle(t, topicId);
  t.a2a.hold(true);
  const a = ask('QUESTION_A\n!say answer A', parent.id);
  for (let i = 0; i < 15; i++) {
    const root = note('FLOOR_' + i);
    const child = note('NODE_' + i, root.id);
    note('DETAIL_' + i, child.id);
  }
  note('LATEST_A', head.id);
  const b = note('HEAD_B');
  note('LATEST_B', b.id);
  const other = ask('QUESTION_B\n!say answer B', b.id);
  assert.equal(other.seq! - a.seq! + 1, 50);
  t.a2a.hold(false);
  await waitIdle(t, topicId);
  const turns = t.a2a.turns(topicId).reverse().slice(1);
  const input = t.turnInput(turns[0]);
  assert.deepEqual(turns.map((turn) => turn.trace!.delivered), [[a.id, other.id], [other.id]]);
  assert.deepEqual(turns.map((turn) => turn.trace!.read), [[a.id], [other.id]]);
  for (const id of [a.id, other.id, b.id, parent.id, prior.id]) assert.ok(input.includes(id));
  assert.match(input, /HEAD_B[\s\S]*QUESTION_B[\s\S]*OLD_GRAND[\s\S]*OLD_PARENT[\s\S]*QUESTION_A[\s\S]*旁观背景[\s\S]*LATEST_B/);
  assert.match(input, /LATEST_A/);
  assert.doesNotMatch(input, /OLD_ROOT_SECRET|UNCLIPPED|DETAIL_0\b/);
  assert.match(input, /条未读没有展开/);
  assert.equal(input.split('OLD_PARENT').length, 2);
});

test('one hundred reply edges cost a fixed number of short anchors and any child opens the same floor', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topicId = t.topics.create({ title: 'deep links' }).id;
  const head = t.messages.publish({ topicId, from: owner, content: 'ROOT_NODE' });
  let last = head;
  for (let depth = 1; depth <= 100; depth++) {
    last = t.messages.publish({ topicId, from: owner, replyTo: last.id, content: 'DEPTH_' + depth + ' ' + 'y'.repeat(300) });
  }
  const ask = t.a2a.send({ topicId, from: owner, targets: [ann.id], replyTo: last.id, content: 'BOTTOM\n!say done' }).message;
  await waitIdle(t, topicId);
  const text = inputOf(t, topicId, ann.id);
  assert.match(text, /BOTTOM/);
  assert.ok(text.includes('topic_read(thread=' + ask.id + ')'));
  assert.match(text, /DEPTH_99/);
  assert.match(text, /DEPTH_100/);
  assert.doesNotMatch(text, /DEPTH_50|y{61}/);
  assert.ok((text.match(/DEPTH_/g) ?? []).length <= 5 + 3, 'five recent replies plus at most three earlier nodes');
  const reader = t.messages.forMember(ann.id);
  const page = reader.page(topicId, { thread: ask.id });
  assert.equal(page.length, 20);
  assert.equal(page.at(-1)!.id, ask.id);
  assert.equal(page[0]!.floorEarlier, 82);
  assert.deepEqual(reader.page(topicId, { thread: head.id, before: ask.seq! + 1 }), page);
  const tool = await mcp(t, topicId, ann.id);
  const found = await tool.tool('hostlet','topic_read',{ thread: ask.id });
  assert.ok(found.text.includes('更早还有 82 条，用 before=' + page[0]!.seq));
  assert.ok(found.text.includes('after=' + ask.seq));
  assert.doesNotMatch(found.text, /DEPTH_50|ROOT_NODE/);
  const plan = t.host.runtime.get('store').db.prepare('EXPLAIN QUERY PLAN SELECT id FROM messages WHERE topic_id = ? AND root = ? ORDER BY seq');
  assert.match(JSON.stringify(plan.all(topicId, head.id)), /messages_topic_root_seq/);
});
