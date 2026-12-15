import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { a2aPlugin } from '../src/core/a2a.ts';
import { configPlugin } from '../src/core/config.ts';
import { entryPlugin } from '../src/core/entry.ts';
import { openHome } from '../src/core/home.ts';
import { instancesPlugin } from '../src/core/instances.ts';
import { membersPlugin } from '../src/core/members.ts';
import { messagesPlugin } from '../src/core/messages.ts';
import { noticesPlugin } from '../src/core/notices.ts';
import { pushPlugin } from '../src/core/push.ts';
import { storePlugin } from '../src/core/store.ts';
import { topicsPlugin } from '../src/core/topics.ts';
import { echoAdapter, echoAdapterPlugin } from './fixtures/echo-adapter.ts';
import { Runtime } from '../src/runtime/runtime.ts';
import { mention, until } from './helpers.ts';

async function setup(t: TestContext) {
  const home = openHome(['--home', mkdtempSync(join(tmpdir(), 'hostlet-remove-test-'))]);
  const runtime = new Runtime();
  const config = configPlugin(home);
  t.after(async () => {
    await runtime.shutdown(true);
    rmSync(home.root, { recursive: true, force: true });
  });
  for (const plugin of [
    storePlugin(home), pushPlugin, entryPlugin(home), config, noticesPlugin(home), membersPlugin(home), topicsPlugin(home), messagesPlugin,
    instancesPlugin(home), a2aPlugin, echoAdapterPlugin,
  ]) await runtime.load(plugin);
  // The test changes settings only through the service. It needs no file watcher.
  await config.stop?.({ force: true });
  const a2a = runtime.get('a2a');
  return {
    runtime, a2a, topics: runtime.get('topics'), members: runtime.get('members'),
    messages: runtime.get('messages'), instances: runtime.get('instances'),
    say: (topicId: string, content: string) => a2a.send({ topicId, content, from: { kind: 'member', id: 'owner' } }).message,
  };
}

test('deleting a topic stops its subtree and undo lets the next message continue the same session', async (test) => {
  const t = await setup(test);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const parent = t.topics.create({ title: 'parent' });
  const child = t.topics.create({ title: 'child', parentId: parent.id });
  const other = t.topics.create({ title: 'other' });
  for (const topic of [parent, other]) t.say(topic.id, `${mention('ann')}\n!say ready`);
  await until(() => [parent, other].every((topic) => t.a2a.turns(topic.id)[0]?.status === 'completed'), 'the two idle instances');

  const output = '0123456789'.repeat(12);
  t.say(child.id, `${mention('ann')}\n!slow 200\n!say ${output}`);
  await until(() => !!t.a2a.live(child.id)[0]?.parts.length, 'partial echo output');
  const replyId = t.a2a.live(child.id)[0]!.messageId;
  const session = t.instances.session(child.id, ann.id);
  assert.ok(session);
  t.a2a.hold(true);
  const waiting = t.say(child.id, `${mention('ann')} later`);

  t.topics.remove(parent.id);
  t.a2a.hold(false);
  const removal = t.topics.log(1)[0]!;
  assert.deepEqual(t.topics.list().map((topic) => topic.id), [other.id]);
  assert.deepEqual(t.instances.list().map((instance) => instance.topicId), [other.id]);
  assert.equal(t.a2a.live(child.id).length, 0);
  assert.equal(t.a2a.turns(child.id)[0]?.status, 'canceled');
  const reply = t.messages.get(replyId)!;
  assert.equal(reply.status, 'canceled');
  assert.deepEqual(reply.terminal, { status: 'canceled', reason: '主题已删除' });
  assert.ok(reply.content.length > 0 && reply.content.length < output.length);
  assert.ok(output.startsWith(reply.content));
  assert.deepEqual(t.a2a.unread(child.id), [{ memberId: ann.id, messageId: waiting.id, from: waiting.from }]);

  t.topics.undo(removal.id);
  assert.equal(t.topics.get(child.id)?.deletedAt, null);
  assert.equal(t.a2a.live(child.id).length, 0);
  const fresh = t.say(child.id, `${mention('ann')}\n!say resumed`);
  await until(() => t.messages.page(child.id).some((message) => message.read.includes(fresh.id) && message.status === 'completed'), 'the resumed reply');
  assert.equal(t.instances.session(child.id, ann.id), session);
  const resumed = t.messages.page(child.id).at(-1)!;
  assert.deepEqual([resumed.content, resumed.replyTo, resumed.thread, resumed.read], ['resumed', waiting.id, waiting.id, [waiting.id, fresh.id]]);
  assert.equal(t.a2a.turns(child.id).length, 2);
});

test('deleting during adapter startup cancels that turn and closes the instance that was starting', async (test) => {
  const starting = Promise.withResolvers<void>();
  const finishStart = Promise.withResolvers<void>();
  test.after(() => finishStart.resolve());
  const t = await setup(test);
  let first = true;
  let oldAlive = false;
  let oldSends = 0;
  await t.runtime.load({
    name: 'adapter-slow-echo',
    needs: ['instances'],
    start(pctx) {
      pctx.implement('adapter', { name: 'slow-echo', adapter: {
        ...echoAdapter,
        open(ctx) {
          const instance = echoAdapter.open(ctx);
          if (!first) return instance;
          first = false;
          return {
            ...instance,
            async start(input) {
              starting.resolve();
              await finishStart.promise;
              oldAlive = true;
              return instance.start(input);
            },
            send(input) {
              oldSends++;
              instance.send(input);
            },
            async stop(options) {
              oldAlive = false;
              await instance.stop(options);
            },
          };
        },
      } });
    },
  });
  t.members.save({ name: 'Ann', handle: 'ann', adapter: 'slow-echo' });
  const topic = t.topics.create({ title: 'topic' });
  t.say(topic.id, `${mention('ann')} first`);
  await starting.promise;

  t.topics.remove(topic.id);
  assert.equal(t.a2a.turns(topic.id)[0]?.status, 'canceled');
  assert.equal(t.instances.list().length, 0);
  t.topics.undo(t.topics.log(1)[0]!.id);
  const message = t.say(topic.id, `${mention('ann')}\n!say second`);
  finishStart.resolve();
  await until(() => t.messages.page(topic.id).some((reply) => reply.replyTo === message.id && reply.status === 'completed'), 'the new reply');
  assert.equal(oldAlive, false);
  assert.equal(oldSends, 0);
});
