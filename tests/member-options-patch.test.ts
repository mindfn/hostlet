import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ConfigField } from '../src/core/config-schema.ts';
import type { Adapter, Card, Member } from '../src/core/types.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import { testHost, until } from './helpers.ts';

type Host = Awaited<ReturnType<typeof testHost>>;

async function hostletTool(host: Host, topicId: string, memberId: string) {
  const servers = (await host.host.runtime.serial('session.mcp', { topicId, member: host.members.get(memberId)! })).flat();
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

test('cold-start members.list, members.get, host.status and SSE echo confirmed public options without probing adapters and hide unconfirmed/secret/private keys', async (t) => {
  let adapterOptionsProbes = 0;
  let hookShouldFail = false;
  let dynamicPhase: 'initial' | 'discovered' = 'initial';

  const customAdapter: Adapter = {
    title: 'Sensitive Options Fixture',
    command: 'fixture-cli --serve',
    optionFields: [
      { key: 'model', label: '模型', kind: 'string', default: '' },
      { key: 'effort', label: '思考强度', kind: 'select', default: '' },
      { key: 'apiToken', label: '适配器密钥', kind: 'secret' },
      { key: 'internalFlag', label: '内部标记', kind: 'string', visibility: 'private' },
    ],
    async options() {
      adapterOptionsProbes++;
      const fields: ConfigField[] = [
        { key: 'model', label: '模型', kind: 'string', default: '' },
        { key: 'effort', label: '思考强度', kind: 'select', default: '' },
        { key: 'apiToken', label: '适配器密钥', kind: 'secret' },
        { key: 'internalFlag', label: '内部标记', kind: 'string', visibility: 'private' },
      ];
      if (dynamicPhase === 'discovered') {
        fields.push(
          { key: 'dynamicMode', label: '动态模式', kind: 'select', default: '' },
          { key: 'dynamicSecret', label: '动态密钥', kind: 'secret' },
        );
      }
      return fields;
    },
    applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
    open() { throw new Error('unused'); },
  };

  const extraPlugin: Plugin = {
    name: 'fixture-member-options-sensitivity',
    start(ctx) {
      ctx.implement('adapter', { name: 'sens-client', adapter: customAdapter });
      ctx.hook('member.options', (): ConfigField[] => {
        if (hookShouldFail) throw new Error('hook failed');
        return [
          { key: 'pluginPublic', label: '插件公开项', kind: 'string' },
          { key: 'pluginSecret', label: '插件密钥项', kind: 'secret' },
          { key: 'pluginPrivate', label: '插件私有项', kind: 'string', visibility: 'private' },
        ];
      });
    },
  };

  const host = await testHost(undefined, [extraPlugin]);
  t.after(() => host.close());

  // Built-in codex & agy cold start: effort/model/sandbox/serviceTier/thought_level/handoffAt are readable immediately without calling /options.
  const vela = host.members.save({
    name: 'Vela', handle: 'astra', adapter: 'codex',
    options: {
      model: 'gpt-5.4', effort: 'persistent', serviceTier: 'fast',
      sandbox: 'danger-full-access', handoffAt: 0.85, unknownExtra: 'hidden-until-declared',
    },
    env: { SECRET_ENV: 'env-plaintext-secret', ALPHA: '${vault.alpha}' },
  });
  const pollux = host.members.save({
    name: 'Pollux', handle: 'pollux', adapter: 'agy',
    options: { model: 'Gemini Neon (XHigh)', thought_level: 'high', handoffAt: 0 },
  });
  const clay = host.members.save({
    name: 'Clay', handle: 'claude', adapter: 'claude',
    options: { model: 'opus', effort: 'xhigh', permissionMode: 'auto' },
  });
  const sens = host.members.save({
    name: 'Sens', handle: 'sens', adapter: 'sens-client',
    options: {
      command: 'custom-cli', model: 'm-1', effort: 'high',
      apiToken: 'adapter-secret-value', internalFlag: 'adapter-private-value',
      pluginPublic: 'ok', pluginSecret: 'plugin-secret-value', pluginPrivate: 'plugin-private-value',
      dynamicMode: 'fast-dyn', dynamicSecret: 'dynamic-secret-value',
      undeclaredKey: 'should-stay-hidden',
    },
    env: { TOKEN: 'member-env-secret-value' },
  });

  const topic = host.topics.create({ title: 'Readback verification' });
  const tool = await hostletTool(host, topic.id, sens.id);

  // 1. Cold-start HTTP GET /api/members: non-sensitive options echoed, sensitive/private/undeclared hidden, env reduced to envKeys!
  const listHttp = await req(host, 'GET', '/api/members');
  assert.equal(listHttp.status, 200);
  const velaRow = listHttp.body.find((m: any) => m.id === vela.id);
  assert.deepEqual(velaRow.options, {
    model: 'gpt-5.4', effort: 'persistent', serviceTier: 'fast', sandbox: 'danger-full-access', handoffAt: 0.85,
  });
  assert.equal('env' in velaRow, false, 'GET /api/members must not return env values even for owner');
  assert.deepEqual(velaRow.envKeys, ['ALPHA', 'SECRET_ENV']);

  const polluxRow = listHttp.body.find((m: any) => m.id === pollux.id);
  assert.deepEqual(polluxRow.options, { model: 'Gemini Neon (XHigh)', thought_level: 'high', handoffAt: 0 });

  const clayRow = listHttp.body.find((m: any) => m.id === clay.id);
  assert.deepEqual(clayRow.options, { model: 'opus', effort: 'xhigh', permissionMode: 'auto' });

  const sensRow = listHttp.body.find((m: any) => m.id === sens.id);
  assert.deepEqual(sensRow.options, { command: 'custom-cli', model: 'm-1', effort: 'high', pluginPublic: 'ok' });
  assert.equal('env' in sensRow, false);
  assert.deepEqual(sensRow.envKeys, ['TOKEN']);
  assert.equal(adapterOptionsProbes, 0, 'read paths must never trigger external adapter.options() probes');

  // 2. Member host_invoke members.list text echoes non-sensitive options (including 0 / quoted spaces) and never leaks secrets or env values.
  const listText = await tool('host_invoke', { name: 'members.list' });
  assert.equal(listText.isError, false, listText.text);
  assert.match(listText.text, /@astra（Vela）· codex · model=gpt-5\.4, effort=persistent, serviceTier=fast, sandbox=danger-full-access, handoffAt=0\.85/);
  assert.match(listText.text, /@pollux（Pollux）· agy · model="Gemini Neon \(XHigh\)", thought_level=high, handoffAt=0/);
  assert.match(listText.text, /@sens（Sens）· sens-client · command=custom-cli, model=m-1, effort=high, pluginPublic=ok/);
  for (const leaked of ['adapter-secret-value', 'adapter-private-value', 'plugin-secret-value', 'plugin-private-value', 'dynamic-secret-value', 'member-env-secret-value', 'env-plaintext-secret', 'should-stay-hidden', 'hidden-until-declared']) {
    assert.ok(!listText.text.includes(leaked), `members.list leaked ${leaked}`);
  }

  // 3. members.get: owner HTTP gets unresolved env templates + filtered options; member gets envKeys only + filtered options!
  const ownerGetVela = await req(host, 'GET', `/api/members/${vela.id}`);
  assert.equal(ownerGetVela.status, 200);
  assert.deepEqual(ownerGetVela.body.options, velaRow.options);
  assert.deepEqual(ownerGetVela.body.env, { SECRET_ENV: 'env-plaintext-secret', ALPHA: '${vault.alpha}' });
  assert.equal('envKeys' in ownerGetVela.body, false);

  const ownerGetSens = await req(host, 'GET', `/api/members/${sens.id}`);
  assert.equal(ownerGetSens.status, 200);
  assert.deepEqual(ownerGetSens.body.options, { command: 'custom-cli', model: 'm-1', effort: 'high', pluginPublic: 'ok' });
  assert.deepEqual(ownerGetSens.body.env, { TOKEN: 'member-env-secret-value' });

  const memberGetVela = await tool('host_invoke', { name: 'members.get', args: { id: '@astra' } });
  assert.equal(memberGetVela.isError, false, memberGetVela.text);
  const memberVelaJson = JSON.parse(memberGetVela.text);
  assert.equal(memberVelaJson.id, '@astra');
  assert.deepEqual(memberVelaJson.options, velaRow.options);
  assert.equal('env' in memberVelaJson, false);
  assert.deepEqual(memberVelaJson.envKeys, ['ALPHA', 'SECRET_ENV']);

  // Unknown member: HTTP 404 vs member 400 (requireId).
  assert.equal((await req(host, 'GET', '/api/members/mem_missing')).status, 404);
  const memberMissing = await tool('host_invoke', { name: 'members.get', args: { id: 'mem_missing' } });
  assert.equal(memberMissing.isError, true);
  assert.match(memberMissing.text, /成员已经不在了/);

  // 4. host.status you.options uses the same sensitivity filter.
  const status = await tool('host_invoke', { name: 'host.status' });
  assert.equal(status.isError, false, status.text);
  const statusJson = JSON.parse(status.text);
  assert.deepEqual(statusJson.you.options, { command: 'custom-cli', model: 'm-1', effort: 'high', pluginPublic: 'ok' });

  // 5. Empty PATCH via POST /api/members still filters sensitive/private/undeclared options while internal service.get keeps raw storage.
  const emptySave = await req(host, 'POST', '/api/members', { id: sens.id });
  assert.equal(emptySave.status, 200);
  assert.deepEqual(emptySave.body.options, { command: 'custom-cli', model: 'm-1', effort: 'high', pluginPublic: 'ok' });
  assert.equal(host.members.get(sens.id)?.options.apiToken, 'adapter-secret-value', 'internal service retains raw stored options');

  // 6. Dynamic adapter.options() observation syncs SSE and reveals confirmed dynamic public field while keeping dynamic secret hidden; private field omitted from /options too.
  const pushed: any[] = [];
  const offPush = host.watchPush('members', (payload) => pushed.push(payload));
  t.after(offPush);
  dynamicPhase = 'discovered';
  const adapterForm = await req(host, 'GET', '/api/adapters/sens-client/options?fresh=1');
  assert.equal(adapterForm.status, 200);
  assert.equal(adapterForm.body.some((f: ConfigField) => f.key === 'internalFlag'), false, 'private adapter option stays out of form');
  assert.equal(adapterForm.body.some((f: ConfigField) => f.key === 'pluginPrivate'), false, 'private plugin option stays out of form');
  await until(() => pushed.some((p) => p.op === 'upsert' && p.items.some((m: any) => m.id === sens.id && m.options.dynamicMode === 'fast-dyn')), 'SSE sync after dynamic option discovery');
  const afterDynamic = await req(host, 'GET', `/api/members/${sens.id}`);
  assert.deepEqual(afterDynamic.body.options, {
    command: 'custom-cli', model: 'm-1', effort: 'high', pluginPublic: 'ok', dynamicMode: 'fast-dyn',
  });

  // 7. Failing member.options hook hides its unconfirmed keys (fail-closed) without crashing reads.
  hookShouldFail = true;
  const afterHookFail = await req(host, 'GET', `/api/members/${sens.id}`);
  assert.equal(afterHookFail.status, 200);
  assert.equal('pluginPublic' in afterHookFail.body.options, false, 'key from failing hook is unconfirmed and hidden');
  assert.equal('pluginSecret' in afterHookFail.body.options, false);
  assert.equal(afterHookFail.body.options.model, 'm-1', 'healthy adapter fields still present');
  hookShouldFail = false;

  // 8. Disabling/unloading adapter hides adapter-owned keys and syncs SSE; re-enabling restores them via SSE!
  pushed.length = 0;
  await host.host.runtime.disable('fixture-member-options-sensitivity');
  await until(() => pushed.some((p) => p.op === 'upsert' && p.items.some((m: any) => m.id === sens.id && Object.keys(m.options).length === 0)), 'SSE hides keys when adapter unloads');
  const whileUnloaded = await req(host, 'GET', `/api/members/${sens.id}`);
  assert.deepEqual(whileUnloaded.body.options, {});

  pushed.length = 0;
  await host.host.runtime.enable('fixture-member-options-sensitivity');
  await until(() => pushed.some((p) => p.op === 'upsert' && p.items.some((m: any) => m.id === sens.id && m.options.model === 'm-1')), 'SSE restores keys when adapter reloads');
});

test('members.save key-level patch, adapter-switch guard, and sensitive fill flow keep secrets out of cards, logs and receipts', async (t) => {
  const customAdapterA: Adapter = {
    title: 'Adapter A',
    optionFields: [
      { key: 'model', label: '模型', kind: 'string', default: '' },
      { key: 'effort', label: '思考强度', kind: 'select', default: '' },
      { key: 'sandbox', label: '沙箱', kind: 'select', default: '' },
      { key: 'apiToken', label: 'API 令牌', kind: 'secret' },
      { key: 'privateNote', label: '私有注释', kind: 'string', visibility: 'private' },
    ],
    applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
    open() { throw new Error('unused'); },
  };
  const customAdapterB: Adapter = {
    title: 'Adapter B',
    // Intentionally exposes a public field with the same key `apiToken` to verify adapter-switch guard prevents leaking old secret!
    optionFields: [
      { key: 'model', label: '模型', kind: 'string', default: '' },
      { key: 'apiToken', label: '公开标签', kind: 'string', default: '' },
    ],
    applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
    open() { throw new Error('unused'); },
  };
  const plugin: Plugin = {
    name: 'fixture-patch-adapters',
    start(ctx) {
      ctx.implement('adapter', { name: 'adapter-a', adapter: customAdapterA });
      ctx.implement('adapter', { name: 'adapter-b', adapter: customAdapterB });
    },
  };

  const host = await testHost(undefined, [plugin]);
  t.after(() => host.close());

  const actor = host.members.save({ name: 'Actor', handle: 'actor', adapter: 'echo' });
  const target = host.members.save({
    name: 'Target', handle: 'target', adapter: 'adapter-a',
    options: { model: 'm1', effort: 'high', sandbox: 'danger-full-access', apiToken: 'old-secret-token', privateNote: 'secret-private' },
    env: { KEEP_VAR: 'keep-val', DROP_VAR: 'drop-val' },
  });

  // 1. Key-level options PATCH on same adapter preserves untouched keys (including secret/private), supports single-key null & whole null.
  const patchedEffort = await req(host, 'POST', '/api/members', { id: target.id, options: { effort: 'persistent' } });
  assert.equal(patchedEffort.status, 200);
  assert.deepEqual(patchedEffort.body.options, { model: 'm1', effort: 'persistent', sandbox: 'danger-full-access' });
  assert.equal(host.members.get(target.id)?.options.apiToken, 'old-secret-token');
  assert.equal(host.members.get(target.id)?.options.privateNote, 'secret-private');

  const emptyOptPatch = await req(host, 'POST', '/api/members', { id: target.id, options: {} });
  assert.equal(emptyOptPatch.status, 200);
  assert.deepEqual(emptyOptPatch.body.options, { model: 'm1', effort: 'persistent', sandbox: 'danger-full-access' });

  const clearedOne = await req(host, 'POST', '/api/members', { id: target.id, options: { effort: null } });
  assert.equal(clearedOne.status, 200);
  assert.deepEqual(clearedOne.body.options, { model: 'm1', sandbox: 'danger-full-access' });
  assert.equal(Object.hasOwn(host.members.get(target.id)!.options, 'effort'), false);

  // Prototype keys rejected.
  const protoOpt = await fetch(`${host.host.url}/api/members`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: `{"id":${JSON.stringify(target.id)},"options":{"__proto__":{"polluted":true}}}`,
  });
  assert.equal(protoOpt.status, 400);
  assert.equal(({} as any).polluted, undefined);

  // 2. Adapter switch rejects omitting existing options or env (prevents old secret/private from becoming public or old env leaking).
  const switchOmitBoth = await req(host, 'POST', '/api/members', { id: target.id, adapter: 'adapter-b' });
  assert.equal(switchOmitBoth.status, 400);
  assert.match(switchOmitBoth.body.error, /options/);

  const switchOmitEnv = await req(host, 'POST', '/api/members', { id: target.id, adapter: 'adapter-b', options: { model: 'b1' } });
  assert.equal(switchOmitEnv.status, 400);
  assert.match(switchOmitEnv.body.error, /env/);

  // Explicit options + env: null succeeds and starts from empty baseline (old secret apiToken is gone!).
  const switched = await req(host, 'POST', '/api/members', { id: target.id, adapter: 'adapter-b', options: { model: 'b1' }, env: null });
  assert.equal(switched.status, 200);
  assert.deepEqual(switched.body.options, { model: 'b1' });
  assert.equal(host.members.get(target.id)?.options.apiToken, undefined);
  assert.equal(host.members.get(target.id)?.options.privateNote, undefined);
  assert.equal(host.members.get(target.id)?.env, undefined);

  // Switch back to adapter-a with fresh options & env for member approval card security checks.
  assert.equal((await req(host, 'POST', '/api/members', {
    id: target.id, adapter: 'adapter-a',
    options: { model: 'm2', sandbox: 'workspace-write', apiToken: 'tok-1', privateNote: 'priv-1' },
    env: { KEEP_VAR: 'keep-val', DROP_VAR: 'drop-val' },
  })).status, 200);

  const topic = host.topics.create({ title: 'Approval sensitivity check' });
  const tool = await hostletTool(host, topic.id, actor.id);

  // 3. Member direct fill of env values, secret options, or private options is BLOCKED BEFORE creating any approval card!
  const directEnv = await tool('host_invoke', {
    name: 'members.save', args: { id: '@target', env: { NEW_SECRET: 'direct-env-leak-123' } }, why: 'Try direct env',
  });
  assert.equal(directEnv.isError, true);
  assert.match(directEnv.text, /fill: \[\{ path: "\/env\/NEW_SECRET" \}\]/);

  const directSecretOpt = await tool('host_invoke', {
    name: 'members.save', args: { id: '@target', options: { apiToken: 'direct-opt-leak-456' } }, why: 'Try direct secret opt',
  });
  assert.equal(directSecretOpt.isError, true);
  assert.match(directSecretOpt.text, /fill: \[\{ path: "\/options\/apiToken" \}\]/);

  const directPrivateOpt = await tool('host_invoke', {
    name: 'members.save', args: { id: '@target', options: { privateNote: 'try-private' } }, why: 'Try private opt',
  });
  assert.equal(directPrivateOpt.isError, true);
  assert.match(directPrivateOpt.text, /私有选项/);

  assert.deepEqual(host.host.runtime.get('cards').pending({ topicId: topic.id }), [], 'blocked sensitive writes must never create a card');

  // 4. Member CAN explicitly delete env key and secret option with null, and CAN request owner `fill` for sensitive values!
  const asked = await tool('host_invoke', {
    name: 'members.save',
    args: { id: '@target', options: { effort: 'xhigh' }, env: { DROP_VAR: null } },
    fill: [
      { path: '/env/FILLED_SECRET', required: true },
      { path: '/options/apiToken', required: true },
    ],
    why: '删除旧变量并请机主填写新令牌',
  });
  assert.equal(asked.isError, false, asked.text);
  const [proposal] = host.host.runtime.get('cards').pending({ topicId: topic.id });
  assert.ok(proposal);
  const card = proposal.parts[0] as Card;
  const item = card.items![0]!;
  assert.deepEqual(item.inputs?.map((i) => [i.path, i.secret]), [
    ['/env/FILLED_SECRET', true],
    ['/options/apiToken', true],
  ]);
  assert.match(item.fields?.find((f) => f.label === '影响')?.value ?? '', /options\.effort="xhigh"/);
  assert.match(item.fields?.find((f) => f.label === '影响')?.value ?? '', /清空 env\.DROP_VAR/);

  // Owner fills secrets on the card and approves.
  const secretEnvVal = 'owner-filled-env-secret-999';
  const secretOptVal = 'owner-filled-opt-secret-888';
  const answered = await req(host, 'POST', `/api/cards/${proposal.id}/answer`, {
    rev: card.rev, approved: true,
    inputs: { [item.id]: { '/env/FILLED_SECRET': secretEnvVal, '/options/apiToken': secretOptVal } },
  });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  await until(() => (host.messages.stored(proposal.id)?.parts[0] as Card | undefined)?.outcome?.ok === true, 'filled members.save approval outcome');

  // Persisted storage has merged updates + kept existing fields.
  const stored = host.members.get(target.id)!;
  assert.deepEqual(stored.options, {
    model: 'm2', sandbox: 'workspace-write', effort: 'xhigh', apiToken: secretOptVal, privateNote: 'priv-1',
  });
  assert.deepEqual(stored.env, { KEEP_VAR: 'keep-val', FILLED_SECRET: secretEnvVal });

  // Entire card, channel.jsonl, members.list, members.get (member), and members.save return contain ZERO secret values!
  const settledCard = host.messages.stored(proposal.id)!;
  const channelLog = readFileSync(join(topic.dir, 'channel.jsonl'), 'utf8');
  const memberGetAfter = await tool('host_invoke', { name: 'members.get', args: { id: '@target' } });
  const directMemberSaveReturn = await host.host.runtime.get('entry').invoke(
    'members.save', { id: target.id }, { member: actor, topicId: topic.id, approved: 'owner', grant: null },
  ).catch(() => null);
  // Also check explicit empty PATCH return via approved member invoke with matching bind!
  const bindHash = (host.host.runtime.get('entry').prepare('members.save', { id: target.id }, { member: actor, topicId: topic.id })).binding;
  const memberEmptySaveReturn = await host.host.runtime.get('entry').invoke(
    'members.save', { id: target.id }, { member: actor, topicId: topic.id, approved: 'owner', grant: bindHash },
  ) as Member & { envKeys?: string[] };
  assert.equal('env' in memberEmptySaveReturn, false, 'member save return must omit env even on empty PATCH');
  assert.deepEqual(memberEmptySaveReturn.envKeys, ['FILLED_SECRET', 'KEEP_VAR']);
  assert.deepEqual(memberEmptySaveReturn.options, { model: 'm2', sandbox: 'workspace-write', effort: 'xhigh' });
  void directMemberSaveReturn;

  for (const surface of [JSON.stringify(settledCard), channelLog, memberGetAfter.text, JSON.stringify(memberEmptySaveReturn)]) {
    assert.ok(!surface.includes(secretEnvVal), 'secret env value leaked');
    assert.ok(!surface.includes(secretOptVal), 'secret option value leaked');
    assert.ok(!surface.includes('keep-val'), 'existing env value leaked');
    assert.ok(!surface.includes('priv-1'), 'private option leaked');
  }

  // 5. Member explicit deletion of secret option via null succeeds through approval.
  const delAsked = await tool('host_invoke', {
    name: 'members.save', args: { id: '@target', options: { apiToken: null } }, why: '清空令牌',
  });
  assert.equal(delAsked.isError, false, delAsked.text);
  const [delProposal] = host.host.runtime.get('cards').pending({ topicId: topic.id });
  assert.ok(delProposal);
  const delCard = delProposal.parts[0] as Card;
  assert.match(delCard.items![0]!.fields?.find((f) => f.label === '影响')?.value ?? '', /清空 options\.apiToken/);
  assert.equal((await req(host, 'POST', `/api/cards/${delProposal.id}/answer`, { rev: delCard.rev, approved: true })).status, 200);
  await until(() => (host.messages.stored(delProposal.id)?.parts[0] as Card | undefined)?.outcome?.ok === true, 'delete secret option approval');
  assert.equal(Object.hasOwn(host.members.get(target.id)!.options, 'apiToken'), false);
});

test('failing adapter.optionFields hides options on read and blocks member direct writes while still allowing null deletion', async (t) => {
  let throwDecl = true;
  const flakyAdapter: Adapter = {
    title: 'Flaky Decl Adapter',
    optionFields() {
      if (throwDecl) throw new Error('declaration broken');
      return [{ key: 'mode', label: '模式', kind: 'string' }];
    },
    applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
    open() { throw new Error('unused'); },
  };
  const host = await testHost(undefined, [{
    name: 'fixture-flaky-option-fields',
    start(ctx) { ctx.implement('adapter', { name: 'flaky', adapter: flakyAdapter }); },
  }]);
  t.after(() => host.close());

  const actor = host.members.save({ name: 'Actor', handle: 'actor', adapter: 'echo' });
  const target = host.members.save({ name: 'Flaky', handle: 'flaky', adapter: 'flaky', options: { mode: 'fast', handoffAt: 0.8 } });
  const topic = host.topics.create({ title: 'Flaky decl check' });
  const tool = await hostletTool(host, topic.id, actor.id);

  // While optionFields() throws, reads hide all options (fail-closed) and member direct writes are rejected before creating a card.
  const whileBroken = await req(host, 'GET', `/api/members/${target.id}`);
  assert.equal(whileBroken.status, 200);
  assert.deepEqual(whileBroken.body.options, {});

  const blocked = await tool('host_invoke', {
    name: 'members.save', args: { id: '@flaky', options: { mode: 'slow' } }, why: 'Try write while decl broken',
  });
  assert.equal(blocked.isError, true);
  assert.match(blocked.text, /字段声明当前不可用/);
  assert.equal(host.host.runtime.get('cards').pending({ topicId: topic.id }).length, 0);

  // Explicit null deletion is still allowed through approval.
  const delReq = await tool('host_invoke', {
    name: 'members.save', args: { id: '@flaky', options: { mode: null } }, why: 'Clear mode',
  });
  assert.equal(delReq.isError, false, delReq.text);
  const [delProposal] = host.host.runtime.get('cards').pending({ topicId: topic.id });
  assert.ok(delProposal);
  const delCard = delProposal.parts[0] as Card;
  assert.equal((await req(host, 'POST', `/api/cards/${delProposal.id}/answer`, { rev: delCard.rev, approved: true })).status, 200);
  await until(() => (host.messages.stored(delProposal.id)?.parts[0] as Card | undefined)?.outcome?.ok === true, 'flaky null delete approved');
  assert.equal(Object.hasOwn(host.members.get(target.id)!.options, 'mode'), false);

  // Once optionFields() recovers, confirmed fields surface immediately.
  throwDecl = false;
  host.members.save({ id: target.id, options: { mode: 'recovered' } });
  const afterRecover = await req(host, 'GET', `/api/members/${target.id}`);
  assert.deepEqual(afterRecover.body.options, { mode: 'recovered', handoffAt: 0.8 });
});

test('member direct write validation stays fail-closed for unconfirmed dynamic options before and after opening adapter options', async (t) => {
  const plugin: Plugin = {
    name: 'fixture-dynamic-secret-consistency',
    start(ctx) {
      ctx.implement('adapter', {
        name: 'dyn-secret',
        adapter: {
          title: 'Dynamic Secret Adapter',
          optionFields: [{ key: 'mode', label: '模式', kind: 'string' }],
          async options() {
            return [{ key: 'opaqueSetting', label: '不透明密钥', kind: 'secret' }];
          },
          applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
          open() { throw new Error('unused'); },
        },
      });
    },
  };
  const host = await testHost(undefined, [plugin]);
  t.after(() => host.close());

  const actor = host.members.save({ name: 'Actor', handle: 'actor', adapter: 'echo' });
  const target = host.members.save({ name: 'Target', handle: 'target', adapter: 'dyn-secret', options: { mode: 'auto', opaqueSetting: 'stored-secret' } });
  const topic = host.topics.create({ title: 'Classification consistency' });
  const entry = host.host.runtime.get('entry');
  const tryPrepare = (options: Record<string, unknown>) => {
    try {
      entry.prepare('members.save', { id: target.id, options }, { member: actor, topicId: topic.id });
      return 'accepted' as const;
    } catch (error: any) {
      return error.status ?? error.message;
    }
  };

  assert.equal(tryPrepare({ mode: 'fast' }), 'accepted');
  assert.equal(tryPrepare({ opaqueSetting: 'secret-val' }), 403, 'unconfirmed dynamic option blocked before adapter_options');
  assert.equal(tryPrepare({ opaqueSetting: null }), 'accepted', 'explicit null delete stays allowed before adapter_options');

  await entry.invoke('members.adapter_options', { name: 'dyn-secret' });
  assert.equal(tryPrepare({ opaqueSetting: 'secret-val' }), 403, 'dynamic secret option stays blocked after adapter_options');

  // After adapter_options confirms kind=secret, owner fill flow works cleanly without leaking the secret.
  const tool = await hostletTool(host, topic.id, actor.id);
  const asked = await tool('host_invoke', {
    name: 'members.save',
    args: { id: target.id, options: {} },
    fill: [{ path: '/options/opaqueSetting', required: true }],
    why: 'Fill dynamic secret',
  });
  assert.equal(asked.isError, false, asked.text);
  const [proposal] = host.host.runtime.get('cards').pending({ topicId: topic.id });
  assert.ok(proposal);
  const card = proposal.parts[0] as Card;
  const item = card.items![0]!;
  const answered = await req(host, 'POST', `/api/cards/${proposal.id}/answer`, {
    rev: card.rev, approved: true,
    inputs: { [item.id]: { '/options/opaqueSetting': 'fresh-dynamic-secret' } },
  });
  assert.equal(answered.status, 200);
  await until(() => (host.messages.stored(proposal.id)?.parts[0] as Card | undefined)?.outcome?.ok === true, 'dynamic secret fill outcome');
  assert.equal(host.members.get(target.id)?.options.opaqueSetting, 'fresh-dynamic-secret');
  assert.equal(JSON.stringify(host.messages.stored(proposal.id)).includes('fresh-dynamic-secret'), false);
});

test('fresh adapter.options refreshes replace retired dynamic keys, handle empty results, ignore stale probes and sync SSE', async (t) => {
  let phase: 'mode' | 'output' | 'empty' = 'mode';
  let staleRelease: (() => void) | undefined;
  let calls = 0;

  const plugin: Plugin = {
    name: 'fixture-dynamic-refresh',
    start(ctx) {
      ctx.implement('adapter', {
        name: 'modes-adapter',
        adapter: {
          title: 'Modes Adapter',
          optionFields: [{ key: 'model', label: '模型', kind: 'string' }],
          async options() {
            calls++;
            if (calls === 2) {
              // Stale slower probe returning retired `mode` that will finish after call 3 (`output`).
              await new Promise<void>((resolve) => { staleRelease = resolve; });
              return [{ key: 'mode', label: 'Mode', kind: 'string' }];
            }
            if (phase === 'mode') {
              return [{
                key: 'mode', label: 'Mode', kind: 'select',
                options: Array.from({ length: 50 }, (_, i) => ({ value: `v${i}`, label: `Option ${i}` })),
              }];
            }
            if (phase === 'output') return [{ key: 'output', label: 'Output', kind: 'string' }];
            return [];
          },
          applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
          open() { throw new Error('unused'); },
        },
      });
    },
  };

  const host = await testHost(undefined, [plugin]);
  t.after(() => host.close());

  const target = host.members.save({
    name: 'Modes', handle: 'modes', adapter: 'modes-adapter',
    options: { model: 'm1', mode: 'auto', output: 'long' },
  });
  const entry = host.host.runtime.get('entry');
  const read = async () => (await entry.invoke('members.get', { id: target.id }) as Member).options;
  const pushed: any[] = [];
  const off = host.watchPush('members', (payload) => pushed.push(payload));
  t.after(off);

  // Cold start: only local optionFields (`model`).
  assert.deepEqual(await read(), { model: 'm1' });

  // First refresh exposes `mode` and syncs SSE.
  await entry.invoke('members.adapter_options', { name: 'modes-adapter', fresh: '1' });
  assert.deepEqual(await read(), { model: 'm1', mode: 'auto' });
  await until(() => pushed.some((p) => p.op === 'upsert' && p.items.some((m: any) => m.id === target.id && m.options.mode === 'auto')), 'SSE reflects mode');

  // Cache hit does not accumulate or re-emit redundant SSE.
  pushed.length = 0;
  await entry.invoke('members.adapter_options', { name: 'modes-adapter' });
  assert.equal(calls, 1, 'cached read did not re-probe');
  assert.equal(pushed.length, 0, 'cache hit did not emit redundant SSE');

  // Start slower probe (call 2, stale `mode`), then start newer fresh probe (call 3, `output`).
  const stalePromise = entry.invoke('members.adapter_options', { name: 'modes-adapter', fresh: '1' });
  await until(() => typeof staleRelease === 'function', 'stale probe entered');
  phase = 'output';
  await entry.invoke('members.adapter_options', { name: 'modes-adapter', fresh: '1' });
  assert.deepEqual(await read(), { model: 'm1', output: 'long' }, 'retired mode removed and replaced by output');
  await until(() => pushed.some((p) => p.op === 'upsert' && p.items.some((m: any) => m.id === target.id && m.options.output === 'long' && !('mode' in m.options))), 'SSE retires mode and adds output');

  // Releasing the stale probe afterwards must NOT bring back retired `mode`.
  pushed.length = 0;
  staleRelease!();
  await stalePromise;
  assert.deepEqual(await read(), { model: 'm1', output: 'long' }, 'stale response cannot resurrect retired key');
  assert.equal(pushed.length, 0, 'stale response does not emit SSE');

  // Empty refresh clears dynamic keys while preserving local optionFields (`model`) and syncs SSE.
  phase = 'empty';
  await entry.invoke('members.adapter_options', { name: 'modes-adapter', fresh: '1' });
  assert.deepEqual(await read(), { model: 'm1' }, 'empty refresh clears retired dynamic keys');
  await until(() => pushed.some((p) => p.op === 'upsert' && p.items.some((m: any) => m.id === target.id && !('output' in m.options) && m.options.model === 'm1')), 'SSE clears retired dynamic key on empty refresh');
});

test('dynamic adapter options stay scoped to member account, respect cache TTL, validate key switches and invalidate on key.changed', async (t) => {
  const catalog = new Map<string, string[]>([['acct_a', ['mode']], ['acct_b', ['mode']]]);
  const adapterName = 'scoped-modes';
  const plugin: Plugin = {
    name: 'fixture-scoped-account-modes',
    start(ctx) {
      ctx.hook('key.resolve', ({ id }) => {
        if (catalog.has(id)) return { adapter: adapterName, env: { ACCOUNT: id } };
        return undefined;
      });
      ctx.implement('adapter', {
        name: adapterName,
        adapter: {
          title: 'Scoped Modes',
          account: { env: (dir) => ({ ACCOUNT: dir }), methods: [{ id: 'login', name: 'Login', login: ['true'] }] },
          optionFields: [{ key: 'model', label: '模型', kind: 'string' }],
          async options(_fresh, _key, env) {
            return (catalog.get(env?.ACCOUNT ?? '') ?? []).map((key) => ({ key, label: key, kind: 'string' as const }));
          },
          applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
          open() { throw new Error('unused'); },
        },
      });
    },
  };

  const host = await testHost(undefined, [plugin]);
  t.after(() => host.close());

  const entry = host.host.runtime.get('entry');
  const memberA = host.members.save({ name: 'A', handle: 'acct-a', key: 'acct_a', adapter: adapterName, options: { model: 'base', mode: 'short' } });
  const memberB = host.members.save({ name: 'B', handle: 'acct-b', key: 'acct_b', adapter: adapterName, options: { model: 'base', mode: 'short' } });
  const actor = host.members.save({ name: 'Actor', handle: 'actor', adapter: 'echo' });
  const topicId = host.topics.create({ title: 'Scoped dynamic options' }).id;

  const readOpts = async (id: string) => (await entry.invoke('members.get', { id }) as Member).options;
  const tryPrepare = (args: Record<string, unknown>) => {
    try {
      entry.prepare('members.save', args, { member: actor, topicId });
      return 'ready' as const;
    } catch (error: any) {
      return error.status ?? error.message;
    }
  };
  const pushed: any[] = [];
  const off = host.watchPush('members', (payload) => pushed.push(payload));
  t.after(off);

  // 1. Before any refresh, neither account permits direct write or readback of dynamic `mode`.
  assert.deepEqual(await readOpts(memberA.id), { model: 'base' });
  assert.deepEqual(await readOpts(memberB.id), { model: 'base' });
  assert.equal(tryPrepare({ id: memberA.id, options: { mode: 'long' } }), 403);
  assert.equal(tryPrepare({ id: memberB.id, options: { mode: 'long' } }), 403);

  // 2. Refreshing ONLY account B permits readback & direct write ONLY for B, and for a PATCH switching A -> B (not B -> A or B -> null).
  await entry.invoke('members.adapter_options', { name: adapterName, key: 'acct_b', fresh: '1' });
  assert.deepEqual(await readOpts(memberA.id), { model: 'base' });
  assert.deepEqual(await readOpts(memberB.id), { model: 'base', mode: 'short' });
  assert.equal(tryPrepare({ id: memberA.id, options: { mode: 'long' } }), 403);
  assert.equal(tryPrepare({ id: memberB.id, options: { mode: 'long' } }), 'ready');
  assert.equal(tryPrepare({ id: memberA.id, key: 'acct_b', options: { mode: 'long' } }), 'ready', 'PATCH switching to confirmed account B is allowed');
  assert.equal(tryPrepare({ id: memberB.id, key: 'acct_a', options: { mode: 'long' } }), 403, 'PATCH switching to unconfirmed account A is blocked');
  assert.equal(tryPrepare({ id: memberB.id, key: null, options: { mode: 'long' } }), 403, 'PATCH clearing key to unconfirmed default is blocked');

  // 3. Refreshing A enables A; retiring mode on A clears A (including SSE) while keeping B intact.
  await entry.invoke('members.adapter_options', { name: adapterName, key: 'acct_a', fresh: '1' });
  assert.deepEqual(await readOpts(memberA.id), { model: 'base', mode: 'short' });
  pushed.length = 0;
  catalog.set('acct_a', []);
  await entry.invoke('members.adapter_options', { name: adapterName, key: 'acct_a', fresh: '1' });
  assert.deepEqual(await readOpts(memberA.id), { model: 'base' });
  assert.deepEqual(await readOpts(memberB.id), { model: 'base', mode: 'short' });
  await until(() => pushed.some((p) => p.op === 'upsert' && p.items.some((m: any) => m.id === memberA.id && !('mode' in m.options))), 'SSE removes retired mode for account A only');

  // 4. key.changed invalidates that account's cached observation immediately (readback, prepare & SSE).
  pushed.length = 0;
  host.host.runtime.emit('key.changed', { id: 'acct_b' });
  assert.deepEqual(await readOpts(memberB.id), { model: 'base' });
  assert.equal(tryPrepare({ id: memberB.id, options: { mode: 'long' } }), 403);
  await until(() => pushed.some((p) => p.op === 'upsert' && p.items.some((m: any) => m.id === memberB.id && !('mode' in m.options))), 'SSE clears mode on key.changed');

  // 5. Dynamic observation expires after the 600s cache TTL for both readback and prepare without needing a new probe.
  await entry.invoke('members.adapter_options', { name: adapterName, key: 'acct_b', fresh: '1' });
  assert.deepEqual(await readOpts(memberB.id), { model: 'base', mode: 'short' });
  assert.equal(tryPrepare({ id: memberB.id, options: { mode: 'long' } }), 'ready');
  const future = Date.now() + 601_000;
  const stub = t.mock.method(Date, 'now', () => future);
  try {
    assert.deepEqual(await readOpts(memberB.id), { model: 'base' });
    assert.equal(tryPrepare({ id: memberB.id, options: { mode: 'long' } }), 403);
  } finally {
    stub.mock.restore();
  }
});
