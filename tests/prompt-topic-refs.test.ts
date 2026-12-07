import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TurnRecord } from '../src/core/a2a.ts';
import { mention, testHost, until } from './helpers.ts';

async function fixture(refSummaries: Record<string, string> = { Alpha: 'alpha summary' }) {
  const t = await testHost();
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const refs = Object.entries(refSummaries).map(([title, summary]) => t.topics.create({ title, summary }));
  const topic = t.topics.create({ title: 'work', refs: refs.map((ref) => ({ topicId: ref.id })) });
  const owner = { kind: 'member', id: 'owner' } as const;
  let n = 0;
  let lastTurnId = '';
  const composeTurn = async ({ opening, append }: { opening?: boolean; append?: boolean } = {}) => {
    const message = t.messages.publish({ topicId: topic.id, from: owner, to: [ann.id], content: `please handle ${++n}` });
    const turnId = `turn-ref-${n}`;
    lastTurnId = turnId;
    const text = (await t.host.runtime.serial('turn.init', {
      topicId: topic.id, turnId, member: ann, trigger: message, messages: [message], addressed: [message.id],
      append: append ?? false, opening,
    })).join('\n\n');
    return { text, turnId, message };
  };
  const compose = async (opts: { opening?: boolean; append?: boolean } = {}) => (await composeTurn(opts)).text;
  const end = (status: 'completed' | 'failed' | 'canceled' = 'completed', turnId = lastTurnId) => {
    const at = Date.now();
    t.host.runtime.emit('turn.ended', {
      turn: {
        id: turnId, topicId: topic.id, memberId: ann.id, status, origin: 'host', replyId: 'msg_test',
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
  return { t, ann, refs, topic, compose, composeTurn, end, post };
}

const count = (text: string, part: string) => text.split(part).length - 1;

async function referenceDeliveryFixture() {
  const t = await testHost();
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const stable = t.topics.create({ title: 'Stable', summary: 'CHECK_STABLE' });
  const linked = t.topics.create({ title: 'Linked', summary: 'CHECK_LINKED' });
  const topic = t.topics.create({ title: 'Review', refs: [{ topicId: stable.id }] });
  const send = (label: string) => t.say(topic.id, `${mention('ann')} ${label}\n!say ok\n!slow 1`).message.id;
  const wait = async (messageId: string, label: string) => {
    let row: TurnRecord | undefined;
    await until(() => {
      row = t.a2a.turns(topic.id).find((turn) => t.messages.stored(turn.replyId, { includeDeleted: true })?.replyTo === messageId);
      return row?.status === 'completed';
    }, `completion ${label}`);
    const done = row!;
    const mark = done.inputText.indexOf(`@ann ${label}\n`);
    assert.ok(mark >= 0 && done.dispatchedAt !== null);
    const prefix = done.inputText.slice(0, mark);
    return {
      turn: done.id,
      session: done.sessionId,
      refs: prefix.split('\n').filter((line) => line.includes('引用的主题') || line.includes('已不再引用') || line.includes('CHECK_')),
    };
  };
  const deliver = (label: string) => wait(send(label), label);
  const http = async (path: string, method: string, body?: object) => {
    const response = await fetch(t.host.url + path, {
      method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert.equal(response.status, 200, await response.text());
  };
  const cancel = async (messageId: string) => {
    const live = t.a2a.live(topic.id).find((turn) => turn.memberId === member.id && turn.read.includes(messageId));
    assert.ok(live);
    const id = live.turnId;
    await http(`/api/messages/${messageId}`, 'DELETE');
    let old: TurnRecord | undefined;
    await until(() => {
      old = t.a2a.turns(topic.id).find((turn) => turn.id === id);
      return old?.status === 'canceled';
    }, 'canceled before dispatch');
    assert.equal(old!.dispatchedAt, null);
    return { turn: id, dispatchedAt: old!.dispatchedAt };
  };
  return { t, topic, linked, send, deliver, http, cancel };
}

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

test('an opening confirms the snapshot shown in the scene, not an edit during context composition', async () => {
  const { t, refs, topic, compose, end } = await fixture({ Alpha: 'alpha opening race before' });
  let edited = false;
  const off = t.host.runtime._listen('hook:topic.context', (payload) => {
    const { topicId } = payload as { topicId: string };
    if (topicId !== topic.id || edited) return;
    edited = true;
    t.topics.setSummary(refs[0]!.id, 'alpha opening race after');
  });
  const opening = await compose({ opening: true });
  off();
  assert.ok(edited, 'the edit happened while topic.context was being composed');
  assert.ok(opening.includes('alpha opening race before'), opening);
  assert.ok(!opening.includes('alpha opening race after'), opening);
  end();
  const next = await compose();
  assert.ok(next.includes('引用的主题有变化（未列出的与之前相同）：'), next);
  assert.ok(next.includes('alpha opening race after'), next);
  await t.close();
});

test('a stale composition of a canceled turn cannot confirm the snapshot of its replacement', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const ref = t.topics.create({ title: 'Source', summary: 'REF_CANCEL_A' });
  const topic = t.topics.create({ title: 'Target', refs: [{ topicId: ref.id }] });
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let first = true;
  const off = t.host.runtime._listen('hook:topic.context', async (payload) => {
    const { topicId } = payload as { topicId: string };
    if (topicId !== topic.id || !first) return;
    first = false;
    entered.resolve();
    await gate.promise;
  });
  const turns = () => t.a2a.turns(topic.id);
  const record = (messageId: string) => turns().find((turn) => t.messages.stored(turn.replyId, { includeDeleted: true })?.replyTo === messageId);
  const say = (label: string, slow = false) => t.say(topic.id, `${mention('ann')} ${label}\n!say ok\n!slow ${slow ? '600' : '1'}`).message.id;
  try {
    const original = say('original');
    await entered.promise;
    const oldId = t.a2a.live(topic.id)[0]!.turnId;
    const deletion = await fetch(`${t.host.url}/api/messages/${original}`, { method: 'DELETE' });
    assert.equal(deletion.status, 200);
    await until(() => turns().find((turn) => turn.id === oldId)?.status === 'canceled', 'first canceled before sending');
    assert.equal(turns().find((turn) => turn.id === oldId)!.dispatchedAt, null);

    t.topics.setSummary(ref.id, 'REF_CANCEL_B');
    const replacement = say('replacement', true);
    await until(() => t.a2a.live(topic.id).some((turn) => turn.read.includes(replacement) && turn.dispatchedAt !== undefined), 'replacement delivered before it finishes');
    t.topics.setSummary(ref.id, 'REF_CANCEL_C');
    gate.resolve();
    await until(() => record(replacement)?.status === 'completed', 'replacement complete');
    const follow = say('follow up');
    await until(() => record(follow)?.status === 'completed', 'follow up complete');
    const last = say('one more');
    await until(() => record(last)?.status === 'completed', 'second follow up complete');
    const markers = [replacement, follow, last].map((id) => record(id)!.inputText.match(/REF_CANCEL_[ABC]/g) ?? []);
    assert.deepEqual(markers, [['REF_CANCEL_B'], ['REF_CANCEL_C'], []], JSON.stringify(markers));
  } finally {
    gate.resolve();
    off();
    await t.close();
  }
});

test('a failed change makes the baseline uncertain, so a reverted confirmed summary is sent again', async () => {
  const { t, refs, compose, end } = await fixture({ Alpha: 'alpha confirmed before failure' });
  await compose({ opening: true });
  end();
  t.topics.setSummary(refs[0]!.id, 'alpha transient after failure');
  const failed = await compose();
  assert.ok(failed.includes('alpha transient after failure'), failed);
  end('failed');
  t.topics.setSummary(refs[0]!.id, 'alpha confirmed before failure');
  const correction = await compose();
  assert.ok(correction.includes('引用的主题有变化（未列出的与之前相同）：'), correction);
  assert.ok(correction.includes('alpha confirmed before failure'), correction);
  assert.ok(!correction.includes('alpha transient after failure'), correction);
  end();
  const quiet = await compose();
  assert.equal(count(quiet, '引用的主题'), 0, quiet);
  await t.close();
});

test('a baseline-less normal turn with no references explicitly says there are none', async () => {
  const { t, compose, end } = await fixture({});
  const text = await compose();
  assert.ok(text.includes('引用的主题：没有'), text);
  end();
  const next = await compose();
  assert.equal(count(next, '引用的主题'), 0, next);
  await t.close();
});

test('a canceled opening finishing after its replacement cannot erase the confirmed list', async () => {
  const { t, topic, linked, http, deliver, send, cancel } = await referenceDeliveryFixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const drained = Promise.withResolvers<void>();
  let first = true;
  let canceledId = '';
  const offContext = t.host.runtime._listen('hook:topic.context', async (payload) => {
    const { topicId } = payload as { topicId: string };
    if (topicId !== topic.id || !first) return;
    first = false;
    entered.resolve();
    await release.promise;
  });
  const offTurn = t.host.runtime._listen('hook:turn.init', (payload) => {
    const { turnId } = payload as { turnId: string };
    if (turnId === canceledId) drained.resolve();
  });
  try {
    await http(`/api/topics/${topic.id}/refs`, 'POST', { topicId: linked.id });
    const old = send('old');
    await entered.promise;
    const canceled = await cancel(old);
    canceledId = canceled.turn;
    const replacement = await deliver('replacement');
    release.resolve();
    await drained.promise;
    const next = await deliver('ordinary');
    const later = await deliver('ordinary again');
    assert.equal(replacement.session, next.session);
    assert.deepEqual(replacement.refs.filter((line) => line.includes('CHECK_')), ['  CHECK_STABLE', '  CHECK_LINKED']);
    assert.deepEqual(next.refs, []);
    assert.deepEqual(later.refs, []);
  } finally {
    release.resolve();
    offContext();
    offTurn();
    await t.close();
  }
});

test('a reference whose turn never dispatched leaves no removal notice when withdrawn', async () => {
  const { t, topic, linked, http, deliver, send, cancel } = await referenceDeliveryFixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let off: (() => void) | undefined;
  try {
    const opening = await deliver('baseline');
    const quiet = await deliver('quiet');
    await http(`/api/topics/${topic.id}/refs`, 'POST', { topicId: linked.id });
    let first = true;
    off = t.host.runtime._listen('hook:turn.init', async (payload) => {
      const { topicId } = payload as { topicId: string };
      if (topicId !== topic.id || !first) return;
      first = false;
      entered.resolve();
      await release.promise;
    });
    const old = send('delta prepared but canceled');
    await entered.promise;
    const canceled = await cancel(old);
    await http(`/api/topics/${topic.id}/refs/remove`, 'POST', { topicId: linked.id });
    release.resolve();
    off();
    off = undefined;
    const next = await deliver('ordinary');
    const later = await deliver('ordinary again');
    assert.equal(opening.session, next.session);
    assert.equal(canceled.dispatchedAt, null);
    assert.deepEqual(quiet.refs, []);
    assert.deepEqual(next.refs, []);
    assert.deepEqual(later.refs, []);
  } finally {
    release.resolve();
    off?.();
    await t.close();
  }
});
