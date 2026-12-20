import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Notice } from '../src/core/notices.ts';
import type { Member, Message, Topic } from '../src/core/types.ts';
import { pauseTurnInput, registerTestNotifier, testHost, until } from './helpers.ts';
import { acpHooksAdapterPlugin } from './fixtures/acp-hooks-adapter.ts';

const client = fileURLToPath(new URL('./fixtures/member-health-client.mjs', import.meta.url));
const modelClient = fileURLToPath(new URL('./fake-turn-model.ts', import.meta.url));
const command = (protocol: string, scenario: string) => '"' + process.execPath + '" "' + client + '" ' + protocol + ' ' + scenario;
const owner = { kind: 'member', id: 'owner' } as const;
type Host = Awaited<ReturnType<typeof testHost>>;
type Plan = { id: string; assignee: string; activity?: { kind: string; detail?: string } };
const cards = (host: Host) => host.host.runtime.get('notices').list();
const healthCards = (host: Host, user: Member) => cards(host).filter((card) => card.group === 'member-health:' + user.id);
const healthCard = (host: Host, user: Member, replyId?: string) =>
  replyId ? cards(host).find((card) => card.key === 'member-health:' + replyId) : healthCards(host, user)[0];
const workPath = (user: Member) => '/api/member-health/' + user.id;
const actionBody = (notice: Notice, i: number) => notice.actions![i]!.body!;

async function api<T = any>(t: Host, method: string, path: string, body?: object, expected = 200): Promise<T> {
  const response = await fetch(t.host.url + path, {
    method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  assert.equal(response.status, expected, text);
  return JSON.parse(text) as T;
}
const save = (t: Host, name: string, protocol: string, kind: string, adapter = protocol) =>
  t.members.save({ name, adapter, options: { command: command(protocol, kind) } });
const failure = async (t: Host, topic: Topic, user: Member, status = 'failed') => {
  const find = () => t.a2a.turns(topic.id, { memberId: user.id })[0];
  await until(() => find()?.status === status, status + ' from ' + user.name);
  return find()!;
};
const say = (t: Host, topic: Topic, user: Member, input: { visibility?: Message['visibility']; threadable?: boolean } = {}) =>
  t.a2a.send({ topicId: topic.id, from: owner, content: 'Original task in ' + topic.title, targets: [user.id], ...input }).message;
const noProbes = (t: Host) => api(t, 'PUT', '/api/config', { scope: 'plugin:recovery', updates: { endpoints: '[]' } });

test('a managed account whose adapter was unloaded reports the account remedy on the member health card', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const entry = t.host.runtime.get('entry');
  const echo = t.instances.adapters().find((adapter) => adapter.name === 'echo')!.adapter;
  const account = {
    env: (dir: string) => ({ PROFILE: dir }),
    methods: [{
      id: 'token', name: 'Token',
      token: { label: 'Token', env: (dir: string, token: string) => ({ PROFILE: dir, TOKEN: token }) },
    }],
  };
  const unloadMissing = t.registerAdapter('missing-credential-client', { ...echo, title: 'Missing credential client', account });
  t.registerAdapter('healthy-credential-client', { ...echo, title: 'Healthy credential client', account });
  const missingAccount = await entry.invoke('keys.account_add', { adapter: 'missing-credential-client', name: 'Missing account', method: 'token', token: 'secret' }) as { id: string };
  const healthyAccount = await entry.invoke('keys.account_add', { adapter: 'healthy-credential-client', name: 'Healthy account', method: 'token', token: 'secret' }) as { id: string };
  const missing = t.members.save({ name: 'Missing', adapter: 'missing-credential-client', key: missingAccount.id });
  const healthy = t.members.save({ name: 'Healthy', adapter: 'healthy-credential-client', key: healthyAccount.id });
  const topic = t.topics.create({ title: 'Credential health' });
  unloadMissing();

  say(t, topic, missing);
  const failedTurn = await failure(t, topic, missing);
  assert.equal(failedTurn.failure, undefined);
  assert.match(failedTurn.error || '', /Missing account/);
  assert.match(failedTurn.error || '', /启用适配器|换用账号/);
  const card = healthCard(t, missing);
  assert.ok(card, 'the credential failure creates a member health card');
  assert.match(card!.text, /Missing account/);
  assert.match(card!.text, /启用适配器|换用账号/);

  say(t, topic, healthy);
  const healthyTurn = await failure(t, topic, healthy, 'completed');
  assert.equal(healthyTurn.failure, undefined);
  assert.equal(healthCard(t, healthy), undefined, 'an unrelated healthy account is unaffected');
});

test('deleting a credential still referenced by a member reports an account failure on the member health card', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  const entry = t.host.runtime.get('entry');
  const echo = t.instances.adapters().find((adapter) => adapter.name === 'echo')!.adapter;
  const account = {
    env: (dir: string) => ({ PROFILE: dir }),
    methods: [{
      id: 'token', name: 'Token',
      token: { label: 'Token', env: (dir: string, token: string) => ({ PROFILE: dir, TOKEN: token }) },
    }],
  };
  t.registerAdapter('removed-credential-client', { ...echo, title: 'Removed credential client', account });
  const created = await entry.invoke('keys.account_add', {
    adapter: 'removed-credential-client', name: 'Ephemeral account', method: 'token', token: 'secret',
  }) as { id: string };
  const user = t.members.save({ name: 'Dangling', adapter: 'removed-credential-client', key: created.id });
  const topic = t.topics.create({ title: 'Removed credential health' });

  await entry.invoke('keys.remove', { id: created.id });
  assert.equal(t.members.get(user.id)?.key, created.id, 'deleting the credential leaves the member config intact');

  say(t, topic, user);
  const failedTurn = await failure(t, topic, user);
  assert.equal(failedTurn.failure, undefined);
  assert.match(failedTurn.error || '', /所选密钥或账号不在了/);
  const card = healthCard(t, user);
  assert.ok(card, 'the dangling credential failure creates a member health card');
  assert.match(card!.text, /所选密钥或账号不在了/);
});

// Whatever the client says about its failure, the host records only that the attempt failed and its wording.
const pipeCases: ['codex' | 'claude' | 'acp', string, string][] = [
  ['codex', 'codex', 'network'], ['codex', 'codex', 'account'], ['codex', 'codex', 'provider'], ['codex', 'codex', 'startup-auth'],
  ['codex', 'codex', 'unknown'], ['codex', 'codex', 'canceled'],
  ['claude', 'claude', 'network'], ['claude', 'claude', 'network-timeout'], ['claude', 'claude', 'provider'],
  ['claude', 'claude', 'account'], ['claude', 'claude', 'startup-auth'], ['claude', 'claude', 'unknown'], ['claude', 'claude', 'success'],
  ['acp', 'kimi', 'network'], ['acp', 'opencode', 'provider'], ['acp', 'kimi', 'startup-auth'], ['acp', 'kimi', 'unknown'],
  ['acp', 'devin', 'devin-rate-limit'], ['acp', 'devin', 'devin-unavailable'], ['acp', 'devin', 'devin-permission'], ['acp', 'devin', 'devin-unknown'],
];

// Keep real pipes sequential, but don't charge every protocol to one test deadline.
for (const protocol of ['codex', 'claude', 'acp'] as const) {
  test(`real adapter pipes turn every client failure, including before dispatch, into one member-health notice: ${protocol}`, async (ctx) => {
    const t = await testHost(undefined, [acpHooksAdapterPlugin()]);
    ctx.after(() => t.close());
    await noProbes(t);
    for (const [index, [wire, adapter, scenario]] of pipeCases.entries()) {
      if (wire !== protocol) continue;
      const member = save(t, 'Client ' + index, protocol, scenario, adapter);
      const topic = t.topics.create({ title: 'Test ' + index });
      say(t, topic, member);
      const turn = await failure(t, topic, member, scenario === 'success' ? 'completed' : scenario === 'canceled' ? 'canceled' : 'failed');
      assert.equal(turn.failure, undefined, protocol + '/' + scenario);
      assert.equal(t.messages.get(turn.replyId)?.turnId, turn.id);
      assert.equal(t.members.get(member.id)?.enabled, true);
      if (scenario === 'startup-auth' && protocol !== 'claude') assert.equal(turn.dispatchedAt, null);
      const card = healthCard(t, member, turn.replyId);
      assert.equal(!!card, turn.status === 'failed', protocol + '/' + scenario);
      if (card) {
        assert.equal(card.group, 'member-health:' + member.id);
        assert.equal(card.open, 'chat-' + topic.id + '/' + turn.replyId);
        if (turn.error) assert.ok(card.text.includes(turn.error.split('\n')[0]!), protocol + '/' + scenario + ' keeps the original wording');
        assert.deepEqual(card.actions!.at(-1)!.body, { attempts: [{ replyId: turn.replyId, turnId: turn.id }] });
      }
    }
    assert.equal(cards(t).some((card) => card.key?.startsWith('recovery.')), false);
    const hostLog = readFileSync(join(t.home, 'logs', 'host.log'), 'utf8');
    if (protocol === 'acp') assert.match(hostLog, /prompt rpc error \(code=-32603 data=\{"cognition\.ai\/errorKind":"unknown"\}\)/);
  });
}

test('member cards, the real plan board and batch handoff share the settled attempts', async (ctx) => {
  let t = await testHost();
  ctx.after(() => t.close());
  await noProbes(t);
  const ann = save(t, 'Ann', 'codex', 'account'), third = save(t, 'Lee', 'claude', 'provider');
  const pat = t.members.save({ name: 'Pat', adapter: 'echo' });
  const excluded = t.members.save({ name: 'Excluded', adapter: 'echo' });
  const a = t.topics.create({ title: 'Plan topic' }), b = t.topics.create({ title: 'Conversation topic' });
  t.topics.update(b.id, { members: [ann.id, pat.id] });
  const c = t.topics.create({ title: 'Another member' }), secret = t.topics.create({ title: 'Hidden from the owner' });
  const source = t.messages.publish({ topicId: a.id, from: owner, content: 'Request originally made here' });
  const planPath = '/api/topics/' + a.id + '/plans';
  const plan = await api<Plan>(t, 'POST', planPath, { title: 'Assigned work', message: source.id });
  const pushes: unknown[] = [];
  const watch = t.watchPush('plans', (event) => pushes.push(event));
  await api(t, 'POST', '/api/plans/' + plan.id + '/start', { topic: a.id, member: ann.id });
  const first = await failure(t, a, ann);
  await until(() => pushes.some((event) => {
    const change = event as { op?: string; items?: { id: string; activity?: { kind?: string } }[] };
    return change.op === 'upsert' && change.items?.some((item) => item.id === plan.id && item.activity?.kind === 'blocked');
  }), 'the board received incremental blocked plan push from real member and turn events');
  const board = async () => (await api<Plan[]>(t, 'GET', '/api/plans')).find((entry) => entry.id === plan.id)!;
  assert.equal((await board()).activity?.kind, 'blocked');
  assert.equal((await board()).activity?.detail, first.error);
  assert.equal(cards(t).some(({ key }) => key === 'plans.item:' + plan.id || key === 'plans.attention'), false, 'the member card owns the notification');
  const originalFloor = say(t, b, ann, { threadable: true });
  const second = await failure(t, b, ann);
  say(t, c, third);
  const other = await failure(t, c, third);
  say(t, secret, ann, { visibility: [ann.id] });
  const invisible = await failure(t, secret, ann);
  const annCards = healthCards(t, ann);
  assert.equal(annCards.length, 2, 'each visible failure emits its own notice sharing the member group');
  assert.deepEqual(annCards.map((card) => card.key), ['member-health:' + first.replyId, 'member-health:' + second.replyId]);
  assert.deepEqual(annCards.map((card) => card.group), ['member-health:' + ann.id, 'member-health:' + ann.id]);
  const bothAttempts = { attempts: [first, second].map((turn) => ({ replyId: turn.replyId, turnId: turn.id })) };
  for (const card of annCards) {
    assert.deepEqual(card.groupActions!.map(({ label }) => label), ['暂停这个成员', '全部换成员接手', '全部再试一次']);
    assert.deepEqual(card.groupActions!.map(({ body }) => body), [bothAttempts, bothAttempts, bothAttempts]);
    assert.deepEqual(card.actions![0]!.body, bothAttempts, 'pausing from one notice still covers every current attempt');
  }
  const firstCard = healthCard(t, ann, first.replyId)!;
  const secondCard = healthCard(t, ann, second.replyId)!;
  assert.equal(firstCard.open, `chat-${a.id}/${first.replyId}`);
  assert.equal(secondCard.open, `chat-${b.id}/${second.replyId}`);
  assert.match(firstCard.text, /Plan topic.*Assigned work/s);
  assert.match(secondCard.text, /Conversation topic/);
  assert.equal(annCards.some((card) => /Hidden from the owner/.test(card.text)), false);
  assert.match(healthCard(t, third)!.text, /Local fixture model unavailable/);
  const health = t.host.runtime.get('memberHealth');
  assert.deepEqual(health.status(pat.id, owner.id), { state: 'ok', failures: [] }, 'no pending failures is a plain ok status');
  const annStatus = health.status(ann.id, owner.id);
  assert.deepEqual(annStatus.failures.map((one) => one.replyId), [second.replyId, first.replyId], 'failures are newest first');
  assert.equal(annStatus.state, 'failed');
  assert.equal(annStatus.since, annStatus.failures[0]!.failedAt, 'since is the most recent visible failure time');
  assert.equal(health.status(ann.id, excluded.id).failures.find((one) => one.replyId === second.replyId), undefined,
    'a viewer outside the topic does not see its failure');
  assert.equal(health.status(ann.id, owner.id).failures.find((one) => one.replyId === invisible.replyId), undefined,
    'even the owner does not see a failure on a reply hidden from them');
  assert.deepEqual(firstCard.actions!.map(({ label }) => label), ['暂停这个成员', '换成员接手', '再试一次']);
  assert.equal(firstCard.actions!.some((action) => action.open?.startsWith('member-')), false);
  const handoffAction = firstCard.actions![1]!;
  assert.equal(handoffAction.method, 'POST');
  const fields = handoffAction.confirm!.fields!;
  assert.deepEqual(fields.map(({ name }) => name), ['to', 'pause']);
  const recipient = fields[0]!;
  assert.equal(recipient.check, undefined);
  assert.ok(recipient.options!.some(({ value }) => value === pat.id));
  assert.ok(recipient.options!.every(({ value }) => value !== ann.id));
  assert.equal(fields[1]!.check, true);
  const stalePause = actionBody(firstCard, 0);
  watch();
  const home = t.home;
  await t.close(true);
  t = await testHost(home);
  assert.equal(healthCard(t, ann, first.replyId)?.id, firstCard.id);
  assert.equal(healthCard(t, ann, second.replyId)?.id, secondCard.id);
  await api(t, 'POST', '/api/plugins/member-health/reload');
  assert.match(healthCard(t, ann, first.replyId)!.text, /Assigned work/);
  const request = {
    attempts: [
      ...(actionBody(healthCard(t, ann, first.replyId)!, 1).attempts as unknown[]),
      ...(actionBody(healthCard(t, ann, second.replyId)!, 1).attempts as unknown[]),
    ],
    to: pat.id,
  };
  const handed = await api<{ handed: string[]; skipped: { replyId: string; reason: string }[] }>(t, 'POST', workPath(ann) + '/handoff', request);
  assert.deepEqual(handed.handed, [first.replyId, second.replyId]);
  assert.deepEqual(handed.skipped, []);
  assert.equal((await board()).assignee, pat.id);
  const sent = t.messages.page(b.id).find((message) => message.content.includes('请核对原楼，接手剩余工作') && message.to.includes(pat.id))!;
  assert.ok(sent);
  assert.doesNotMatch(sent.content, /未完成/);
  assert.equal(sent.from.id, 'member-health');
  assert.deepEqual(sent.to, [pat.id]);
  assert.equal(sent.thread, null);
  assert.equal(sent.threadable, false);
  assert.ok(sent.parts.some((part) => part.type === 'reference' && part.dir === 'in' && part.address === `chat-${b.id}/${originalFloor.id}`));
  assert.match(sent.content, new RegExp(originalFloor.id));
  assert.equal(healthCard(t, ann), undefined);
  const repeated = await api<{ handed: string[]; skipped: { replyId: string; reason: string }[] }>(t, 'POST', workPath(ann) + '/handoff', request);
  assert.deepEqual(repeated.handed, []);
  assert.deepEqual(repeated.skipped.map(({ replyId }) => replyId), [first.replyId, second.replyId]);
  assert.match(repeated.skipped[0]!.reason, /已处理或已有新的尝试/);
  await api(t, 'POST', workPath(ann) + '/pause', stalePause, 409);
  assert.equal(t.members.get(ann.id)?.enabled, true);
  assert.equal(t.messages.get(other.replyId)?.terminal?.status, 'failed');
  const pause = healthCard(t, third)!;
  assert.match(pause.actions![0]!.confirm!.text, /不点名的交接消息/);
  const paused = await api<{ feedback: string }>(t, 'POST', workPath(third) + '/pause', actionBody(pause, 0));
  assert.match(paused.feedback, new RegExp('已暂停 ' + third.name));
  assert.equal(t.members.get(third.id)?.enabled, false);
  assert.equal(healthCard(t, third), undefined);
});

test('a retry applies only to its listed attempt and reports partial outcomes', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await noProbes(t);
  const ann = save(t, 'Ann', 'claude', 'account-once');
  const a = t.topics.create({ title: 'Retry this' }), b = t.topics.create({ title: 'Remove this' });
  say(t, a, ann);
  const keep = await failure(t, a, ann);
  say(t, b, ann);
  const removed = await failure(t, b, ann);
  const request = {
    attempts: [
      ...(actionBody(healthCard(t, ann, keep.replyId)!, 1).attempts as unknown[]),
      ...(actionBody(healthCard(t, ann, removed.replyId)!, 1).attempts as unknown[]),
    ],
  };
  await api(t, 'DELETE', '/api/messages/' + removed.replyId);
  assert.equal(healthCard(t, ann, removed.replyId), undefined);
  assert.ok(healthCard(t, ann, keep.replyId));
  const decided = await api(t, 'POST', workPath(ann) + '/retry', request);
  assert.deepEqual(decided.started, [keep.replyId]);
  assert.deepEqual(decided.skipped.map(({ replyId }: { replyId: string }) => replyId), [removed.replyId]);
  const next = await failure(t, a, ann, 'completed');
  assert.equal(next.replyId, keep.replyId);
  assert.notEqual(next.id, keep.id);
  assert.equal(healthCard(t, ann), undefined);
  assert.match(t.messages.get(keep.replyId)!.content, /Partial answer.*Local Claude finished/s);
  const repeated = await api(t, 'POST', workPath(ann) + '/retry', request);
  assert.deepEqual(repeated.started, []);
  assert.equal(repeated.skipped.length, 2);
});

for (const restart of [false, true]) {
  test('queued retries withdraw only their own member actions: ' + (restart ? 'original reply, then host restart' : 'member card, then plugin reload'), async (ctx) => {
    let t = await testHost();
    let release: (() => void) | undefined;
    ctx.after(() => { release?.(); return t.close(); });
    await noProbes(t);
    const ann = save(t, 'Ann', 'claude', 'account-once');
    const pat = t.members.save({ name: 'Pat', adapter: 'echo' });
    const a = t.topics.create({ title: 'Plan topic' }), b = t.topics.create({ title: 'Independent failure' });
    const source = t.messages.publish({ topicId: a.id, from: owner, content: 'Original plan request' });
    const plan = await api<Plan>(t, 'POST', '/api/topics/' + a.id + '/plans', { title: 'Assigned work', message: source.id });
    await api(t, 'POST', '/api/plans/' + plan.id + '/start', { topic: a.id, member: ann.id });
    const board = async () => (await api<Plan[]>(t, 'GET', '/api/plans')).find(({ id }) => id === plan.id)!;
    const first = await failure(t, a, ann);
    const attempt = { replyId: first.replyId, turnId: first.id };
    const firstRetry = actionBody(healthCard(t, ann, first.replyId)!, 2);
    assert.equal((await board()).activity?.kind, 'blocked');
    say(t, b, ann);
    const second = await failure(t, b, ann);
    const otherAttempt = { replyId: second.replyId, turnId: second.id };
    const oldFirstCard = healthCard(t, ann, first.replyId)!;
    const oldSecondCard = healthCard(t, ann, second.replyId)!;
    const path = workPath(ann);
    const handoff = { attempts: [attempt], to: pat.id };
    assert.deepEqual(actionBody(oldFirstCard, 0), { attempts: [attempt, otherAttempt] });
    assert.deepEqual(actionBody(oldFirstCard, 2), { attempts: [attempt] });
    assert.deepEqual(actionBody(oldSecondCard, 2), { attempts: [otherAttempt] });

    release = pauseTurnInput(t);
    say(t, a, ann);
    const blocker = t.a2a.live(a.id)[0]!;
    assert.notEqual(blocker.messageId, first.replyId);
    const changes: unknown[] = [];
    const unwatch = t.host.runtime._listen('memberHealth.changed', (change) => changes.push(change));
    if (restart) {
      const result = await api(t, 'POST', '/api/topics/' + a.id + '/turns/' + first.replyId + '/retry', { turnId: first.id });
      assert.equal(result.queued.turnId, first.id);
    } else {
      const result = await api(t, 'POST', path + '/retry', firstRetry);
      assert.deepEqual(result.queued, [first.replyId]);
    }
    unwatch();
    assert.deepEqual(changes, [{ memberId: ann.id }]);
    assert.deepEqual(t.a2a.queuedRetries(a.id, owner.id).map(({ replyId, turnId }) => ({ replyId, turnId })), [attempt]);
    assert.equal(t.messages.get(first.replyId)?.terminal?.status, 'failed');
    assert.equal(t.host.runtime.get('memberHealth').status(ann.id, owner.id).failures.find((one) => one.replyId === first.replyId && one.turnId === first.id), undefined,
      'a queued retry clears the pending reference');
    assert.equal(healthCard(t, ann, first.replyId), undefined);
    assert.deepEqual(actionBody(healthCard(t, ann, second.replyId)!, 2), { attempts: [otherAttempt] });
    assert.deepEqual((await board()).activity, { kind: 'advancing', reason: 'retry' });

    await api(t, 'POST', '/api/plugins/member-health/reload');
    assert.equal(healthCard(t, ann, first.replyId), undefined);
    assert.deepEqual(actionBody(healthCard(t, ann, second.replyId)!, 2), { attempts: [otherAttempt] });
    const skippedHandoff = await api<{ handed: string[]; skipped: { replyId: string; reason: string }[] }>(t, 'POST', path + '/handoff', handoff);
    assert.deepEqual(skippedHandoff.handed, []);
    assert.deepEqual(skippedHandoff.skipped.map(({ replyId }) => replyId), [first.replyId]);
    assert.match(skippedHandoff.skipped[0]!.reason, /已处理或已有新的尝试/);
    await api(t, 'POST', path + '/pause', actionBody(oldFirstCard, 0), 409);
    const retried = await api(t, 'POST', path + '/retry', { attempts: [attempt, otherAttempt] });
    assert.deepEqual(retried.skipped.map(({ replyId }: { replyId: string }) => replyId), [first.replyId]);
    assert.deepEqual(retried.started, [second.replyId]);
    assert.deepEqual(retried.queued, []);
    assert.equal(t.members.get(ann.id)?.enabled, true);

    if (restart) {
      await until(() => t.a2a.turns(b.id, { memberId: ann.id }).find(({ replyId }) => replyId === second.replyId)?.status === 'completed',
        'the independent retry to finish before restart');
      assert.equal(healthCard(t, ann), undefined);
      const home = t.home;
      await t.close(true);
      release();
      t = await testHost(home);
      assert.deepEqual(t.a2a.queuedRetries(a.id, owner.id).map(({ replyId, turnId }) => ({ replyId, turnId })), [attempt]);
      assert.equal(t.messages.get(first.replyId)?.turnId, first.id);
      assert.equal(healthCard(t, ann), undefined, 'the persisted queued retry does not return to the card');
      assert.deepEqual((await board()).activity, { kind: 'advancing', reason: 'retry' });
      await until(() => t.messages.get(blocker.messageId)?.status === 'completed', 'the interrupted blocker resumes', 8000);
    } else {
      release();
    }

    const planTurns = () => t.a2a.turns(a.id, { memberId: ann.id }).filter(({ replyId }) => replyId === first.replyId);
    await until(() => planTurns()[0]?.status === 'completed', 'one retry completes in the original plan reply', 8000);
    assert.deepEqual(planTurns().map(({ status }) => status), ['completed', 'failed']);
    assert.match(t.messages.get(first.replyId)!.content, /Partial answer.*Local Claude finished/s);
    assert.deepEqual(t.a2a.turns(a.id, { memberId: pat.id }), []);
    assert.equal((await board()).assignee, ann.id);
    await api(t, 'POST', '/api/plugins/member-health/reload');
    assert.equal(healthCard(t, ann), undefined);
  });
}

test('failure card actions carry batch handoff fields for eligible members only, and a mismatch alone raises no card', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await noProbes(t);
  const ann = save(t, 'Ann', 'codex', 'account');
  const pat = t.members.save({ name: 'Pat', adapter: 'echo', enabled: false });
  const outsider = t.members.save({ name: 'Outsider', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Restricted handoff' });
  t.topics.update(topic.id, { members: [ann.id, pat.id] });
  say(t, topic, ann);
  await failure(t, topic, ann);
  assert.deepEqual(healthCard(t, ann)!.actions!.map(({ label }) => label), ['暂停这个成员', '再试一次']);
  t.members.save({ ...pat, enabled: true });
  const card = healthCard(t, ann)!;
  assert.deepEqual(card.actions!.map(({ label }) => label), ['暂停这个成员', '换成员接手', '再试一次']);
  assert.equal(card.actions!.some((action) => action.open !== undefined), false);
  const confirm = card.actions![1]!.confirm!;
  assert.match(confirm.title, /把 Ann 的工作交给谁/);
  assert.deepEqual(confirm.fields!.map(({ name }) => name), ['to', 'pause']);
  assert.deepEqual(confirm.fields![0]!.options, [{ value: pat.id, label: 'Pat' }]);
  assert.ok(!confirm.fields![0]!.options!.some(({ value }) => value === outsider.id));
  assert.equal(confirm.fields![1]!.check, true);

  const mismatch = t.members.save({
    name: 'Mismatch', adapter: 'codex',
    options: { command: '"' + process.execPath + '" "' + modelClient + '" codex', model: 'fixture-model-a' },
  });
  const mismatchTopic = t.topics.create({ title: 'Model mismatch' });
  t.a2a.send({ topicId: mismatchTopic.id, from: owner, content: 'body', targets: [mismatch.id] });
  await until(() => t.a2a.turns(mismatchTopic.id, { memberId: mismatch.id })[0]?.status === 'completed', 'the mismatch turn to complete');
  assert.equal(t.a2a.turns(mismatchTopic.id, { memberId: mismatch.id })[0]?.modelMismatch, 'fixture-model-a');
  assert.equal(healthCard(t, mismatch), undefined);
});

test('batch handoff skips work the recipient cannot take and hands the rest', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await noProbes(t);
  const ann = save(t, 'Ann', 'codex', 'account');
  const pat = t.members.save({ name: 'Pat', adapter: 'echo' });
  const openTopic = t.topics.create({ title: 'Can hand off' }), closedTopic = t.topics.create({ title: 'Cannot hand off' });
  t.topics.update(openTopic.id, { members: [ann.id, pat.id] });
  t.topics.update(closedTopic.id, { members: [ann.id] });
  say(t, openTopic, ann);
  const openFailure = await failure(t, openTopic, ann);
  say(t, closedTopic, ann);
  const closedFailure = await failure(t, closedTopic, ann);
  const result = await api<{ handed: string[]; skipped: { replyId: string; reason: string }[] }>(t, 'POST', workPath(ann) + '/handoff', {
    attempts: [
      { replyId: openFailure.replyId, turnId: openFailure.id },
      { replyId: closedFailure.replyId, turnId: closedFailure.id },
    ],
    to: pat.id,
  });
  assert.deepEqual(result.handed, [openFailure.replyId]);
  assert.deepEqual(result.skipped.map(({ replyId }) => replyId), [closedFailure.replyId]);
  assert.match(result.skipped[0]!.reason, /无法接手/);
  assert.ok(t.messages.page(openTopic.id).some((message) => message.to.includes(pat.id) && message.content.includes('请核对原楼，接手剩余工作') && !message.content.includes('未完成')));
  const card = healthCard(t, ann)!;
  assert.doesNotMatch(card.text, /Can hand off/);
  assert.match(card.text, /Cannot hand off/);
});

test('a signer whose turn fails on its invitation is reported to the requester, and the invitation is not handed to another member', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await noProbes(t);
  const ann = save(t, 'Ann', 'codex', 'account');
  const pat = t.members.save({ name: 'Pat', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Signing invitation' });
  const { sender: approvals } = await registerTestNotifier(t, 'approvals');
  const invitation = t.host.runtime.get('cards').send({
    topicId: topic.id, from: approvals,
    card: { kind: 'approval', title: 'Review a commit', by: pat.id, items: [{ title: 'merge' }], quorum: { need: 1, who: [ann.id], openedAt: Date.now() } },
  });
  assert.deepEqual(invitation.to, ['owner', ann.id]);
  const failed = await failure(t, topic, ann);
  const reply = t.messages.get(failed.replyId)!;
  assert.deepEqual([reply.status, reply.replyTo, reply.to], ['failed', invitation.id, [pat.id]], 'the requester the card was sent for hears of the failure');
  await until(() => t.a2a.turns(topic.id, { memberId: pat.id })[0]?.status === 'completed', 'Pat to read the failure');
  assert.equal(t.a2a.turns(topic.id, { memberId: bob.id }).length, 0);

  const card = healthCard(t, ann)!;
  assert.deepEqual(card.actions!.map(({ label }) => label), ['暂停这个成员', '再试一次'], 'nobody else can sign in Ann’s place');
  const result = await api<{ handed: string[]; skipped: { replyId: string; reason: string }[] }>(t, 'POST', workPath(ann) + '/handoff', {
    attempts: [{ replyId: failed.replyId, turnId: failed.id }], to: bob.id,
  });
  assert.deepEqual([result.handed, result.skipped.map(({ replyId }) => replyId)], [[], [failed.replyId]]);
  assert.ok(!t.messages.page(topic.id).some((message) => message.to.includes(bob.id)));
});

test('pausing a member with only a signing invitation disables the member without sending a handoff', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await noProbes(t);
  const ann = save(t, 'Ann', 'codex', 'account');
  const pat = t.members.save({ name: 'Pat', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Signing invitation pause' });
  const { sender: approvals } = await registerTestNotifier(t, 'approvals');
  t.host.runtime.get('cards').send({
    topicId: topic.id, from: approvals,
    card: { kind: 'approval', title: 'Review a commit', by: pat.id, items: [{ title: 'merge' }], quorum: { need: 1, who: [ann.id], openedAt: Date.now() } },
  });
  await failure(t, topic, ann);
  await until(() => t.a2a.turns(topic.id, { memberId: pat.id })[0]?.status === 'completed', 'Pat to read the failure');

  // Bob spoke in the topic, so an unaddressed pause handoff would normally route to Bob.
  say(t, topic, bob);
  await until(() => t.a2a.turns(topic.id, { memberId: bob.id })[0]?.status === 'completed', 'Bob to finish talking');

  const card = healthCard(t, ann)!;
  assert.deepEqual(card.actions!.map(({ label }) => label), ['暂停这个成员', '再试一次']);
  const paused = await api<{ feedback: string }>(t, 'POST', workPath(ann) + '/pause', actionBody(card, 0));
  assert.equal(paused.feedback, '已暂停 Ann');
  assert.equal(t.members.get(ann.id)?.enabled, false);
  assert.equal(healthCard(t, ann), undefined);
  assert.deepEqual(t.messages.page(topic.id).filter((message) => message.from.id === 'member-health'), []);
  assert.equal(t.a2a.turns(topic.id, { memberId: bob.id }).length, 1);
});

test('handoff with pause hands ordinary work, pauses valid remaining plans, and sends no handoff for signing invitations', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await noProbes(t);
  const ann = save(t, 'Ann', 'codex', 'account');
  const pat = t.members.save({ name: 'Pat', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', adapter: 'echo' });
  const next = t.members.save({ name: 'Next', adapter: 'echo' });
  const inviteTopic = t.topics.create({ title: 'Signing invitation mixed' });
  const taskTopic = t.topics.create({ title: 'Ordinary task' });
  const planTopic = t.topics.create({ title: 'Remaining plan' });
  t.topics.update(planTopic.id, { members: [ann.id, next.id] });

  const { sender: approvals } = await registerTestNotifier(t, 'approvals');
  t.host.runtime.get('cards').send({
    topicId: inviteTopic.id, from: approvals,
    card: { kind: 'approval', title: 'Review a commit', by: pat.id, items: [{ title: 'merge' }], quorum: { need: 1, who: [ann.id], openedAt: Date.now() } },
  });
  const inviteFailure = await failure(t, inviteTopic, ann);
  await until(() => t.a2a.turns(inviteTopic.id, { memberId: pat.id })[0]?.status === 'completed', 'Pat to read the failure');
  say(t, inviteTopic, bob);
  await until(() => t.a2a.turns(inviteTopic.id, { memberId: bob.id })[0]?.status === 'completed', 'Bob to finish talking');

  say(t, taskTopic, ann);
  const taskFailure = await failure(t, taskTopic, ann);

  const planSource = t.messages.publish({ topicId: planTopic.id, from: owner, content: 'Plan request' });
  const plan = await api<Plan>(t, 'POST', '/api/topics/' + planTopic.id + '/plans', { title: 'Keep plan handoff', message: planSource.id });
  await api(t, 'POST', '/api/plans/' + plan.id + '/start', { topic: planTopic.id, member: ann.id });
  const planFailure = await failure(t, planTopic, ann);

  assert.deepEqual(healthCard(t, ann, inviteFailure.replyId)!.actions!.map(({ label }) => label), ['暂停这个成员', '再试一次']);
  assert.ok(healthCard(t, ann, planFailure.replyId));
  const card = healthCard(t, ann, taskFailure.replyId)!;
  const result = await api<{ handed: string[]; skipped: { replyId: string; reason: string }[]; feedback: string }>(
    t, 'POST', workPath(ann) + '/handoff', { ...actionBody(card, 1), to: bob.id, pause: true },
  );
  assert.deepEqual(result.handed, [taskFailure.replyId]);
  assert.deepEqual(result.skipped, []);
  assert.match(result.feedback, /已交给 Bob 1 项，跳过 0 项。/);
  assert.match(result.feedback, /已暂停 Ann/);
  assert.match(result.feedback, /Remaining plan 交给 Next/);
  assert.doesNotMatch(result.feedback, /Signing invitation mixed/);
  assert.equal(t.members.get(ann.id)?.enabled, false);
  assert.equal(healthCard(t, ann), undefined);

  assert.equal(t.messages.page(taskTopic.id).some((message) => message.to.includes(bob.id) && message.content.includes('请核对原楼，接手剩余工作') && !message.content.includes('未完成')), true);
  assert.equal(t.messages.page(taskTopic.id).some((message) => message.content.includes('Ann 已暂停')), false);
  const planPause = t.messages.page(planTopic.id).find((message) => message.from.id === 'member-health' && message.content.includes('Ann 已暂停'))!;
  assert.ok(planPause);
  assert.deepEqual(planPause.to, [next.id]);
  assert.match(planPause.content, new RegExp(`plans/${plan.id}`));
  assert.deepEqual(t.messages.page(inviteTopic.id).filter((message) => message.from.id === 'member-health'), []);
  assert.equal(t.a2a.turns(inviteTopic.id, { memberId: bob.id }).length, 1);
});

test('handoff with pause leaves no pause message on handed work and routes the rest in place', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await noProbes(t);
  const ann = save(t, 'Ann', 'codex', 'account');
  const pat = t.members.save({ name: 'Pat', adapter: 'echo' });
  const next = t.members.save({ name: 'Next', adapter: 'echo' });
  const handedTopic = t.topics.create({ title: 'Handed before pause' }), remainingTopic = t.topics.create({ title: 'Left for pause' });
  t.topics.update(handedTopic.id, { members: [ann.id, pat.id] });
  t.topics.update(remainingTopic.id, { members: [ann.id, next.id] });
  say(t, handedTopic, ann);
  const handedFailure = await failure(t, handedTopic, ann);
  const remainingFloor = say(t, remainingTopic, ann, { threadable: true });
  const remainingFailure = await failure(t, remainingTopic, ann);
  const result = await api<{ handed: string[]; skipped: { replyId: string }[]; feedback: string }>(t, 'POST', workPath(ann) + '/handoff', {
    attempts: [
      { replyId: handedFailure.replyId, turnId: handedFailure.id },
      { replyId: remainingFailure.replyId, turnId: remainingFailure.id },
    ],
    to: pat.id,
    pause: true,
  });
  assert.deepEqual(result.handed, [handedFailure.replyId]);
  assert.deepEqual(result.skipped.map(({ replyId }) => replyId), [remainingFailure.replyId]);
  assert.match(result.feedback, /已交给 Pat 1 项，跳过 1 项。/);
  assert.match(result.feedback, /已暂停 Ann/);
  assert.equal(t.members.get(ann.id)?.enabled, false);
  assert.equal(t.messages.page(handedTopic.id).some((message) => message.content.includes('Ann 已暂停')), false);
  const pauseMessage = t.messages.page(remainingTopic.id).find((message) => message.content.includes('Ann 已暂停'))!;
  assert.ok(pauseMessage);
  assert.equal(pauseMessage.from.id, 'member-health');
  assert.deepEqual(pauseMessage.to, [next.id]);
  assert.equal(pauseMessage.thread, null);
  assert.equal(pauseMessage.threadable, false);
  assert.ok(pauseMessage.parts.some((part) => part.type === 'reference' && part.dir === 'in' && part.address === `chat-${remainingTopic.id}/${remainingFloor.id}`));
  assert.match(pauseMessage.content, /plan_set/);
  // An explicit reply always follows the selected notice.
  const followUp = t.a2a.send({ topicId: remainingTopic.id, from: { kind: 'member', id: next.id }, content: '我来接手', replyTo: pauseMessage.id }).message;
  assert.equal(followUp.thread, pauseMessage.id);
});

test('a stale handoff with pause cannot disable the member or cancel a queued retry', async (ctx) => {
  const t = await testHost();
  let release: (() => void) | undefined;
  ctx.after(() => { release?.(); return t.close(); });
  await noProbes(t);
  const ann = save(t, 'Ann', 'claude', 'account');
  const pat = t.members.save({ name: 'Pat', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Stale pause handoff' });
  say(t, topic, ann);
  const first = await failure(t, topic, ann);
  const action = healthCard(t, ann)!.actions!.find(({ path }) => path?.endsWith('/handoff'))!;
  const staleRequest = { ...action.body!, to: pat.id, pause: true };

  release = pauseTurnInput(t);
  say(t, topic, ann);
  await until(() => t.a2a.live(topic.id).length === 1, 'an active turn to hold the retry');
  const queued = await api<{ queued: { turnId: string } }>(t, 'POST', '/api/topics/' + topic.id + '/turns/' + first.replyId + '/retry', { turnId: first.id });
  assert.equal(queued.queued.turnId, first.id);
  const handoffsBefore = t.messages.page(topic.id).filter((message) => message.from.id === 'member-health').length;
  const result = await api<{ error?: string }>(t, 'POST', workPath(ann) + '/handoff', staleRequest, 409);
  assert.match(result.error ?? '', /已处理或已有新的尝试/);
  assert.equal(t.members.get(ann.id)?.enabled, true);
  assert.deepEqual(t.a2a.queuedRetries(topic.id, owner.id).map(({ replyId, turnId }) => ({ replyId, turnId })), [{ replyId: first.replyId, turnId: first.id }]);
  assert.equal(t.messages.page(topic.id).filter((message) => message.from.id === 'member-health').length, handoffsBefore);
});

test('a handoff with pause is stale when any listed attempt is already queued', async (ctx) => {
  const t = await testHost();
  let release: (() => void) | undefined;
  ctx.after(() => { release?.(); return t.close(); });
  await noProbes(t);
  const ann = save(t, 'Ann', 'claude', 'account');
  const pat = t.members.save({ name: 'Pat', adapter: 'echo' });
  const firstTopic = t.topics.create({ title: 'Queued entry' }), secondTopic = t.topics.create({ title: 'Current entry' });
  say(t, firstTopic, ann);
  const first = await failure(t, firstTopic, ann);
  say(t, secondTopic, ann);
  const second = await failure(t, secondTopic, ann);
  const attempts = [
    { replyId: first.replyId, turnId: first.id },
    { replyId: second.replyId, turnId: second.id },
  ];
  assert.deepEqual(actionBody(healthCard(t, ann, first.replyId)!, 1), { attempts: [attempts[0]], current: attempts });
  assert.deepEqual(actionBody(healthCard(t, ann, second.replyId)!, 1), { attempts: [attempts[1]], current: attempts });

  release = pauseTurnInput(t);
  say(t, firstTopic, ann);
  await until(() => t.a2a.live(firstTopic.id).length === 1, 'an active turn to hold the retry');
  await api(t, 'POST', '/api/topics/' + firstTopic.id + '/turns/' + first.replyId + '/retry', { turnId: first.id });
  const result = await api<{ error?: string }>(t, 'POST', workPath(ann) + '/handoff', { attempts, to: pat.id, pause: true }, 409);
  assert.match(result.error ?? '', /已处理或已有新的尝试/);
  assert.equal(t.members.get(ann.id)?.enabled, true);
  assert.deepEqual(t.a2a.queuedRetries(firstTopic.id, owner.id).map(({ replyId, turnId }) => ({ replyId, turnId })), [{ replyId: first.replyId, turnId: first.id }]);
  assert.equal(t.messages.page(secondTopic.id).some((message) => message.content.includes('Ann 已暂停')), false);
});

test('pause handoffs split visibility so restricted sources stay restricted', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await noProbes(t);
  const ann = save(t, 'Ann', 'claude', 'account');
  const pat = t.members.save({ name: 'Pat', adapter: 'echo' });
  t.config.set('settings', 'a2a.defaultMember', pat.id);
  const topic = t.topics.create({ title: 'Mixed visibility pause' });
  const send = (content: string, input: { targets?: string[]; replyTo?: string; visibility?: 'all' | string[] } = {}) =>
    t.a2a.send({ topicId: topic.id, from: owner, content, targets: [ann.id], ...input }).message;
  const failed = async (source: { id: string }) => {
    const latest = () => t.a2a.turns(topic.id, { memberId: ann.id })[0];
    await until(() => latest()?.status === 'failed' && latest()?.trace?.delivered.includes(source.id) === true,
      'the fixture failure for ' + source.id, 8000);
    assert.deepEqual(t.messages.forMember(owner.id).get(latest()!.replyId)?.read, []);
    assert.ok(t.a2a.pending({ topicId: topic.id, memberId: ann.id }).some(({ messageId }) => messageId === source.id));
    return latest()!;
  };
  const floor = send('Public floor', { targets: [] });
  const publicInput = send('Public work', { replyTo: floor.id, visibility: 'all' });
  await failed(publicInput);
  const privateInput = send('Private work', { replyTo: floor.id, visibility: [owner.id, ann.id] });
  await failed(privateInput);
  assert.equal(t.messages.forMember(pat.id).get(privateInput.id), undefined);

  const pause = healthCards(t, ann).find((card) => card.groupActions)!;
  const pauseBody = pause.groupActions![0]!.body as { attempts: { replyId: string; turnId: string }[] };
  assert.equal(pauseBody.attempts.length, 2, 'the group pause covers every attempt in the group');
  const result = await api<{ feedback: string }>(t, 'POST', workPath(ann) + '/pause', pauseBody);
  assert.match(result.feedback, /交给 Pat/);
  assert.match(result.feedback, /没有成员接手/);

  const handoffs = (reader: Pick<typeof t.messages, 'page'>) => reader.page(topic.id, { limit: 100 }).filter((message) =>
    message.from.id === 'member-health' && message.thread === null && message.content.includes('已暂停')
    && message.parts.some((part) => part.type === 'reference' && part.dir === 'in' && part.address === `chat-${topic.id}/${floor.id}`));
  const visibleToPat = handoffs(t.messages.forMember(pat.id));
  assert.equal(visibleToPat.length, 1);
  assert.equal(visibleToPat[0]!.visibility, 'all');
  assert.ok(visibleToPat[0]!.content.includes(publicInput.id));
  assert.equal(visibleToPat[0]!.content.includes(privateInput.id), false);
  assert.deepEqual(visibleToPat[0]!.to, [pat.id]);

  const restricted = handoffs(t.messages.forMember(owner.id)).find((message) => message.content.includes(privateInput.id));
  assert.ok(restricted);
  assert.ok(Array.isArray(restricted.visibility));
  assert.deepEqual([...(restricted.visibility as string[])].sort(), [ann.id, owner.id].sort());
  assert.equal(restricted.to.includes(pat.id), false);
});

test('pause fallback uses the global default when the only history is the paused member', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await noProbes(t);
  const ann = save(t, 'Ann', 'codex', 'account');
  const x = t.members.save({ name: 'Xray', adapter: 'echo' });
  t.members.save({ name: 'Other', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Pause routing' });
  say(t, topic, ann);
  await failure(t, topic, ann);
  t.config.set('settings', 'a2a.defaultMember', x.id);
  await api(t, 'POST', workPath(ann) + '/pause', actionBody(healthCard(t, ann)!, 0));
  const message = t.messages.page(topic.id).find((entry) => entry.content.includes('Ann 已暂停'))!;
  assert.deepEqual(message.to, [x.id]);
  await until(() => t.a2a.turns(topic.id, { memberId: x.id })[0]?.status === 'completed', 'the global default to take the turn');
});

test('pause fallback uses the replacement global default when the paused member was the default', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await noProbes(t);
  const ann = save(t, 'Ann', 'codex', 'account');
  const x = t.members.save({ name: 'Xray', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Pause replacement routing' });
  say(t, topic, ann);
  await failure(t, topic, ann);
  t.config.set('settings', 'a2a.defaultMember', ann.id);
  await api(t, 'POST', workPath(ann) + '/pause', actionBody(healthCard(t, ann)!, 0));
  assert.equal(t.config.get('settings', 'a2a.defaultMember'), x.id);
  const message = t.messages.page(topic.id).find((entry) => entry.content.includes('Ann 已暂停'))!;
  assert.deepEqual(message.to, [x.id]);
  await until(() => t.a2a.turns(topic.id, { memberId: x.id })[0]?.status === 'completed', 'the replacement global default to take the turn');
});

test('a member health issue blocks the member\'s other idle plans, suppresses repeat nudges and holds auto-start', async (ctx) => {
  const t = await testHost(undefined, [acpHooksAdapterPlugin()]);
  ctx.after(() => t.close());
  await noProbes(t);
  const ann = save(t, 'Ann', 'acp', 'devin-rate-limit', 'devin');
  const excluded = t.members.save({ name: 'Excluded', adapter: 'echo' });
  const topicA = t.topics.create({ title: 'Rate limited topic' });
  const topicB = t.topics.create({ title: 'Other idle plan topic' });
  t.topics.update(topicB.id, { members: [ann.id] });
  const secret = t.topics.create({ title: 'Hidden failure topic' });
  const sourceB = t.messages.publish({ topicId: topicB.id, from: owner, content: 'Need follow-up' });
  const planB = await api<Plan>(t, 'POST', '/api/topics/' + topicB.id + '/plans', { title: 'Idle plan', message: sourceB.id });
  await api(t, 'POST', '/api/plans/' + planB.id + '/start', { topic: topicB.id, member: ann.id });
  await failure(t, topicB, ann);
  // Also fail privately so visibility filtering on memberIssue can be verified.
  say(t, secret, ann, { visibility: [ann.id] });
  await failure(t, secret, ann);

  // Create a third plan on a separate topic where Ann has never run a turn, then trigger an account failure in topicA.
  const topicC = t.topics.create({ title: 'Third topic' });
  t.a2a.hold(true);
  const sourceC = t.messages.publish({ topicId: topicC.id, from: owner, content: 'Third task' });
  const planC = await api<Plan>(t, 'POST', '/api/topics/' + topicC.id + '/plans', { title: 'Unworked plan', message: sourceC.id });
  await api(t, 'POST', '/api/plans/' + planC.id + '/start', { topic: topicC.id, member: ann.id });
  t.a2a.markRead(topicC.id, ann.id);
  t.a2a.hold(false);
  say(t, topicA, ann);
  await failure(t, topicA, ann);
  assert.equal(t.a2a.turns(topicC.id, { memberId: ann.id }).length, 0, 'topicC itself has no turns from Ann');

  const queued = await api<Plan>(t, 'POST', '/api/topics/' + topicB.id + '/plans', {
    title: 'Queued auto-start', message: sourceB.id, when: '2020-01-01T00:00',
    dispatch: { mode: 'existing', topic: topicB.id, member: ann.id },
  });
  await new Promise((resolve) => setTimeout(resolve, 150));

  const health = t.host.runtime.get('memberHealth');
  assert.equal(health.status(ann.id, owner.id).state, 'failed');
  assert.equal(health.status(ann.id, excluded.id).failures[0]?.topicId, topicA.id);

  const board = await api<(Plan & { state: string; reminder?: string })[]>(t, 'GET', '/api/plans');
  const entryC = board.find((entry) => entry.id === planC.id)!;
  assert.equal(entryC.activity?.kind, 'blocked');
  assert.match(entryC.activity?.detail ?? '', /rate limit/);
  assert.equal(entryC.reminder, undefined);
  assert.equal(board.find((entry) => entry.id === queued.id)!.state, 'later', 'auto-start waits while member has an account issue');
  assert.equal(cards(t).some(({ key }) => key === 'plans.item:' + planB.id), false, 'member health owns the alert for planB');
  assert.equal(cards(t).some(({ key }) => key === 'plans.item:' + planC.id), false, 'member health owns the alert for planC');
});

test('manually deleting or clearing a member-health notice hides the card without resurrecting while keeping memberIssue active', async (ctx) => {
  let t = await testHost();
  ctx.after(() => t.close());
  await noProbes(t);
  const ann = save(t, 'Ann', 'codex', 'provider');
  const bob = save(t, 'Bob', 'codex', 'account');
  const topic = t.topics.create({ title: 'Dismissal check' });
  const source = t.messages.publish({ topicId: topic.id, from: owner, content: 'Track this failure' });
  const plan = await api<Plan>(t, 'POST', '/api/topics/' + topic.id + '/plans', { title: 'Blocked work', message: source.id });
  await api(t, 'POST', '/api/plans/' + plan.id + '/start', { topic: topic.id, member: ann.id });
  const first = await failure(t, topic, ann);
  const duePlan = await api<Plan & { state: string }>(t, 'POST', '/api/topics/' + topic.id + '/plans', {
    title: 'Due auto-start', message: source.id, when: '2020-01-01T00:00',
    dispatch: { mode: 'existing', topic: topic.id, member: ann.id },
  });
  const card = healthCard(t, ann)!;
  assert.ok(card);

  const dismissed: string[][] = [];
  t.host.runtime._listen('notice.dismissed', (event) => dismissed.push((event as { notices: readonly Notice[] }).notices.map((one) => one.id)));

  // Producer withdrawal via removeKey does NOT emit notice.dismissed; manual DELETE does.
  t.host.runtime.get('notices').add({ key: 'ephemeral:test', from: owner, text: 'Temporary' });
  t.host.runtime.get('notices').removeKey('ephemeral:test');
  assert.deepEqual(dismissed, []);

  // Delete the member-health card manually via HTTP.
  const del = await fetch(t.host.url + '/api/notices/' + card.id, { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.deepEqual(dismissed, [[card.id]]);
  assert.equal(healthCard(t, ann), undefined);

  // Dismissing the inbox notice must NOT clear the underlying health fact or let due plans auto-start on a failing member.
  assert.equal(t.host.runtime.get('memberHealth').status(ann.id, owner.id).state, 'failed');
  assert.ok(t.host.runtime.get('memberHealth').status(ann.id, owner.id).failures.find((one) => one.topicId === topic.id && one.replyId === first.replyId && one.turnId === first.id),
    'dismissing the notice keeps the failure blocking');
  await api(t, 'PATCH', '/api/plans/' + duePlan.id, { title: 'Due auto-start edited' });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const boardAfterEdit = await api<(Plan & { state: string })[]>(t, 'GET', '/api/plans');
  assert.equal(boardAfterEdit.find((entry) => entry.id === duePlan.id)?.state, 'later', 'due plan stays held while member issue remains unresolved');
  assert.equal(t.a2a.turns(topic.id, { memberId: ann.id }).length, 1, 'no new auto-started turn after dismissing notice');

  // Subsequent topic, plan, member updates, plugin reload, and full host restart must not resurrect the dismissed notice.
  t.topics.update(topic.id, { title: 'Dismissal check renamed' });
  await api(t, 'PATCH', '/api/plans/' + plan.id, { title: 'Blocked work renamed' });
  t.members.save({ id: ann.id, name: ann.name, handle: ann.handle, adapter: ann.adapter, options: ann.options });
  assert.equal(healthCard(t, ann), undefined);

  await api(t, 'POST', '/api/plugins/member-health/reload');
  assert.equal(healthCard(t, ann), undefined);
  assert.equal(t.host.runtime.get('memberHealth').status(ann.id, owner.id).state, 'failed');

  const home = t.home;
  await t.close(true);
  t = await testHost(home);
  assert.equal(healthCard(t, ann), undefined);
  assert.equal(t.host.runtime.get('memberHealth').status(ann.id, owner.id).state, 'failed');
  await api(t, 'PATCH', '/api/plans/' + duePlan.id, { title: 'Due auto-start after restart' });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal((await api<(Plan & { state: string })[]>(t, 'GET', '/api/plans')).find((entry) => entry.id === duePlan.id)?.state, 'later');

  // The original failed reply stays in chat; a brand-new failure produces a fresh notice showing only the new failure.
  assert.equal(t.messages.get(first.replyId)?.terminal?.status, 'failed');
  say(t, topic, ann);
  await until(() => t.a2a.turns(topic.id, { memberId: ann.id }).filter((turn) => turn.status === 'failed').length === 2, 'new failure from Ann');
  const freshCards = healthCards(t, ann);
  assert.equal(freshCards.length, 1, 'a new failure raises only a fresh notice and does not resurrect the dismissed attempt');
  assert.equal((freshCards[0]!.actions![0]!.body!.attempts as unknown[]).length, 1, 'dismissed attempt is not dragged back onto pause attempts');

  // Deleting a whole group (DELETE /api/notices?group=...) dismisses every open failure notice in that member's group.
  say(t, topic, ann);
  await until(() => t.a2a.turns(topic.id, { memberId: ann.id }).filter((turn) => turn.status === 'failed').length === 3, 'third failure from Ann');
  assert.equal(healthCards(t, ann).length, 2, 'two active failures share Ann group');
  const clearGroup = await fetch(t.host.url + '/api/notices?group=' + encodeURIComponent('member-health:' + ann.id), { method: 'DELETE' });
  assert.equal(clearGroup.status, 200);
  assert.equal(healthCards(t, ann).length, 0, 'group delete hides all open failures for Ann');
  assert.equal(t.host.runtime.get('memberHealth').status(ann.id, owner.id).state, 'failed', 'group delete preserves member health status');

  // Clear-all (DELETE /api/notices) also permanently dismisses every active member-health notice while preserving memberIssue.
  say(t, topic, bob);
  await failure(t, topic, bob);
  assert.ok(healthCard(t, bob));
  const clear = await fetch(t.host.url + '/api/notices', { method: 'DELETE' });
  assert.equal(clear.status, 200);
  assert.equal(healthCard(t, ann), undefined);
  assert.equal(healthCard(t, bob), undefined);
  assert.equal(t.host.runtime.get('memberHealth').status(bob.id, owner.id).state, 'failed');
  t.topics.update(topic.id, { title: 'After clear all' });
  assert.equal(healthCard(t, ann), undefined);
  assert.equal(healthCard(t, bob), undefined);
});

test('handoff includes verifiable done plan state and latest visible floor receipt without asserting unfinished or auto-clearing', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await noProbes(t);
  const ann = save(t, 'Ann', 'codex', 'account');
  const pat = t.members.save({ name: 'Pat', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Completed before handoff' });
  const floor = say(t, topic, ann, { threadable: true });
  const failed = await failure(t, topic, ann);

  // Another member takes over the same floor, registers a plan on it, and closes it with a receipt.
  const plan = await api<Plan>(t, 'POST', '/api/topics/' + topic.id + '/plans', {
    title: 'Fix prompt wording', message: floor.id, state: 'doing', at: topic.id,
  });
  const receipt = t.messages.publish({
    topicId: topic.id, from: { kind: 'member', id: pat.id }, replyTo: floor.id,
    content: '已合入并热载验证通过，规划已结项。',
  });
  await api(t, 'PATCH', '/api/plans/' + plan.id, { state: 'done', where: receipt.id });

  // Old failure stays pending until the owner explicitly acts (never auto-cleared from stale state).
  const card = healthCard(t, ann, failed.replyId);
  assert.ok(card, 'member-health does not auto-clear an unlinked failure when another plan closes');

  const res = await api<{ handed: string[]; skipped: unknown[] }>(t, 'POST', workPath(ann) + '/handoff', {
    attempts: [{ replyId: failed.replyId, turnId: failed.id }], to: bob.id,
  });
  assert.deepEqual(res.handed, [failed.replyId]);
  assert.deepEqual(res.skipped, []);

  const sent = t.messages.page(topic.id).find((m) => m.from.id === 'member-health' && m.to.includes(bob.id))!;
  assert.ok(sent);
  assert.doesNotMatch(sent.content, /未完成/);
  assert.match(sent.content, /执行前请先复查/);
  assert.match(sent.content, new RegExp(floor.id));
  assert.match(sent.content, new RegExp(`plans/${plan.id}`));
  assert.match(sent.content, /已做完/);
  assert.match(sent.content, new RegExp(`回执：\\[#${receipt.seq}\\]\\(#chat-${topic.id}/${receipt.id}\\)`));
  assert.match(sent.content, new RegExp(`最近可见回执：Pat \\[#${receipt.seq}\\]\\(#chat-${topic.id}/${receipt.id}\\)`));
  assert.match(sent.content, /已合入并热载验证通过/);
});

test('handoff distinguishes follow-up tasks without reliable association from floors with newer receipts', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await noProbes(t);
  const ann = save(t, 'Ann', 'codex', 'account');
  const lee = save(t, 'Lee', 'claude', 'provider');
  const pat = t.members.save({ name: 'Pat', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Follow-up floor states' });

  // An older closed plan on the floor must not be falsely attached to a brand-new follow-up task.
  const floor = t.messages.publish({ topicId: topic.id, from: owner, content: 'Long-running thread', threadable: true });
  const oldPlan = await api<Plan>(t, 'POST', '/api/topics/' + topic.id + '/plans', {
    title: 'Old finished work', message: floor.id,
  });
  await api(t, 'POST', '/api/plans/' + oldPlan.id + '/start', { topic: topic.id, member: pat.id });
  const oldReceipt = t.messages.publish({
    topicId: topic.id, from: { kind: 'member', id: pat.id }, replyTo: floor.id,
    content: 'Old work done',
  });
  await api(t, 'PATCH', '/api/plans/' + oldPlan.id, { state: 'done', where: oldReceipt.id });
  await new Promise((resolve) => setTimeout(resolve, 15));

  // New follow-up task with no newer receipt and no associated plan -> fallback wording with floor + task link.
  const followUp1 = t.a2a.send({
    topicId: topic.id, from: owner, replyTo: floor.id, content: 'New follow-up task one', targets: [ann.id],
  }).message;
  const fail1 = await failure(t, topic, ann);
  await api(t, 'POST', workPath(ann) + '/handoff', {
    attempts: [{ replyId: fail1.replyId, turnId: fail1.id }], to: pat.id,
  });
  const sent1 = t.messages.page(topic.id).find((m) => m.from.id === 'member-health' && m.to.includes(pat.id))!;
  assert.ok(sent1);
  assert.match(sent1.content, /请核对原楼，接手剩余工作/);
  assert.match(sent1.content, /执行前请先复查/);
  assert.doesNotMatch(sent1.content, /未完成/);
  assert.match(sent1.content, new RegExp(floor.id));
  assert.match(sent1.content, new RegExp(followUp1.id));
  assert.doesNotMatch(sent1.content, new RegExp(oldPlan.id));
  assert.doesNotMatch(sent1.content, new RegExp(oldReceipt.id));

  // Second follow-up task where a newer completed reply arrives in the floor before handoff.
  const followUp2 = t.a2a.send({
    topicId: topic.id, from: owner, replyTo: floor.id, content: 'New follow-up task two', targets: [lee.id],
  }).message;
  const fail2 = await failure(t, topic, lee);
  const latestReply = t.messages.publish({
    topicId: topic.id, from: { kind: 'member', id: pat.id }, replyTo: followUp2.id,
    content: '第二项跟进刚刚处理完毕。',
  });
  await api(t, 'POST', workPath(lee) + '/handoff', {
    attempts: [{ replyId: fail2.replyId, turnId: fail2.id }], to: bob.id,
  });
  const sent2 = t.messages.page(topic.id).find((m) => m.from.id === 'member-health' && m.to.includes(bob.id))!;
  assert.ok(sent2);
  assert.doesNotMatch(sent2.content, /未完成/);
  assert.match(sent2.content, new RegExp(floor.id));
  assert.match(sent2.content, new RegExp(followUp2.id));
  assert.match(sent2.content, new RegExp(`最近可见回执：Pat \\[#${latestReply.seq}\\]\\(#chat-${topic.id}/${latestReply.id}\\)`));
  assert.match(sent2.content, /第二项跟进刚刚处理完毕/);
});

test('pause handoff preserves waiting reason and verifiable plan state without asserting unfinished', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await noProbes(t);
  const ann = save(t, 'Ann', 'codex', 'account');
  const pat = t.members.save({ name: 'Pat', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Pause waiting plan' });
  t.config.set('settings', 'a2a.defaultMember', bob.id);
  const floor = say(t, topic, ann, { threadable: true });
  await failure(t, topic, ann);

  const plan = await api<Plan>(t, 'POST', '/api/topics/' + topic.id + '/plans', {
    title: 'Waiting review plan', message: floor.id, state: 'doing', at: topic.id,
  });
  await api(t, 'PATCH', '/api/plans/' + plan.id, {
    waiting: { on: pat.id, why: '等待 Pat 跨系列复核提交' },
  });

  const card = healthCard(t, ann)!;
  await api(t, 'POST', workPath(ann) + '/pause', actionBody(card, 0));
  const pauseMsg = t.messages.page(topic.id).find((m) => m.from.id === 'member-health' && m.content.includes('Ann 已暂停'))!;
  assert.ok(pauseMsg);
  assert.doesNotMatch(pauseMsg.content, /未完成/);
  assert.match(pauseMsg.content, /执行前请先复查/);
  assert.match(pauseMsg.content, new RegExp(`plans/${plan.id}`));
  assert.match(pauseMsg.content, /状态：在做/);
  assert.match(pauseMsg.content, /等 Pat：等待 Pat 跨系列复核提交/);
  assert.match(pauseMsg.content, /plan_set/);
});

test('public handoff never leaks restricted receipts, restricted plans, or restricted-topic receipts', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await noProbes(t);
  const ann = save(t, 'Ann', 'codex', 'account');
  const pat = t.members.save({ name: 'Pat', adapter: 'echo' });
  const outsider = t.members.save({ name: 'Outsider', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Public handoff visibility' });
  const privateTopic = t.topics.create({ title: 'Private topic' });
  t.topics.update(privateTopic.id, { members: [ann.id] });

  const floor = say(t, topic, ann, { threadable: true });
  const failed = await failure(t, topic, ann);

  // Restricted replies on the same public floor: one visible only to owner+ann, one visible only to owner+pat.
  const annSecretReply = t.messages.publish({
    topicId: topic.id, from: { kind: 'member', id: ann.id }, replyTo: floor.id,
    visibility: [owner.id, ann.id], content: 'SECRET_ANN_ONLY_RECEIPT',
  });
  const patSecretReply = t.messages.publish({
    topicId: topic.id, from: { kind: 'member', id: pat.id }, replyTo: floor.id,
    visibility: [owner.id, pat.id], content: 'SECRET_PAT_ONLY_RECEIPT',
  });

  // Publicly anchored plan closed with a receipt inside a restricted topic.
  const privateReceipt = t.messages.publish({
    topicId: privateTopic.id, from: owner, content: 'PRIVATE_TOPIC_RECEIPT',
  });
  const pubPlan = await api<Plan>(t, 'POST', '/api/topics/' + topic.id + '/plans', {
    title: 'Public plan private receipt', message: floor.id, state: 'doing', at: topic.id,
  });
  await api(t, 'PATCH', '/api/plans/' + pubPlan.id, { state: 'done', where: privateReceipt.id });

  // Restricted plan owned by a restricted topic (only Ann is a member) executing in this topic must not leak.
  const secretPlan = await api<Plan>(t, 'POST', '/api/topics/' + privateTopic.id + '/plans', {
    title: 'SECRET_RESTRICTED_PLAN_TITLE', message: privateReceipt.id,
  });
  await api(t, 'POST', '/api/plans/' + secretPlan.id + '/start', { topic: topic.id, member: ann.id });
  // Also attach a private waiting notice to verify the plan itself never leaks into the public handoff.
  await api(t, 'PATCH', '/api/plans/' + secretPlan.id, {
    waiting: { on: owner.id, why: 'SECRET_RESTRICTED_WAIT_REASON' }, where: privateReceipt.id,
  });

  await api(t, 'POST', workPath(ann) + '/handoff', {
    attempts: [{ replyId: failed.replyId, turnId: failed.id }], to: pat.id,
  });
  const sent = t.messages.forMember(outsider.id).page(topic.id).find((m) => m.from.id === 'member-health' && m.to.includes(pat.id))!;
  assert.ok(sent, 'public handoff is visible to everyone in the topic');
  assert.equal(sent.visibility, 'all');
  assert.match(sent.content, new RegExp(`plans/${pubPlan.id}`));
  assert.match(sent.content, /已做完/);
  assert.doesNotMatch(sent.content, new RegExp(privateReceipt.id));
  assert.doesNotMatch(sent.content, new RegExp(annSecretReply.id));
  assert.doesNotMatch(sent.content, /SECRET_ANN_ONLY_RECEIPT/);
  assert.doesNotMatch(sent.content, new RegExp(patSecretReply.id));
  assert.doesNotMatch(sent.content, /SECRET_PAT_ONLY_RECEIPT/);
  assert.doesNotMatch(sent.content, new RegExp(secretPlan.id));
  assert.doesNotMatch(sent.content, /SECRET_RESTRICTED_PLAN_TITLE/);
});

test('handoff renders English copy when host.lang is en', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  await noProbes(t);
  t.config.set('settings', 'host.lang', 'en');
  const ann = save(t, 'Ann', 'codex', 'account');
  const pat = t.members.save({ name: 'Pat', adapter: 'echo' });
  const topic = t.topics.create({ title: 'English handoff' });
  const floor = say(t, topic, ann, { threadable: true });
  const failed = await failure(t, topic, ann);

  await api(t, 'POST', workPath(ann) + '/handoff', {
    attempts: [{ replyId: failed.replyId, turnId: failed.id }], to: pat.id,
  });
  const sent = t.messages.page(topic.id).find((m) => m.from.id === 'member-health' && m.to.includes(pat.id))!;
  assert.ok(sent);
  assert.match(sent.content, /Please check the original floor and take over any remaining work/);
  assert.match(sent.content, new RegExp(floor.id));
  assert.doesNotMatch(sent.content, /[\u4e00-\u9fff]/);
});
