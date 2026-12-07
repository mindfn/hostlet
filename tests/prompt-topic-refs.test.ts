import assert from 'node:assert/strict';
import { test } from 'node:test';
import { testHost } from './helpers.ts';

async function fixture(refSummaries: Record<string, string> = { Alpha: 'alpha summary' }) {
  const t = await testHost();
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const refs = Object.entries(refSummaries).map(([title, summary]) => t.topics.create({ title, summary }));
  const topic = t.topics.create({ title: 'work', refs: refs.map((ref) => ({ topicId: ref.id })) });
  const owner = { kind: 'member', id: 'owner' } as const;
  let n = 0;
  const compose = async ({ opening, append }: { opening?: boolean; append?: boolean } = {}) => {
    const message = t.messages.publish({ topicId: topic.id, from: owner, to: [ann.id], content: `please handle ${++n}` });
    return (await t.host.runtime.serial('turn.init', {
      topicId: topic.id, member: ann, trigger: message, messages: [message], addressed: [message.id],
      append: append ?? false, opening,
    })).join('\n\n');
  };
  const end = (status: 'completed' | 'failed' | 'canceled' = 'completed') => {
    const at = Date.now();
    t.host.runtime.emit('turn.ended', {
      turn: {
        id: `turn-${status}-${at}`, topicId: topic.id, memberId: ann.id, status, origin: 'host', replyId: 'msg_test',
        inputText: '', model: null, usage: null, error: null, depth: 0, startedAt: at, endedAt: at, dispatchedAt: at, sessionId: null,
      },
    });
  };
  const post = async (suffix: string, body: object) => {
    const response = await fetch(`${t.host.url}/api/topics/${topic.id}${suffix}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
  };
  return { t, ann, refs, topic, compose, end, post };
}

const count = (text: string, part: string) => text.split(part).length - 1;

test('opening turns carry referenced summaries only inside the topic scene', async () => {
  const { t, compose } = await fixture({ Alpha: 'alpha opening summary', Beta: 'beta opening summary' });
  const text = await compose({ opening: true });
  assert.ok(text.startsWith('[你所在的主题]'), text);
  assert.equal(count(text, '引用的主题：'), 1, text);
  assert.equal(count(text, 'alpha opening summary'), 1, text);
  assert.equal(count(text, 'beta opening summary'), 1, text);
  assert.doesNotMatch(text, /引用的主题有变化|Referenced topics changed/);
  await t.close();
});

test('a normal turn after a completed opening carries no unchanged referenced summaries', async () => {
  const { t, compose, end } = await fixture({ Alpha: 'alpha stable summary' });
  await compose({ opening: true });
  end();
  const text = await compose();
  assert.equal(count(text, '引用的主题'), 0, text);
  assert.equal(count(text, 'alpha stable summary'), 0, text);
  await t.close();
});

test('only the referenced topic whose summary changed is sent, then nothing after confirmation', async () => {
  const { t, refs, compose, end } = await fixture({ Alpha: 'alpha before', Beta: 'beta before' });
  await compose({ opening: true });
  end();
  t.topics.setSummary(refs[0]!.id, 'alpha after');
  const changed = await compose();
  assert.ok(changed.includes('引用的主题有变化（未列出的与之前相同）：'), changed);
  assert.ok(changed.includes('- 「Alpha」'), changed);
  assert.ok(changed.includes('alpha after'), changed);
  assert.ok(!changed.includes('- 「Beta」'), changed);
  assert.ok(!changed.includes('beta before'), changed);
  end();
  const next = await compose();
  assert.equal(count(next, '引用的主题'), 0, next);
  assert.equal(count(next, 'alpha after'), 0, next);
  await t.close();
});

test('added and removed references are sent as only their delta lines', async () => {
  const { t, compose, end, post } = await fixture({ Alpha: 'alpha stable summary' });
  await compose({ opening: true });
  end();
  const added = t.topics.create({ title: 'Added', summary: 'added summary' });
  await post('/refs', { topicId: added.id });
  const addition = await compose();
  assert.ok(addition.includes('引用的主题有变化（未列出的与之前相同）：'), addition);
  assert.ok(addition.includes(`- 「Added」（${added.id}）`), addition);
  assert.ok(addition.includes('added summary'), addition);
  assert.ok(!addition.includes('- 「Alpha」'), addition);
  end();

  await post('/refs/remove', { topicId: added.id });
  const removal = await compose();
  assert.ok(removal.includes('引用的主题有变化（未列出的与之前相同）：'), removal);
  assert.ok(removal.includes(`- 已不再引用：「Added」（${added.id}）`), removal);
  assert.ok(!removal.includes('- 「Alpha」'), removal);
  assert.equal(count(removal, 'added summary'), 0, removal);
  await t.close();
});

test('a failed turn does not confirm a reference change, so the next turn sends it again', async () => {
  const { t, refs, compose, end } = await fixture({ Alpha: 'alpha before failure' });
  await compose({ opening: true });
  end();
  t.topics.setSummary(refs[0]!.id, 'alpha after failure');
  const first = await compose();
  assert.ok(first.includes('引用的主题有变化（未列出的与之前相同）：'), first);
  assert.ok(first.includes('alpha after failure'), first);
  end('failed');
  const retry = await compose();
  assert.ok(retry.includes('引用的主题有变化（未列出的与之前相同）：'), retry);
  assert.ok(retry.includes('alpha after failure'), retry);
  await t.close();
});

test('a new session opening resets the baseline and the following normal turn is quiet', async () => {
  const { t, compose, end } = await fixture({ Alpha: 'alpha handoff summary' });
  await compose({ opening: true });
  end();
  const reopened = await compose({ opening: true });
  assert.equal(count(reopened, '引用的主题：'), 1, reopened);
  assert.equal(count(reopened, 'alpha handoff summary'), 1, reopened);
  end();
  const next = await compose();
  assert.equal(count(next, '引用的主题'), 0, next);
  assert.equal(count(next, 'alpha handoff summary'), 0, next);
  await t.close();
});

test('a normal turn before any opening carries the full referenced topic list', async () => {
  const { t, compose } = await fixture({ Alpha: 'alpha first normal', Beta: 'beta first normal' });
  const text = await compose();
  assert.ok(text.includes('引用的主题：\n- 「Alpha」'), text);
  assert.ok(text.includes('alpha first normal'), text);
  assert.ok(text.includes('beta first normal'), text);
  assert.doesNotMatch(text, /引用的主题有变化/);
  await t.close();
});

test('append turns never carry referenced topic summaries', async () => {
  const { t, refs, compose, end } = await fixture({ Alpha: 'alpha before append' });
  await compose({ opening: true });
  end();
  t.topics.setSummary(refs[0]!.id, 'alpha changed before append');
  const text = await compose({ append: true });
  assert.equal(count(text, '引用的主题'), 0, text);
  assert.equal(count(text, 'alpha changed before append'), 0, text);
  await t.close();
});
