import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scopeTopic } from '../src/core/push.ts';
import { testHost } from './helpers.ts';

const owner = { kind: 'member', id: 'owner' } as const;

type Frame = { event: string; data: any };

/* One console connection: its id (push.connected), and the frames it has been sent. */
async function connect(url: string, query = '') {
  const controller = new AbortController();
  const response = await fetch(url + '/api/events' + query, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  const frames: Frame[] = [];
  let buffer = '';
  const pump = (async () => {
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) return;
        buffer += next.value;
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (event) frames.push({ event, data: data === undefined ? undefined : JSON.parse(data) });
        }
      }
    } catch { /* closed */ }
  })();
  const until = async (found: () => boolean) => {
    for (let i = 0; i < 400 && !found(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(found(), 'expected frame did not arrive');
  };
  await until(() => frames.some((f) => f.event === 'push.connected'));
  const id = frames.find((f) => f.event === 'push.connected')!.data.id as string;
  return {
    id, frames, until,
    named: (event: string) => frames.filter((f) => f.event === event).map((f) => f.data),
    close: async () => { controller.abort(); await pump; },
  };
}

const subscribe = (url: string, body: unknown) => fetch(url + '/api/events/subscription', {
  method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

test('a scope belongs to the topic it names, or to none', () => {
  assert.equal(scopeTopic('top_a'), 'top_a');
  assert.equal(scopeTopic('id=top_a&view=x'), 'top_a');
  assert.equal(scopeTopic('topicId=top_b'), 'top_b');
  assert.equal(scopeTopic(''), undefined);
  assert.equal(scopeTopic('skills'), undefined);
  assert.equal(scopeTopic('status=open'), undefined);
  assert.equal(scopeTopic('topicId=elsewhere'), undefined);
});

test('a subscribed connection gets the whole push only for its topics, the light form or nothing for others; one that never subscribed gets all', async () => {
  const t = await testHost();
  const open = t.topics.create({ title: 'Open' });
  const other = t.topics.create({ title: 'Other' });
  const narrow = await connect(t.host.url);
  const wide = await connect(t.host.url);
  try {
    const events = ['message.appended', 'message.changed', 'turn.started', 'turn.stream', 'turn.ended', 'marker'];
    const answer = await subscribe(t.host.url, { client: narrow.id, topics: [open.id], events });
    assert.deepEqual(await answer.json(), { subscribed: true });
    assert.equal((await subscribe(t.host.url, { client: 'sse_gone', topics: [], events: [] }).then((r) => r.json())).subscribed, false);
    assert.equal((await subscribe(t.host.url, { client: narrow.id, topics: 'x', events: [] })).status, 400);
    assert.equal((await subscribe(t.host.url, { client: narrow.id, topics: [] })).status, 400);

    const there = t.messages.publish({ topicId: other.id, from: owner, content: 'elsewhere' });
    t.messages.revise(there.id, { content: 'elsewhere, revised', parts: [] });
    const here = t.messages.publish({ topicId: open.id, from: owner, content: 'here' });
    await narrow.until(() => narrow.named('message.appended').some((d) => d.message.id === here.id));
    await wide.until(() => wide.named('message.appended').some((d) => d.message.id === here.id));

    const appended = narrow.named('message.appended');
    assert.deepEqual(appended.find((d) => d.message.id === there.id), { message: { id: there.id, topicId: other.id, createdAt: there.createdAt } });
    assert.equal(appended.find((d) => d.message.id === here.id).message.content, 'here');
    assert.equal(narrow.named('message.changed').some((d) => d.message.id === there.id), false);
    assert.equal(wide.named('message.appended').find((d) => d.message.id === there.id).message.content, 'elsewhere');
    assert.equal(wide.named('message.changed').some((d) => d.message.id === there.id), true);

    /* Turn pushes: started for everyone, stream only for the topic, ended light elsewhere. */
    const push = t.host.runtime.get('push');
    const turn = { topicId: other.id, memberId: 'ann', turnId: 'turn_x', replyId: 'msg_r' };
    push.send('turn.started', { turn });
    push.send('turn.stream', { topicId: other.id, turnId: 'turn_x', index: 0, part: { type: 'text', text: 'x' } }, undefined, { topic: other.id });
    push.send('turn.ended', { turn: { ...turn, parts: [{ type: 'text', text: 'long' }] }, message: { id: 'msg_r' } }, undefined, { topic: other.id, light: { turn } });
    push.send('marker', {});
    await narrow.until(() => narrow.named('marker').length > 0);
    await wide.until(() => wide.named('marker').length > 0);
    assert.equal(narrow.named('turn.started').length, 1);
    assert.equal(narrow.named('turn.stream').length, 0);
    assert.deepEqual(narrow.named('turn.ended'), [{ turn }]);
    assert.equal(wide.named('turn.stream').length, 1);
    assert.equal(wide.named('turn.ended')[0].message.id, 'msg_r');
  } finally {
    await narrow.close();
    await wide.close();
    await t.close();
  }
});

test('a subscribed connection gets only the events it lists, sent to all or to it alone; push.connected always arrives', async () => {
  const t = await testHost();
  const push = t.host.runtime.get('push');
  const listed = await connect(t.host.url);
  const fromUrl = await connect(t.host.url, '?events=marker,test.wanted');
  const none = await connect(t.host.url, '?events=');
  const all = await connect(t.host.url);
  try {
    /* Connected with an empty list: push.connected still told it its id. */
    assert.match(none.id, /^sse_/);
    await subscribe(t.host.url, { client: listed.id, topics: [], events: ['marker', 'test.wanted'] });
    push.send('test.other', { n: 1 });
    push.send('test.other', { n: 2 }, listed.id);
    push.send('test.other', { n: 3 }, fromUrl.id);
    push.send('test.wanted', { n: 4 }, listed.id);
    push.send('test.wanted', { n: 5 });
    push.send('marker', {});
    push.send('marker', {}, none.id);
    await listed.until(() => listed.named('marker').length > 0);
    await fromUrl.until(() => fromUrl.named('marker').length > 0);
    await all.until(() => all.named('marker').length > 0);
    assert.deepEqual(listed.named('test.other'), []);
    assert.deepEqual(listed.named('test.wanted'), [{ n: 4 }, { n: 5 }]);
    assert.deepEqual(fromUrl.named('test.other'), []);
    assert.deepEqual(fromUrl.named('test.wanted'), [{ n: 5 }]);
    assert.deepEqual(all.named('test.other'), [{ n: 1 }]);
    assert.deepEqual(all.named('test.wanted'), [{ n: 5 }]);
    /* The marker sent to `none` alone came after everything above: it got nothing of it. */
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(none.frames.map((f) => f.event), ['push.connected']);

    /* Subscribing replaces what the address said. */
    await subscribe(t.host.url, { client: none.id, topics: [], events: ['test.other'] });
    push.send('test.other', { n: 6 });
    await none.until(() => none.named('test.other').length > 0);
    assert.deepEqual(none.named('test.other'), [{ n: 6 }]);
  } finally {
    await listed.close();
    await fromUrl.close();
    await none.close();
    await all.close();
    await t.close();
  }
});

test('what can be done on a topic is told to a page that does not look at it, and nothing else of the topic is', async () => {
  const t = await testHost();
  const push = t.host.runtime.get('push'), topic = t.topics.create({ title: 'Not open' });
  const page = await connect(t.host.url);
  try {
    await subscribe(t.host.url, { client: page.id, topics: [], events: ['topic.ops', 'message.appended', 'turn.stream', 'marker'] });
    await (await fetch(`${t.host.url}/api/topics/${topic.id}/ops`)).json();
    t.topics.archive(topic.id);
    push.send('message.appended', { message: { id: 'msg_a', content: 'all of it' } }, undefined, { topic: topic.id, light: { message: { id: 'msg_a' } } });
    push.send('turn.stream', { text: 'word' }, undefined, { topic: topic.id });
    await page.until(() => page.named('topic.ops').length === 1);
    push.send('marker', {});
    await page.until(() => page.named('marker').length === 1);
    const [{ scope, items: [now] }] = page.named('topic.ops');
    assert.deepEqual([scope, now.ops.includes('channel.messages'), now.ops.includes('channel.send')], [topic.id, true, false]);
    assert.deepEqual([page.named('message.appended'), page.named('turn.stream')], [[{ message: { id: 'msg_a' } }], []]);
  } finally {
    await page.close();
    await t.close();
  }
});

test('what nobody takes is not read: a collection, a scope, and what a read would remember', async () => {
  const t = await testHost();
  const push = t.host.runtime.get('push');
  const shown = t.topics.create({ title: 'Shown' });
  const hidden = t.topics.create({ title: 'Hidden' });
  let statusReads = 0, syncedReads = 0;
  const status = push.collection('test.status', { list: () => [{ id: 'one', n: ++statusReads }], key: (row) => row.id });
  const counted: unknown[] = [];
  const followed = push.collection('test.followed', {
    list: () => [{ id: 'one', n: ++syncedReads }], key: (row) => row.id, synced: (diff) => counted.push(diff),
  });
  const reads: string[] = [];
  const perTopic = push.scoped('test.per_topic', { list: (scope) => { reads.push(scope); return [{ id: scope }]; } });
  const a = await connect(t.host.url);
  const b = await connect(t.host.url);
  try {
    /* With no subscriptions at all, everything may be taken. */
    assert.equal(push.wants('test.anything', hidden.id), true);
    await subscribe(t.host.url, { client: a.id, topics: [shown.id], events: ['test.status', 'test.per_topic', 'marker'] });
    /* `b` has not subscribed yet: it may take anything. */
    assert.equal(push.wants('test.anything', hidden.id), true);
    await perTopic.replace(hidden.id);
    assert.deepEqual(reads, [hidden.id]);

    await subscribe(t.host.url, { client: b.id, topics: [hidden.id], events: ['marker'] });
    assert.equal(push.wants('test.per_topic', hidden.id), false);
    assert.equal(push.wants('test.per_topic', shown.id), true);
    assert.equal(push.wants('test.per_topic'), true);
    assert.equal(push.wants('marker', hidden.id), true);
    assert.equal(push.wants('test.anything'), false);
    await perTopic.replace(hidden.id);
    await perTopic.replace(shown.id);
    await perTopic.replace('');   /* a scope with no topic is read while someone takes the event */
    assert.deepEqual(reads, [hidden.id, shown.id, '']);

    status.sync();
    followed.sync();
    push.send('marker', {});
    await a.until(() => a.named('marker').length > 0);
    await b.until(() => b.named('marker').length > 0);
    assert.equal(statusReads, 1);
    assert.deepEqual(a.named('test.status'), [{ op: 'replace', items: [{ id: 'one', n: 1 }] }]);
    assert.equal(b.named('test.status').length, 0);
    assert.deepEqual(a.named('test.per_topic').map((d) => d.scope), [shown.id, '']);
    /* What `b` got of it came while it had not subscribed. */
    assert.deepEqual(b.named('test.per_topic').map((d) => d.scope), [hidden.id]);

    /* Nobody takes test.status now: syncing it does not read it. A collection with `synced` is read all the same,
       though no connection takes what it sends. */
    await subscribe(t.host.url, { client: a.id, topics: [shown.id], events: ['test.per_topic', 'marker'] });
    status.sync();
    status.replace();
    followed.sync();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(statusReads, 1);
    assert.equal(syncedReads, 2);
    assert.equal(counted.length, 2);
    assert.equal(a.named('test.followed').length + b.named('test.followed').length, 0);

    /* Taken again: the next sync sends the whole list, not a difference against what was sent before. */
    await subscribe(t.host.url, { client: a.id, topics: [shown.id], events: ['test.status', 'test.per_topic', 'marker'] });
    status.sync();
    push.send('marker', {});
    await a.until(() => a.named('marker').length > 1);
    assert.deepEqual(a.named('test.status').at(-1), { op: 'replace', items: [{ id: 'one', n: 2 }] });

    /* A read for a scope nobody takes is not remembered: once someone takes it, the next read goes out though the list
       is the same. */
    await perTopic.read(hidden.id);
    await subscribe(t.host.url, { client: b.id, topics: [hidden.id], events: ['test.per_topic', 'marker'] });
    await perTopic.replace(hidden.id);
    await b.until(() => b.named('test.per_topic').length === 2);
    /* While taken, a read is remembered: the same list is not sent again. */
    await perTopic.read(hidden.id);
    await perTopic.replace(hidden.id);
    push.send('marker', {});
    await b.until(() => b.named('marker').length > 1);
    assert.equal(b.named('test.per_topic').length, 2);
  } finally {
    await a.close();
    await b.close();
    await t.close();
  }
});

test('a deletion reaches a page wherever it is looking', async () => {
  const t = await testHost();
  try {
    const open = t.topics.create({ title: 'Open' });
    const other = t.topics.create({ title: 'Other' });
    const page = await connect(t.host.url);
    await subscribe(t.host.url, { client: page.id, topics: [open.id], events: ['message.deleted'] });
    const there = t.messages.publish({ topicId: other.id, from: owner, content: 'elsewhere' });
    t.messages.remove(there.id, 'owner');
    await page.until(() => page.named('message.deleted').some((d) => d.id === there.id && d.topicId === other.id));
    await page.close();
  } finally { await t.close(); }
});
