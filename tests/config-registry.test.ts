import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { configOwnership } from '../src/core/config.ts';
import { validateBatchEffective } from '../src/core/config-schema.ts';
import type { ConfigField } from '../src/core/config-schema.ts';
import { testDirectory, testHost, until } from './helpers.ts';

const json = (method: string, body: unknown) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const installBody = (path: string) => json('POST', { source: { kind: 'local-directory', path } });

function packageSource(id: string, yaml: string, code: string): string {
  const dir = testDirectory(`config-package-${id}-`);
  writeFileSync(join(dir, 'plugin.yaml'), `pluginId: ${id}\n${yaml}`);
  writeFileSync(join(dir, 'index.mjs'), code);
  return dir;
}

async function install(t: Awaited<ReturnType<typeof testHost>>, source: string) {
  const response = await fetch(`${t.host.url}/api/plugins/install`, installBody(source));
  assert.equal(response.status, 200, await response.text());
}

async function putConfig(t: Awaited<ReturnType<typeof testHost>>, scope: string, updates: Record<string, unknown>) {
  return fetch(`${t.host.url}/api/config`, json('PUT', { scope, updates }));
}

for (const failure of ['start', 'error', 'missed'] as const) {
  test(`settings edits reach the cached owner when the directory watch fails (${failure})`, async (ctx) => {
    const home = testDirectory('settings-watch-'), file = join(home, 'settings.json');
    const watcher = Object.assign(new EventEmitter(), { close: ctx.mock.fn() });
    const error = Object.assign(new Error('EMFILE: too many open files, watch'), { code: 'EMFILE' });
    const watch = fs.watch;
    ctx.mock.method(fs, 'watch', (...args: Parameters<typeof fs.watch>) => {
      if (args[0] !== home) return watch(...args);
      if (failure === 'start') throw error;
      return watcher.on('change', args.at(-1) as fs.WatchListener<string>);
    });
    syncBuiltinESMExports();
    ctx.after(() => { ctx.mock.restoreAll(); syncBuiltinESMExports(); });
    ctx.mock.timers.enable({ apis: ['setInterval'] });
    const t = await testHost(home);
    ctx.after(() => t.close());
    t.members.setOwner({ name: 'Ada', handle: 'ada' });
    const saved = readFileSync(file, 'utf8');
    assert.equal(t.members.owner().name, 'Ada');
    if (failure === 'error') watcher.emit('error', error);
    if (failure !== 'missed') assert.match(readFileSync(t.host.home.storage.paths.hostLog, 'utf8'), /\[config\].*EMFILE/);

    const events: unknown[] = [];
    ctx.after(t.host.runtime._listen('config.changed', (event) => { events.push(event); }));
    const tick = () => ctx.mock.timers.tick(5_000);
    tick();
    assert.deepEqual(events, [], 'no second announcement for the host write');
    writeFileSync(file, saved.replace('Ada', 'Beatrice'));
    tick();
    assert.equal(t.members.owner().name, 'Beatrice');
    if (failure === 'missed') {
      const notify = () => watcher.emit('change', 'rename', 'settings.json');
      notify(); // late delivery of the same edit
      const reads = ctx.mock.method(fs, 'readFileSync');
      syncBuiltinESMExports();
      tick();
      assert.ok(!reads.mock.calls.some(({ arguments: [path] }) => path === file), 'unchanged settings cost no reads');
      // The editor removes the old file between stat and read. The next check must retry.
      reads.mock.mockImplementationOnce(() => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); });
      notify();
      tick();
      assert.equal(reads.mock.calls.filter(({ arguments: [path] }) => path === file).length, 2);
      fs.unlinkSync(file);
      notify();
      writeFileSync(file, '{"owner.name":');
      notify();
      assert.equal(t.members.owner().name, 'Beatrice', 'a partial save does not invalidate the owner');
      writeFileSync(file, saved);
      notify();
      assert.equal(t.members.owner().name, 'Ada', 'the live watch still notifies immediately');
    } else {
      writeFileSync(file, saved);
    }
    tick();
    assert.equal(t.members.owner().name, 'Ada');
    assert.deepEqual(events, [{ scope: 'settings' }, { scope: 'settings' }]);
    await t.close();
    if (failure !== 'start') assert.equal(watcher.close.mock.callCount(), 1);
    const stats = ctx.mock.method(fs, 'statSync');
    syncBuiltinESMExports();
    tick();
    assert.ok(!stats.mock.calls.some(({ arguments: [path] }) => path === file), 'shutdown stops the metadata check');
  });
}

test('static and dynamic declarations share one registry; dynamic fields disappear with the plugin runtime', async () => {
  const id = 'registry-dynamic';
  const source = packageSource(id, `configuration:
  - { key: endpoint, kind: url, label: Endpoint, required: true }
`, `export default (_home, ext) => ({ name: ext.id, start(ctx) {
    ext.config.declare([{ key: 'runtimeNote', kind: 'string', label: 'Runtime note', default: 'runtime' }]);
    ctx.effect(ctx.get('entry').route('GET', '/api/plugins/' + ext.id + '/state', () => ({
      endpoint: ext.config.get('endpoint'), runtimeNote: ext.config.get('runtimeNote'), all: ext.config.all(),
    })));
  } });`);
  const t = await testHost();
  await install(t, source);
  const scope = `plugin:${id}`;
  const projected = () => t.config.project(scope).groups[0];
  assert.deepEqual(projected().fields.map((field) => field.key).sort(), ['endpoint', 'runtimeNote']);
  assert.equal(t.config.get(scope, 'runtimeNote'), 'runtime');
  assert.throws(() => t.config.declare({ scope, owner: id, fields: [{ key: 'runtimeNote', kind: 'string' }] }), /重复/);

  const coreExtra = t.config.declare({ scope: 'settings', owner: 'core', fields: [{ key: 'test.extra', kind: 'string', default: 'x' }] });
  assert.equal(t.config.get('settings', 'test.extra'), 'x');
  coreExtra();
  assert.equal(t.config.get('settings', 'test.extra'), undefined, 'an incremental core registration withdraws only its own fields');
  assert.deepEqual(Object.keys(t.config.project().env).sort(), ['HOSTLET_HOME', 'HOSTLET_LOG', 'HOSTLET_PORT'].filter((key) => key in t.config.env).sort());

  assert.deepEqual(projected().fields.map((field) => [field.key, field.registration]), [['endpoint', 'manifest'], ['runtimeNote', 'runtime']]);
  const reloads: string[] = [];
  const off = t.host.runtime._listen('plugin.changed', (event) => {
    const { name, kind } = event as { name: string; kind: string };
    if (id === name) reloads.push(kind);
  });
  assert.deepEqual(await (await putConfig(t, scope, { runtimeNote: 'live' })).json(), { scope, saved: true });
  assert.equal((await (await fetch(t.host.url + '/api/plugins/' + id + '/state')).json()).runtimeNote, 'live');
  assert.deepEqual(reloads, ['configured']);
  assert.equal((await putConfig(t, scope, { endpoint: 'https://example.test', runtimeNote: 'retained' })).status, 200);
  assert.deepEqual(reloads, ['configured', 'configured'], 'the host leaves the running plugin in place for either route');
  off();
  const state = await (await fetch(`${t.host.url}/api/plugins/${id}/state`)).json();
  assert.equal(state.endpoint, 'https://example.test');
  assert.equal(state.runtimeNote, 'retained');

  await fetch(`${t.host.url}/api/plugins/${id}/switch`, json('POST', { action: 'disable' }));
  assert.deepEqual(projected().fields.map((field) => field.key), ['endpoint'], 'static config survives disable');
  assert.equal(t.config.get(scope, 'runtimeNote'), undefined, 'dynamic config is unregistered');
  await fetch(`${t.host.url}/api/plugins/${id}/switch`, json('POST', { action: 'enable' }));
  assert.deepEqual(projected().fields.map((field) => field.key).sort(), ['endpoint', 'runtimeNote']);
  assert.equal(t.config.get(scope, 'runtimeNote'), 'retained');
  await t.close();
});

test('mixed registrations validate their own required fields and update the running schema', async () => {
  const t = await testHost(), id = 'registered-pair', scope = 'plugin:' + id;
  const source = packageSource(id, `configuration:
  - { key: account, kind: string, required: true }
  - { key: service, kind: string }
`, `export default (_home, ext) => ({ name: ext.id, start(ctx) {
    let undo;
    ctx.effect(ctx.get('entry').route('POST', '/api/plugins/' + ext.id + '/register', () => {
      undo = ext.config.declare([{key:'note', kind:'string'}]); return {};
    }));
    ctx.effect(ctx.get('entry').route('POST', '/api/plugins/' + ext.id + '/withdraw', () => { undo(); return {}; }));
  } });`);
  await install(t, source);
  const schemaEvents: string[] = [];
  const off = t.host.runtime._listen('plugin.changed', (event) => {
    const change = event as { name: string; kind: string };
    if (id === change.name) schemaEvents.push(change.kind);
  });
  const action = (name: string) => fetch(t.host.url + '/api/plugins/' + id + '/' + name, json('POST', {}));
  assert.equal((await action('register')).status, 200);
  assert.equal((await putConfig(t, scope, { note: 'live' })).status, 200);
  assert.equal((await putConfig(t, scope, { service: 'unconfigured', note: 'partial' })).status, 400);
  assert.equal(t.config.get(scope, 'note'), 'live');
  assert.equal((await action('withdraw')).status, 200);
  assert.equal(t.config.get(scope, 'note'), undefined);
  assert.deepEqual(schemaEvents, ['configured', 'configured', 'configured']);
  off();
  await t.close();
});

test('failed and stopped plugins keep static configuration writable, then a fixed configuration enables them', async () => {
  const id = 'broken-until-configured';
  const source = packageSource(id, `configuration:
  - { key: endpoint, kind: url, required: true }
`, `export default (_home, ext) => ({ name: ext.id, start() {
    if (!ext.config.get('endpoint')) throw new Error('missing endpoint');
  } });`);
  const t = await testHost();
  await install(t, source);
  assert.equal(t.host.runtime.list().find((plugin) => plugin.name === id)?.state, 'failed');
  const scope = `plugin:${id}`;
  const events: string[] = [];
  const off = t.host.runtime._listen('plugin.changed', (event) => {
    const change = event as { name: string; kind: string };
    if (change.name === id) events.push(change.kind);
  });
  const save = await putConfig(t, scope, { endpoint: 'https://ready.test' });
  if (save.status !== 200) assert.fail(await save.text());
  assert.deepEqual(await save.json(), { saved: true, scope });
  assert.ok(events.includes('configured'), 'saving a non-running plugin reuses plugin.changed/configured');
  assert.ok(!events.includes('reloaded'), 'saving never reloads the plugin');
  assert.equal(t.host.runtime.list().find((plugin) => plugin.name === id)?.state, 'failed', 'no reload is attempted while failed');

  const enable = await fetch(`${t.host.url}/api/plugins/${id}/switch`, json('POST', { action: 'enable' }));
  assert.equal(enable.status, 200);
  assert.equal(t.host.runtime.list().find((plugin) => plugin.name === id)?.state, 'started');
  off();
  await t.close();
});

test('field visibility, secret projection and template resolution follow ownership and system visibility', async () => {
  const id = 'visibility-fixture';
  const source = packageSource(id, `configuration:
  - { key: publicName, kind: string, default: public-default }
  - { key: token, kind: secret }
  - { key: privateNote, kind: string, visibility: private, default: private-default }
`, `export default (_home, ext) => ({ name: ext.id, start(ctx) {
    ctx.effect(ctx.get('entry').route('GET', '/api/plugins/' + ext.id + '/state', () => ({
      privateNote: ext.config.get('privateNote'), tokenByConfig: ext.config.get('token'), tokenBySecrets: ext.secrets.get('token'),
    })));
  } });`);
  const t = await testHost();
  await install(t, source);
  const scope = `plugin:${id}`;
  const secretValue = 'visibility-secret';
  assert.equal((await putConfig(t, scope, { token: secretValue })).status, 200);
  const projected = t.config.project(scope).groups[0];
  assert.deepEqual(projected.fields.map((field) => field.key).sort(), ['publicName', 'token']);
  const token = projected.fields.find((field) => field.key === 'token')!;
  assert.equal(token.value, null);
  assert.equal(token.hasValue, true);
  assert.ok(!JSON.stringify(projected).includes(secretValue));
  assert.equal(t.config.get(scope, 'privateNote'), undefined, 'private fields are not readable across plugins');
  assert.equal(t.config.get(scope, 'privateNote', { owner: id }), 'private-default');
  assert.equal(t.config.get(scope, 'token'), undefined, 'secret requires ownership or includeSecret');
  assert.equal(t.config.get(scope, 'token', { owner: id, includeSecret: true }), secretValue);
  const state = await (await fetch(`${t.host.url}/api/plugins/${id}/state`)).json();
  assert.equal(state.privateNote, 'private-default');
  assert.equal(state.tokenBySecrets, secretValue);

  process.env.CONFIG_REGISTRY_FALLBACK = 'env-secret-value';
  try {
    const mixed = t.config.resolveTemplate('${'+id+'.token}/${CONFIG_REGISTRY_FALLBACK}/$${NOTRESOLVED}');
    assert.equal(mixed.value, `${secretValue}/env-secret-value/\${NOTRESOLVED}`);
    assert.deepEqual(new Set(mixed.redactions), new Set([secretValue, 'env-secret-value']));
    assert.equal(t.config.resolveTemplate(`${'${'}${id}.publicName}`).value, 'public-default');
    assert.throws(() => t.config.resolveTemplate(`${'${'}${id}.privateNote}`), /privateNote/);
    assert.throws(() => t.config.resolveTemplate('${CONFIG_REGISTRY_MISSING}'), /CONFIG_REGISTRY_MISSING/);
    const env = t.config.resolveMemberEnv({ A: `\${${id}.token}`, B: 'plain' });
    assert.deepEqual(env.env, { A: secretValue, B: 'plain' });
    assert.deepEqual(env.redactions, [secretValue]);
  } finally {
    delete process.env.CONFIG_REGISTRY_FALLBACK;
  }
  await t.close();
});

test('config_set validates before approval cards and revalidates approved execution against current declarations', async () => {
  const id = 'gate-fixture';
  const source = packageSource(id, `configuration:
  - { key: publicName, kind: string }
  - { key: api.token, kind: secret, label: 'API token', visibility: system }
  - { key: token, kind: secret }
  - { key: hiddenName, kind: string, hidden: true }
  - { key: locked, kind: string, readonly: true, default: fixed }
  - { key: privateNote, kind: string, visibility: private }
  - { key: managed, kind: string, managedBy: host.plugin_switch }
  - { key: account, kind: string, hidden: true }
  - { key: targetPublic, kind: string }
  - key: connect
    kind: operation
    target: [account, token, targetPublic]
    actions: [{ id: start, label: Connect, render: button, action: { method: gate_fixture.noop } }]
`, `export default (_home, ext) => ({ name: ext.id, start() {
    ext.config.declare([{ key: 'dynamicPublic', kind: 'string' }]);
  } });`);
  const t = await testHost();
  await install(t, source);
  const scope = `plugin:${id}`;
  const entry = t.host.runtime.get('entry');
  const member = t.members.save({ name: 'Gate', handle: 'gate', adapter: 'echo' });
  const caller = { member, topicId: t.topics.create({ title: 'gate' }).id };
  const prepare = (updates: Record<string, unknown>) => entry.prepare('host.config_set', { scope, updates }, caller);
  assert.doesNotThrow(() => prepare({ publicName: 'ok' }));
  const path = '/updates/api.token';
  const args = { scope, updates: { publicName: 'public' } };
  const card = entry.prepare('host.config_set', args, caller, { fill: [{ path }] });
  assert.deepEqual(card.inputs, [{ path, label: 'API token', description: '', secret: true, required: false }]);
  assert.deepEqual(card.args, args);
  for (const key of ['locked', 'hiddenName', 'privateNote', 'managed', 'targetPublic', 'token', 'unknown']) {
    assert.throws(() => entry.prepare('host.config_set', args, caller, { fill: [{ path: '/updates/' + key }] }));
  }
  assert.throws(() => prepare({ 'api.token': 'unsafe-direct' }), /密钥/);
  await entry.invoke('host.config_set', args, { ...caller, approved: 'owner' }, { fill: card.inputs, values: { [path]: 'owner-config-fixture' } });
  assert.equal(t.config.resolveTemplate('${gate-fixture.api.token}').value, 'owner-config-fixture');
  assert.ok(!JSON.stringify(t.config.project(scope)).includes('owner-config-fixture'));
  for (const [updates, pattern] of [
    [{ missing: 'x' }, /没有声明/],
    [{ managed: 'x' }, /host\.plugin_switch/],
    [{ hiddenName: 'x' }, /不接受通用保存/],
    [{ locked: 'x' }, /只读/],
    [{ privateNote: 'x' }, /私有/],
    [{ token: 'x' }, /成员不能申请修改密钥/],
    [{ targetPublic: 'x' }, /受操作控制/],
  ] as const) assert.throws(() => prepare(updates), pattern);
  assert.throws(() => entry.prepare('host.config_set', { scope: 'plugin:none', updates: { x: 1 } }, {}), /没有声明配置组/);
  assert.throws(() => entry.prepare('host.config_set', { scope: 'settings', updates: { 'plugins.disabled': [] } }, {}), /host\.plugin_switch/);

  prepare({ dynamicPublic: 'approved-before-disable' });
  await t.host.runtime.disable(id);
  await assert.rejects(
    entry.invoke('host.config_set', { scope, updates: { dynamicPublic: 'approved-before-disable' } }, { ...caller, approved: 'owner' }),
    /没有声明配置项/,
    'approved execution validates against the latest registry',
  );
  await t.close();
});

test('plugin self-write rotates secrets without reload; applyOperation writes hidden credentials and reloads', async () => {
  const id = 'self-write-fixture';
  const source = packageSource(id, `configuration:
  - { key: token, kind: secret, hidden: true }
  - { key: account, kind: string, hidden: true }
  - { key: targetPublic, kind: string }
  - key: connect
    kind: operation
    target: [account, token, targetPublic]
    actions: [{ id: start, label: Connect, render: button, action: { method: self_write_fixture.connect } }]
`, `globalThis.selfWriteStarts = (globalThis.selfWriteStarts || 0) + 1;
export default (_home, ext) => ({ name: ext.id, start(ctx) {
    const entry = ctx.get('entry');
    ctx.effect(entry.route('POST', '/api/plugins/' + ext.id + '/rotate', () => {
      ext.config.set('token', 'rotated-secret');
      return { starts: globalThis.selfWriteStarts, token: ext.secrets.get('token') };
    }));
    ctx.effect(entry.op({ name: 'self_write_fixture.connect', about: 'connect', http: ['POST', '/api/plugins/' + ext.id + '/connect'],
      run: async () => ext.config.applyOperation('connect', { account: 'acct', token: 'connected-secret' }) }));
    ctx.effect(entry.route('GET', '/api/plugins/' + ext.id + '/state', () => ({ starts: globalThis.selfWriteStarts, token: ext.secrets.get('token'), account: ext.config.get('account') })));
    ctx.on('config.changed', ({ scope, key }) => { if (scope === 'plugin:' + ext.id && key === 'account') ext.reload(); });
  } });`);
  const t = await testHost();
  (globalThis as unknown as { selfWriteStarts?: number }).selfWriteStarts = 0;
  await install(t, source);
  assert.equal((globalThis as unknown as { selfWriteStarts?: number }).selfWriteStarts, 1);
  const rotated = await (await fetch(`${t.host.url}/api/plugins/${id}/rotate`, { method: 'POST' })).json();
  assert.deepEqual(rotated, { starts: 1, token: 'rotated-secret' }, 'self-write does not reload');
  assert.equal(JSON.parse(readFileSync(join(t.home, 'secrets', `${id}.json`), 'utf8')).token, 'rotated-secret');

  const connectedResponse = await fetch(`${t.host.url}/api/plugins/${id}/connect`, { method: 'POST' });
  if (connectedResponse.status !== 200) assert.fail(await connectedResponse.text());
  const connected = await connectedResponse.json();
  assert.deepEqual(connected, { saved: true, scope: `plugin:${id}` });
  await until(() => (globalThis as unknown as { selfWriteStarts?: number }).selfWriteStarts === 2, 'the plugin reloads itself after applyOperation');
  const state = await (await fetch(`${t.host.url}/api/plugins/${id}/state`)).json();
  assert.equal(state.token, 'connected-secret');
  assert.equal(state.account, 'acct');
  await t.close();
  delete (globalThis as unknown as { selfWriteStarts?: number }).selfWriteStarts;
});

test('operation disconnect may clear credentials while keeping non-credential settings', () => {
  const fields: ConfigField[] = [
    { key: 'mode', kind: 'select', default: 'webhook', options: [{ value: 'webhook', label: 'Webhook' }, { value: 'websocket', label: 'Websocket' }] },
    { key: 'registeredApp', kind: 'string', required: true, hidden: true },
    { key: 'appId', kind: 'string', required: true, hidden: true },
    { key: 'appSecret', kind: 'secret', required: true, hidden: true },
    { key: 'disconnect', kind: 'operation', target: ['registeredApp', 'appId', 'appSecret'], actions: [{ id: 'start', label: 'Disconnect', render: 'button', action: { method: 'x.y' } }] },
  ];
  const operation = fields.find((field) => field.key === 'disconnect');
  const existingValues = { mode: 'webhook', registeredApp: 'app', appId: 'id' };
  const existingSecrets = { appSecret: 'secret' };
  assert.doesNotThrow(() => validateBatchEffective(
    { fields }, existingValues, existingSecrets,
    { registeredApp: null, appId: null, appSecret: null }, { operationField: operation },
  ));
  assert.throws(() => validateBatchEffective(
    { fields }, existingValues, existingSecrets,
    { registeredApp: null }, { operationField: operation },
  ), /必填/);
  assert.doesNotThrow(() => validateBatchEffective({ fields }, {}, {}, { mode: 'webhook' }), 'an untouched empty group is valid');

  const variantFields: ConfigField[] = [
    { key: 'token', kind: 'secret', required: true },
    { key: 'mode', kind: 'select', default: 'local', options: [{ value: 'local', label: 'Local' }, { value: 'remote', label: 'Remote' }] },
    { key: 'endpoint', kind: 'url', requiredWhen: { key: 'mode', value: 'remote' } },
  ];
  const variants = {
    discriminator: 'mode',
    branches: [
      { id: 'local', when: { properties: { mode: { const: 'local' } } }, fields: [] },
      { id: 'remote', when: { properties: { mode: { const: 'remote' } } }, fields: ['endpoint'] },
    ],
  };
  assert.doesNotThrow(() => validateBatchEffective({ fields: variantFields, variants }, {}, { token: 'token' }, { mode: 'local' }));
  assert.throws(() => validateBatchEffective({ fields: variantFields, variants }, {}, { token: 'token' }, { mode: 'remote' }), /endpoint/);
  assert.doesNotThrow(() => validateBatchEffective(
    { fields: variantFields, variants }, {}, { token: 'token' }, { mode: 'remote', endpoint: 'https://example.test' },
  ));
  assert.throws(() => validateBatchEffective(
    { fields: variantFields, variants }, { mode: 'remote', endpoint: 'https://example.test' }, { token: 'token' }, { token: null },
  ), /token/);
});

test('saving configuration never restarts the plugin; a plugin reloads itself by listening and calling ext.reload', async () => {
  const id = 'self-reload-fixture';
  const source = packageSource(id, `configuration:
  - { key: note, kind: string, default: '' }
  - { key: other, kind: string, default: '' }
`, `export default (_home, ext) => ({ name: ext.id, start(ctx) {
    const seen = ext.config.get('note');
    ctx.effect(ctx.get('entry').route('GET', '/api/plugins/' + ext.id + '/state', () => ({ seen })));
    ctx.on('config.changed', ({ scope, key }) => { if (scope === 'plugin:' + ext.id && key === 'note') ext.reload(); });
  } });`);
  const t = await testHost();
  await install(t, source);
  const scope = `plugin:${id}`;
  const events: string[] = [];
  const off = t.host.runtime._listen('plugin.changed', (event) => {
    const change = event as { name: string; kind: string };
    if (change.name === id) events.push(change.kind);
  });
  const configEvents: (string | undefined)[] = [];
  const offConfig = t.host.runtime._listen('config.changed', (event) => {
    const change = event as { scope: string; key?: string };
    if (change.scope === scope) configEvents.push(change.key);
  });
  const state = async () => (await fetch(`${t.host.url}/api/plugins/${id}/state`)).json();

  const passive = await putConfig(t, scope, { other: 'untouched' });
  assert.equal(passive.status, 200);
  assert.deepEqual(await passive.json(), { saved: true, scope }, 'no state or reloadError in the save result');
  assert.equal((await state()).seen, '', 'the running plugin is left alone');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(!events.includes('reloaded'), 'the host does not reload on save');
  assert.deepEqual(configEvents, ['other'], 'plugin scope emits config.changed');

  const saved = await putConfig(t, scope, { note: 'reread' });
  assert.equal(saved.status, 200);
  await until(() => events.includes('reloaded'), 'self reload');
  assert.equal(t.host.runtime.list().find((plugin) => plugin.name === id)?.state, 'started', 'ext.reload in the event handler does not deadlock');
  assert.equal((await state()).seen, 'reread', 'the reloaded plugin read the new configuration during start');
  off();
  offConfig();
  await t.close();
});

test('uninstall removes the code and keeps settings, data and secrets; purgeData removes those too, and both say how much there is', async () => {
  const id = 'purge-fixture';
  const source = packageSource(id, `configuration:
  - { key: endpoint, kind: url }
  - { key: token, kind: secret }
`, `export default (_home, ext) => ({ name: ext.id, start() {} });`);
  const t = await testHost();
  await install(t, source);
  const scope = `plugin:${id}`;
  assert.equal((await putConfig(t, scope, { endpoint: 'https://example.test', token: 'purge-secret' })).status, 200);
  const packageDir = join(t.home, 'plugins', id), dataDir = join(t.home, 'data', id), settings = join(dataDir, 'settings.json'), secrets = join(t.home, 'secrets', `${id}.json`);
  assert.equal(existsSync(settings), true);
  assert.equal(existsSync(secrets), true);
  mkdirSync(join(dataDir, 'cache'));
  writeFileSync(join(dataDir, 'cache', 'big.bin'), Buffer.alloc(3 * 1024 ** 2));
  const bytes = 3 * 1024 ** 2 + statSync(settings).size;
  assert.deepEqual(await (await fetch(`${t.host.url}/api/plugins/${id}/data`)).json(), { files: 2, bytes, secrets: true });
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const asked = async (args: Record<string, unknown>) => {
    const prepared = (await t.host.runtime.get('entry').resolve('host.plugin_uninstall', args, { member, topicId: topic.id, why: 'test' }))();
    return prepared.op.approval!(prepared.args as never, prepared.asked as never, { member }) as { impact: string; risk?: string };
  };
  const topic = t.topics.create({ title: 'Uninstall' });
  const kept = await asked({ name: id }), purged = await asked({ name: id, purgeData: true });
  assert.match(kept.impact, /保留配置和数据（3\.0 MB，2 个文件）以及密钥/);
  assert.match(purged.impact, /删除插件代码、配置和数据（3\.0 MB，2 个文件）以及密钥/);
  assert.ok(purged.risk);

  assert.equal((await fetch(`${t.host.url}/api/plugins/${id}`, { method: 'DELETE' })).status, 200);
  assert.equal(existsSync(packageDir), false);
  assert.equal(existsSync(settings), true, 'an ordinary uninstall keeps what the plugin saved');
  assert.equal(existsSync(secrets), true);
  assert.equal(t.config.project(scope).groups.length, 0, 'static declaration is unregistered');

  await install(t, source);
  assert.equal(t.config.get(scope, 'endpoint'), 'https://example.test', 'a reinstall goes on with it');
  assert.equal((await fetch(`${t.host.url}/api/plugins/${id}?` + new URLSearchParams({ purgeData: 'true' }), { method: 'DELETE' })).status, 200);
  assert.deepEqual([existsSync(packageDir), existsSync(dataDir), existsSync(secrets)], [false, false, false]);
  await t.close();
});

test('review contracts: HTTP 400, dotted template ids, owner operations, and recursive record localization', async () => {
  const t = await testHost();

  const bad = await putConfig(t, 'settings', { 'instances.max': 'not-a-number' });
  assert.equal(bad.status, 400, await bad.text());

  const settings = t.config.project('settings').groups[0];
  assert.equal(settings.fields.find((field) => field.key === 'owner.name')?.managedBy, 'members.owner_set');
  assert.equal(settings.fields.find((field) => field.key === 'owner.handle')?.managedBy, 'members.owner_set');

  const dotted = t.config.declare({ scope: 'plugin:acme.bot', owner: 'acme.bot', fields: [
    { key: 'api.token', kind: 'secret', visibility: 'system', label: 'API token' },
  ] });
  const prefix = t.config.declare({ scope: 'plugin:acme', owner: 'acme', fields: [
    { key: 'bot.api.token', kind: 'secret', visibility: 'system', label: 'Prefix token' },
  ] });
  await t.config.patch('plugin:acme.bot', { 'api.token': 'dotted-secret' }, { owner: 'acme.bot' });
  await t.config.patch('plugin:acme', { 'bot.api.token': 'prefix-secret' }, { owner: 'acme' });
  assert.equal(t.config.resolveTemplate('${acme.bot.api.token}').value, 'dotted-secret', 'longest dotted plugin id wins and dotted keys resolve');
  assert.equal(t.config.resolveTemplate('${acme.bot.api.token}').redactions[0], 'dotted-secret');
  prefix();
  dotted();

  const localized = t.config.declare({ scope: 'settings', owner: 'core', fields: [{
    key: 'test.records', kind: 'records', label: { default: '记录', translations: { zh: '记录', en: 'Records' } },
    recordFields: [
      { key: 'url', kind: 'url', label: { default: '地址', translations: { zh: '地址', en: 'URL' } }, description: { default: '访问地址', translations: { zh: '访问地址', en: 'Endpoint URL' } } },
      { key: 'mode', kind: 'select', label: { default: '模式', translations: { zh: '模式', en: 'Mode' } }, options: [{ value: 'a', label: { default: '甲', translations: { zh: '甲', en: 'A' } } }], suggestions: [{ value: 'b', label: { default: '乙', translations: { zh: '乙', en: 'B' } } }], error: { default: '错误', translations: { zh: '错误', en: 'Error' } } },
    ],
    recordPresets: [{ id: 'one', label: { default: '预设一', translations: { zh: '预设一', en: 'Preset one' } }, value: {} }],
  }] });
  const field = t.config.project('settings').groups[0].fields.find((one) => one.key === 'test.records')!;
  assert.equal(field.recordFields?.[0]?.label, '地址');
  assert.equal(field.recordFields?.[0]?.description, '访问地址');
  assert.equal(field.recordFields?.[1]?.options?.[0]?.label, '甲');
  assert.equal(field.recordFields?.[1]?.suggestions?.[0]?.label, '乙');
  assert.equal(field.recordFields?.[1]?.error, '错误');
  assert.equal(field.recordPresets?.[0]?.label, '预设一');
  localized();
  await t.close();
});

test('built-in plugin manifests load as unified localized schemas; managed fields reject generic writes', async () => {
  const t = await testHost();
  const expectedScopes = [
    'adapter-acp', 'background', 'console', 'ops', 'plans', 'recovery', 'schedule', 'signals', 'skills',
  ].map((id) => `plugin:${id}`);
  const projection = async (scope?: string) => (await (await fetch(`${t.host.url}/api/config${scope ? `?scope=${scope}` : ''}`)).json()) as {
    groups: { scope: string; fields: Record<string, any>[] }[];
  };
  const all = await projection();
  for (const scope of expectedScopes) assert.ok(all.groups.some((group) => group.scope === scope), `${scope} is declared`);
  const field = (scope: string, key: string) => all.groups.find((group) => group.scope === scope)?.fields.find((one) => one.key === key);
  assert.equal(field('plugin:signals', 'defaultMember')?.kind, 'member');
  assert.deepEqual(field('plugin:background', 'checkEvery')?.presets, [10, 30, 60, 120, 300]);
  assert.equal(field('plugin:background', 'checkEvery')?.unit, 'seconds');
  assert.equal(field('plugin:background', 'checkEvery')?.integer, true);
  assert.deepEqual(field('plugin:background', 'timeout')?.presets, [0, 60, 120, 240, 600, 1800]);
  assert.equal(field('plugin:schedule', 'runKeepDays')?.unit, 'days');
  assert.equal(field('plugin:plans', 'stallMinutes')?.unit, 'minutes');
  assert.equal(field('plugin:recovery', 'probeTimeoutSeconds')?.unit, 'seconds');
  assert.equal(field('plugin:recovery', 'runKeepDays')?.unit, 'days');
  assert.equal(field('plugin:recovery', 'autoRetry'), undefined);
  assert.equal(field('plugin:recovery', 'maxAutoRetries'), undefined);
  assert.equal(field('plugin:recovery', 'maxWaitMinutes'), undefined);
  assert.equal(field('plugin:ops', 'waitMinutes')?.unit, 'minutes');
  assert.equal(all.groups.find((group) => group.scope === 'plugin:handoff'), undefined);
  for (const id of ['ops', 'schedule', 'plans', 'skills', 'signals']) {
    assert.ok(all.groups.find((group) => group.scope === 'plugin:' + id)!.fields.every((field) => field.registration === 'manifest'));
  }
  for (const id of ['background', 'recovery']) {
    assert.ok(all.groups.find((group) => group.scope === 'plugin:' + id)!.fields.every((field) => field.registration === 'runtime'));
  }
  assert.equal(field('settings', 'topics.trashKeepDays')?.section, 'trash');
  assert.equal(field('settings', 'approval.rules')?.section, 'approvals');
  for (const key of ['approval.signMembers', 'approval.quiet', 'approval.cooldown', 'approval.expire']) {
    assert.equal(field('settings', key)?.section, 'coSign', key);
  }
  assert.equal(field('plugin:works', 'keep'), undefined);
  assert.equal(field('plugin:works', 'cleanAfterDays'), undefined);
  assert.deepEqual(field('plugin:skills', 'disabled')?.managedCall, { method: 'PUT', path: '/api/skills/defaults', key: 'disabled', inputType: 'list' });
  assert.equal(field('plugin:console', 'browser')?.kind, 'select');
  assert.equal(field('plugin:console', 'browser')?.hidden, true);
  assert.ok(field('plugin:console', 'browser')?.options?.some((one: { value: string }) => one.value === 'system'));
  assert.equal(field('plugin:console', 'browser')?.managedBy, 'console.browser_set');
  assert.deepEqual(field('plugin:console', 'browser')?.managedCall, { method: 'PUT', path: '/api/console/browser', key: 'browser' });
  const pagesDir = new URL('../console/app/pages/', import.meta.url);
  const pagesSource = readdirSync(pagesDir).filter((f) => f.endsWith('.js')).map((f) => readFileSync(new URL(f, pagesDir), 'utf8')).join('\n');
  assert.doesNotMatch(pagesSource, /plugin:console|browserForm|\/api\/console\/browser/);
  assert.equal(field('plugin:adapter-acp', 'clients')?.recordFields?.length, 7);
  assert.ok(field('plugin:adapter-acp', 'clients')?.recordFields?.some((one: Record<string, any>) => one.key === 'outputExcludesThought'));
  assert.equal(field('settings', 'topics.maxDepth')?.section, 'runtime');
  assert.equal(field('settings', 'topics.locateFollow')?.section, 'general');
  assert.equal(field('settings', 'topics.locateFollow')?.default, true);
  assert.equal(field('settings', 'a2a.inputBudget')?.section, 'runtime');
  assert.equal(field('settings', 'a2a.maxDepth')?.section, 'runtime');
  assert.equal(field('settings', 'a2a.autoAllow')?.section, 'clientPermissions');
  assert.equal(field('settings', 'instances.keepAlive')?.section, 'runtime');
  assert.equal(field('settings', 'instances.idleMinutes')?.section, 'runtime');
  assert.equal(field('settings', 'instances.max')?.section, 'runtime');
  assert.equal(field('settings', 'host.lang')?.section, 'general');
  assert.equal(field('settings', 'storage.cacheIdleDays')?.section, 'storage');
  assert.equal(field('settings', 'storage.logKeepDays')?.section, 'storage');
  assert.equal(field('plugin:storage', 'topicWhitelist')?.hidden, true);

  for (const id of ['background', 'signals', 'schedule', 'plans', 'recovery', 'handoff', 'works', 'fts-tree', 'skills', 'console', 'adapter-acp', 'ops', 'storage']) {
    const source = readFileSync(new URL(`../src/plugins/${id}/plugin.yaml`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /^\s*t:/m, `${id} has no stale t: translation key`);
  }
  assert.equal((await putConfig(t, 'plugin:skills', { disabled: [] })).status, 400);
  assert.equal((await putConfig(t, 'plugin:console', { browser: 'system' })).status, 400);

  assert.equal((await putConfig(t, 'settings', { 'host.lang': 'en' })).status, 200);
  const en = await projection('plugin:ops');
  const metrics = en.groups[0]!.fields.find((one) => one.key === 'metrics')!;
  assert.equal(metrics.label, 'Collect recent metrics');
  assert.match(metrics.description, /^Record host request/);
  const enAdapter = await projection('plugin:adapter-acp');
  assert.equal(enAdapter.groups[0]!.fields[0]!.recordFields?.find((one: Record<string, any>) => one.key === 'title')?.label, 'Display name');
  assert.equal(enAdapter.groups[0]!.fields[0]!.recordFields?.find((one: Record<string, any>) => one.key === 'outputExcludesThought')?.label, 'outputTokens excludes thinking');
  await t.close();
});

test('host binds config service ownership and managedCall to the declaring plugin', async () => {
  const t = await testHost();
  const ownerDir = testDirectory('cfg-owner-a-');
  writeFileSync(join(ownerDir, 'plugin.yaml'), `pluginId: owner-a
configuration:
  - key: publicVal
    kind: string
    default: open
  - key: privateVal
    kind: string
    visibility: private
    default: hidden-note
  - key: secretVal
    kind: secret
runtime: { entrypoint: index.mjs }
`);
  writeFileSync(join(ownerDir, 'index.mjs'), `export default (_h, ext) => ({
    name: 'owner-a',
    start(ctx) {
      ext.config.set('secretVal', 'top-secret-a');
      ctx.effect(ctx.get('entry').op({
        name: 'owner_a.read_self', about: 'read self', http: ['GET', '/api/plugins/owner-a/self'],
        run: () => ({
          viaCtx: ctx.get('config').get('plugin:owner-a', 'privateVal'),
          viaExt: ext.config.get('privateVal'),
          viaSecret: ext.secrets.get('secretVal'),
          viaCtxSecret: ctx.get('config').get('plugin:owner-a', 'secretVal'),
        }),
      }));
    },
  });`);
  await install(t, ownerDir);

  const probeDir = testDirectory('cfg-probe-b-');
  writeFileSync(join(probeDir, 'plugin.yaml'), `pluginId: probe-b
configuration:
  - key: foreignSkills
    kind: string
    managedBy: skills.defaults_set
  - key: foreignConsole
    kind: string
    managedBy: console.browser_set
  - key: ownManaged
    kind: string
    managedBy: probe_b.own_set
runtime: { entrypoint: index.mjs }
`);
  writeFileSync(join(probeDir, 'index.mjs'), `export default () => ({
    name: 'probe-b',
    start(ctx) {
      const cfg = ctx.get('config');
      const raw = ctx.runtime.get('config');
      ctx.effect(ctx.get('entry').op({
        name: 'probe_b.own_set', about: 'own setter',
        input: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
        http: ['POST', '/api/plugins/probe-b/own'],
        run: ({ value }) => ({ value }),
      }));
      ctx.effect(ctx.get('entry').op({
        name: 'probe_b.audit', about: 'attempt spoofed reads', http: ['GET', '/api/plugins/probe-b/audit'],
        run: () => ({
          publicRead: cfg.get('plugin:owner-a', 'publicVal'),
          spoofPrivateCtx: cfg.get('plugin:owner-a', 'privateVal', { owner: 'owner-a' }),
          spoofSecretCtx: cfg.get('plugin:owner-a', 'secretVal', { owner: 'owner-a', includeSecret: true }),
          spoofPrivateRuntime: raw.get('plugin:owner-a', 'privateVal', { owner: 'owner-a' }),
          spoofAllCtx: cfg.all('plugin:owner-a', { owner: 'owner-a' }),
          hasSet: 'set' in cfg,
          hasPatch: 'patch' in cfg,
          hasDeclare: 'declare' in cfg,
          hasResolve: 'resolveMemberEnv' in cfg,
          hasLifecycle: 'setPluginLifecycle' in cfg,
        }),
      }));
    },
  });`);
  await install(t, probeDir);

  const self = await fetch(`${t.host.url}/api/plugins/owner-a/self`).then((r) => r.json());
  assert.deepEqual(self, { viaCtx: 'hidden-note', viaExt: 'hidden-note', viaSecret: 'top-secret-a' });

  const audit = await fetch(`${t.host.url}/api/plugins/probe-b/audit`).then((r) => r.json());
  assert.equal(audit.publicRead, 'open');
  assert.equal(audit.spoofPrivateCtx, undefined);
  assert.equal(audit.spoofSecretCtx, undefined);
  assert.equal(audit.spoofPrivateRuntime, undefined);
  assert.deepEqual(audit.spoofAllCtx, { publicVal: 'open' });
  assert.equal(audit.hasSet, false);
  assert.equal(audit.hasPatch, false);
  assert.equal(audit.hasDeclare, false);
  assert.equal(audit.hasResolve, false);
  assert.equal(audit.hasLifecycle, false);

  const projected = await fetch(`${t.host.url}/api/config?scope=plugin:probe-b`).then((r) => r.json());
  const byKey = Object.fromEntries(projected.groups[0].fields.map((f: { key: string }) => [f.key, f]));
  assert.equal(byKey.foreignSkills.managedCall, undefined, 'cannot bind managedCall to another plugin op');
  assert.equal(byKey.foreignConsole.managedCall, undefined, 'cannot bind managedCall to console op');
  assert.deepEqual(byKey.ownManaged.managedCall, { method: 'POST', path: '/api/plugins/probe-b/own', key: 'value' });
  await t.close();
});

test('nested visibility on recordFields is rejected in both plugin.yaml and runtime declare', async () => {
  const t = await testHost();
  const badDir = packageSource('bad-nested-vis', `name: Bad Nested Visibility
configuration:
  - key: routes
    kind: records
    recordFields:
      - key: name
        kind: string
      - key: internalNote
        kind: string
        visibility: private
`, 'export default () => ({ name: "bad-nested-vis", start() {} });');
  const res = await fetch(`${t.host.url}/api/plugins/install`, installBody(badDir));
  assert.equal(res.status, 400);

  const ownership = configOwnership(t.host.runtime.get('config'));
  assert.throws(() => ownership.declare({
    scope: 'plugin:nested-runtime',
    owner: 'nested-runtime',
    fields: [{
      key: 'items',
      kind: 'records',
      recordFields: [{ key: 'secretNote', kind: 'string', visibility: 'private' }],
    }],
  }), /recordFields.*visibility/);
  await t.close();
});
