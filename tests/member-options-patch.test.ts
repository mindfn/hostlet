import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Adapter, Member } from '../src/core/types.ts';
import type { Card } from '../src/sdk/contracts.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import { runSessionMcp, testHost, until } from './helpers.ts';

type Host = Awaited<ReturnType<typeof testHost>>;

async function hostletTool(host: Host, topicId: string, memberId: string) {
  const servers = await runSessionMcp(host.host.runtime, { topicId, member: host.members.get(memberId)! });
  const { url, headers } = servers.find((s) => s.name === 'hostlet')!;
  return async (name: string, args: unknown = {}) => {
    const res = await fetch(url!, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const { result } = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
    return { text: result.content[0]!.text, isError: result.isError === true };
  };
}

async function req(host: Host, method: string, path: string, body?: object) {
  const res = await fetch(`${host.host.url}${path}`, body === undefined
    ? { method }
    : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
}

test('members.list, members.get, host.status, SSE and save receipts echo stored options and reduce env to envKeys without probing adapters', async (t) => {
  let adapterOptionsProbes = 0;
  const customAdapter: Adapter = {
    title: 'Options Fixture',
    command: 'fixture-cli --serve',
    async options() {
      adapterOptionsProbes++;
      return [{ key: 'model', label: '模型', kind: 'string', default: '' }];
    },
    applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
    open() { throw new Error('unused'); },
  };
  const plugin: Plugin = {
    name: 'fixture-member-options-echo',
    start(ctx) { ctx.implement('adapter', { name: 'opts-client', adapter: customAdapter }); },
  };
  const host = await testHost(undefined, [plugin]);
  t.after(() => host.close());

  const stored = { command: 'custom-cli', model: 'm-1', effort: 'high', handoffAt: 0, label: 'two words', extension: { nested: true } };
  const vela = host.members.save({
    name: 'Vela', handle: 'astra', adapter: 'codex',
    options: { model: 'gpt-5.4', sandbox: 'danger-full-access', handoffAt: 0.85 },
    env: { SECRET_ENV: 'env-plaintext-secret', ALPHA: '${vault.alpha}' },
  });
  const opts = host.members.save({ name: 'Opts', handle: 'opts', adapter: 'opts-client', options: stored, env: { TOKEN: 'member-env-secret-value' } });
  const topic = host.topics.create({ title: 'Readback verification' });
  const tool = await hostletTool(host, topic.id, opts.id);
  const pushed: any[] = [];
  t.after(host.watchPush('members', (payload) => pushed.push(payload)));

  // The list, HTTP and member alike, echoes options as stored, including keys the host does not know; env is envKeys only.
  const list = await req(host, 'GET', '/api/members');
  assert.equal(list.status, 200);
  const optsRow = list.body.find((m: any) => m.id === opts.id);
  assert.deepEqual(optsRow.options, stored);
  assert.equal('env' in optsRow, false, 'GET /api/members never returns env values');
  assert.deepEqual(optsRow.envKeys, ['TOKEN']);
  const velaRow = list.body.find((m: any) => m.id === vela.id);
  assert.deepEqual(velaRow.options, { model: 'gpt-5.4', sandbox: 'danger-full-access', handoffAt: 0.85 });
  assert.deepEqual(velaRow.envKeys, ['ALPHA', 'SECRET_ENV']);

  const listText = await tool('host_invoke', { name: 'members.list' });
  assert.equal(listText.isError, false, listText.text);
  assert.match(listText.text, /@opts（Opts）· opts-client · command=custom-cli, model=m-1, effort=high, handoffAt=0, label="two words", extension=\{"nested":true\}/);
  for (const leaked of ['member-env-secret-value', 'env-plaintext-secret']) assert.ok(!listText.text.includes(leaked), `members.list leaked ${leaked}`);

  // members.get: the owner reads unresolved env templates for editing, a member reads envKeys only.
  const ownerGet = await req(host, 'GET', `/api/members/${vela.id}`);
  assert.equal(ownerGet.status, 200);
  assert.deepEqual(ownerGet.body.options, velaRow.options);
  assert.deepEqual(ownerGet.body.env, { SECRET_ENV: 'env-plaintext-secret', ALPHA: '${vault.alpha}' });
  assert.equal('envKeys' in ownerGet.body, false);
  const memberGet = await tool('host_invoke', { name: 'members.get', args: { id: '@astra' } });
  assert.equal(memberGet.isError, false, memberGet.text);
  const memberVela = JSON.parse(memberGet.text);
  assert.deepEqual(memberVela.options, velaRow.options);
  assert.equal('env' in memberVela, false);
  assert.deepEqual(memberVela.envKeys, ['ALPHA', 'SECRET_ENV']);
  assert.equal((await req(host, 'GET', '/api/members/mem_missing')).status, 404);
  const memberMissing = await tool('host_invoke', { name: 'members.get', args: { id: 'mem_missing' } });
  assert.equal(memberMissing.isError, true);
  assert.match(memberMissing.text, /成员已经不在了/);

  // host.status shows a member its own stored options.
  const status = await tool('host_invoke', { name: 'host.status' });
  assert.equal(status.isError, false, status.text);
  assert.deepEqual(JSON.parse(status.text).you.options, stored);

  // An empty PATCH returns the record unchanged; the owner's receipt carries env templates.
  const emptySave = await req(host, 'POST', '/api/members', { id: opts.id });
  assert.equal(emptySave.status, 200);
  assert.deepEqual(emptySave.body.options, stored);
  assert.deepEqual(emptySave.body.env, { TOKEN: 'member-env-secret-value' });

  // A change is pushed as its row, in the shape of the list.
  assert.equal((await req(host, 'POST', '/api/members', { id: opts.id, options: { effort: 'low' } })).status, 200);
  await until(() => pushed.some((p) => p.op === 'upsert' && p.items.some((m: any) => m.id === opts.id && m.options.effort === 'low' && !('env' in m) && m.envKeys?.[0] === 'TOKEN')), 'members push after an options change');
  assert.equal(adapterOptionsProbes, 0, 'reading members never asks the adapter for its options');
});

test('members.save key-level patch, adapter-switch guard and env fill flow keep env values out of cards, logs and receipts', async (t) => {
  const neutral = (title: string): Adapter => ({
    title, applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
    open() { throw new Error('unused'); },
  });
  const plugin: Plugin = {
    name: 'fixture-patch-adapters',
    start(ctx) {
      ctx.implement('adapter', { name: 'adapter-a', adapter: neutral('Adapter A') });
      ctx.implement('adapter', { name: 'adapter-b', adapter: neutral('Adapter B') });
    },
  };
  const host = await testHost(undefined, [plugin]);
  t.after(() => host.close());

  const actor = host.members.save({ name: 'Actor', handle: 'actor', adapter: 'echo' });
  const target = host.members.save({
    name: 'Target', handle: 'target', adapter: 'adapter-a',
    options: { model: 'm1', effort: 'high', sandbox: 'danger-full-access' },
    env: { KEEP_VAR: 'keep-val', DROP_VAR: 'drop-val' },
  });

  // 1. Same-adapter options merge key by key: omitted keys stay, {} is a no-op, a null key is removed.
  const patchedEffort = await req(host, 'POST', '/api/members', { id: target.id, options: { effort: 'persistent' } });
  assert.equal(patchedEffort.status, 200);
  assert.deepEqual(patchedEffort.body.options, { model: 'm1', effort: 'persistent', sandbox: 'danger-full-access' });
  const emptyOptPatch = await req(host, 'POST', '/api/members', { id: target.id, options: {} });
  assert.equal(emptyOptPatch.status, 200);
  assert.deepEqual(emptyOptPatch.body.options, { model: 'm1', effort: 'persistent', sandbox: 'danger-full-access' });
  const clearedOne = await req(host, 'POST', '/api/members', { id: target.id, options: { effort: null } });
  assert.equal(clearedOne.status, 200);
  assert.deepEqual(clearedOne.body.options, { model: 'm1', sandbox: 'danger-full-access' });
  assert.equal(Object.hasOwn(host.members.get(target.id)!.options, 'effort'), false);

  const protoOpt = await fetch(`${host.host.url}/api/members`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: `{"id":${JSON.stringify(target.id)},"options":{"__proto__":{"polluted":true}}}`,
  });
  assert.equal(protoOpt.status, 400);
  assert.equal(({} as any).polluted, undefined);

  // 2. Switching adapters with existing options or env must say what they become, and starts from empty.
  const switchOmitBoth = await req(host, 'POST', '/api/members', { id: target.id, adapter: 'adapter-b' });
  assert.equal(switchOmitBoth.status, 400);
  assert.match(switchOmitBoth.body.error, /options/);
  const switchOmitEnv = await req(host, 'POST', '/api/members', { id: target.id, adapter: 'adapter-b', options: { model: 'b1' } });
  assert.equal(switchOmitEnv.status, 400);
  assert.match(switchOmitEnv.body.error, /env/);
  const switched = await req(host, 'POST', '/api/members', { id: target.id, adapter: 'adapter-b', options: { model: 'b1' }, env: null });
  assert.equal(switched.status, 200);
  assert.deepEqual(switched.body.options, { model: 'b1' });
  assert.equal(host.members.get(target.id)?.env, undefined);
  assert.equal((await req(host, 'POST', '/api/members', {
    id: target.id, adapter: 'adapter-a',
    options: { model: 'm2', sandbox: 'workspace-write' },
    env: { KEEP_VAR: 'keep-val', DROP_VAR: 'drop-val' },
  })).status, 200);

  const topic = host.topics.create({ title: 'Approval check' });
  const tool = await hostletTool(host, topic.id, actor.id);

  // 3. A member cannot write an env value directly: no card is created and the error names the fill path.
  const directEnv = await tool('host_invoke', {
    name: 'members.save', args: { id: '@target', env: { NEW_SECRET: 'direct-env-leak-123' } }, why: 'Try direct env',
  });
  assert.equal(directEnv.isError, true);
  assert.match(directEnv.text, /fill: \[\{ path: "\/env\/NEW_SECRET" \}\]/);
  assert.deepEqual(host.host.runtime.get('cards').pending({ topicId: topic.id }), [], 'a blocked env write never creates a card');
  // Options are not secrets: they cannot be requested through fill.
  const optionFill = await tool('host_invoke', {
    name: 'members.save', args: { id: '@target' }, fill: [{ path: '/options/model' }], why: 'Try option fill',
  });
  assert.equal(optionFill.isError, true);
  assert.deepEqual(host.host.runtime.get('cards').pending({ topicId: topic.id }), []);

  // 4. A member sets options directly and deletes env with null; the owner fills a new env value on the card.
  const asked = await tool('host_invoke', {
    name: 'members.save',
    args: { id: '@target', options: { effort: 'xhigh', extension: 'opaque' }, env: { DROP_VAR: null } },
    fill: [{ path: '/env/FILLED_SECRET', required: true }],
    why: '调高思考强度，删除旧变量并请机主填写新变量',
  });
  assert.equal(asked.isError, false, asked.text);
  const [proposal] = host.host.runtime.get('cards').pending({ topicId: topic.id });
  assert.ok(proposal);
  const card = proposal.parts[0] as Card;
  const item = card.items![0]!;
  assert.deepEqual(item.inputs?.map((i) => [i.path, i.secret]), [['/env/FILLED_SECRET', true]]);
  const impact = item.fields?.find((f) => f.label === '影响')?.value ?? '';
  assert.match(impact, /options\.effort="xhigh"/);
  assert.match(impact, /options\.extension="opaque"/);
  assert.match(impact, /清空 env\.DROP_VAR/);

  const secretEnvVal = 'owner-filled-env-secret-999';
  const answered = await req(host, 'POST', `/api/cards/${proposal.id}/answer`, {
    rev: card.rev, approved: true, inputs: { [item.id]: { '/env/FILLED_SECRET': secretEnvVal } },
  });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  await until(() => (host.messages.stored(proposal.id)?.parts[0] as Card | undefined)?.outcome?.ok === true, 'filled members.save approval outcome');
  const saved = host.members.get(target.id)!;
  assert.deepEqual(saved.options, { model: 'm2', sandbox: 'workspace-write', effort: 'xhigh', extension: 'opaque' });
  assert.deepEqual(saved.env, { KEEP_VAR: 'keep-val', FILLED_SECRET: secretEnvVal });

  // The card, the channel log, members.get and a member's save receipt carry env keys, never env values.
  const bindHash = host.host.runtime.get('entry').prepare('members.save', { id: target.id }, { member: actor, topicId: topic.id }).binding;
  const memberSaveReturn = await host.host.runtime.get('entry').invoke(
    'members.save', { id: target.id }, { member: actor, topicId: topic.id, approved: 'owner', grant: bindHash },
  ) as Member & { envKeys?: string[] };
  assert.equal('env' in memberSaveReturn, false, 'a member save receipt omits env');
  assert.deepEqual(memberSaveReturn.envKeys, ['FILLED_SECRET', 'KEEP_VAR']);
  assert.deepEqual(memberSaveReturn.options, saved.options);
  const memberGetAfter = await tool('host_invoke', { name: 'members.get', args: { id: '@target' } });
  const channelLog = readFileSync(join(topic.dir, 'channel.jsonl'), 'utf8');
  for (const surface of [JSON.stringify(host.messages.stored(proposal.id)), channelLog, memberGetAfter.text, JSON.stringify(memberSaveReturn)]) {
    assert.ok(!surface.includes(secretEnvVal), 'filled env value leaked');
    assert.ok(!surface.includes('keep-val'), 'existing env value leaked');
  }
});
