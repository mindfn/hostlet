import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scopeTopic } from '../src/core/push.ts';
import { testHost } from './helpers.ts';

const owner = { kind: 'member', id: 'owner' } as const;

type Frame = { event: string; data: any };

/* One console connection: its id (push.connected), and the frames it has been sent. */
async function connect(url: string) {
  const controller = new AbortController();
  const response = await fetch(url + '/api/events', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) });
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
    const answer = await subscribe(t.host.url, { client: narrow.id, topics: [open.id], resources: [] });
    assert.deepEqual(await answer.json(), { subscribed: true });
    assert.equal((await subscribe(t.host.url, { client: 'sse_gone', topics: [], resources: [] }).then((r) => r.json())).subscribed, false);
    assert.equal((await subscribe(t.host.url, { client: narrow.id, topics: 'x', resources: [] })).status, 400);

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

test('a page-wide resource reaches only the connections that hold it, and a topic nobody looks at is not read again', async () => {
  const t = await testHost();
  const push = t.host.runtime.get('push');
  const shown = t.topics.create({ title: 'Shown' });
  const hidden = t.topics.create({ title: 'Hidden' });
  const status = push.collection('test.status', { list: () => [{ id: 'one', n: Date.now() }], key: (row) => row.id, resource: true });
  const reads: string[] = [];
  const perTopic = push.scoped('test.per_topic', { list: (scope) => { reads.push(scope); return [{ id: scope, at: reads.length }]; } });
  const a = await connect(t.host.url);
  const b = await connect(t.host.url);
  try {
    /* While one connection has not subscribed, every topic may be shown: it is read. */
    await subscribe(t.host.url, { client: a.id, topics: [shown.id], resources: ['test.status'] });
    await perTopic.replace(hidden.id);
    assert.deepEqual(reads, [hidden.id]);
    assert.equal(push.watched(hidden.id), true);

    await subscribe(t.host.url, { client: b.id, topics: [], resources: [] });
    assert.equal(push.watched(hidden.id), false);
    assert.equal(push.watched(shown.id), true);
    await perTopic.replace(hidden.id);
    await perTopic.replace(shown.id);
    await perTopic.replace('');   /* a scope with no topic is always read and sent */
    assert.deepEqual(reads, [hidden.id, shown.id, '']);

    status.sync();
    push.send('marker', {});
    await a.until(() => a.named('marker').length > 0);
    await b.until(() => b.named('marker').length > 0);
    assert.ok(a.named('test.status').length > 0);
    assert.equal(b.named('test.status').length, 0);
    assert.deepEqual(a.named('test.per_topic').map((d) => d.scope), [shown.id, '']);
    assert.deepEqual(b.named('test.per_topic').map((d) => d.scope), [hidden.id, '']);

    /* Opening it again: the topic's next read goes out, though the list did not change since the skipped one. */
    await subscribe(t.host.url, { client: b.id, topics: [hidden.id], resources: [] });
    await perTopic.replace(hidden.id);
    await b.until(() => b.named('test.per_topic').filter((d) => d.scope === hidden.id).length === 2);
  } finally {
    await a.close();
    await b.close();
    await t.close();
  }
});
