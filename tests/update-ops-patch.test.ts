import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { prepareInputs } from '../src/core/approval-inputs.ts';
import { check, memberInput, object, openapi, type Schema } from '../src/core/ops.ts';
import type { Events } from '../src/runtime/runtime.ts';
import type { Member } from '../src/core/types.ts';
import type { Card } from '../src/sdk/contracts.ts';
import { runSessionMcp, testHost, until } from './helpers.ts';

type T = Awaited<ReturnType<typeof testHost>>;

async function countEvents<K extends keyof Events>(host: T, event: K) {
  let count = 0;
  await host.host.runtime.load({
    name: `spy-${String(event)}-${Math.random().toString(36).slice(2, 8)}`,
    start(ctx) { ctx.on(event, () => { count++; }); },
  });
  return { get count() { return count; }, reset() { count = 0; } };
}

const blackPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==';
const pluginMembersFixture = fileURLToPath(new URL('./fixtures/plugin-members', import.meta.url));

async function hostlet(t: T, topicId: string, memberId: string) {
  const servers = await runSessionMcp(t.host.runtime, { topicId, member: t.members.get(memberId)! });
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

async function req(t: T, method: string, path: string, body?: object) {
  const res = await fetch(`${t.host.url}${path}`, body === undefined
    ? { method }
    : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
}

test('ops schema supports anyOf required branches across check, memberInput, openapi and approval fill', () => {
  const schema: Schema = {
    ...object({
      topic: { type: 'string' },
      id: { type: 'string' },
      name: { type: 'string' },
      token: { type: 'string', secret: true },
    }),
    anyOf: [{ required: ['id'] }, { required: ['name', 'token'] }],
  };

  assert.equal(check(schema, { id: 'item_1' }), undefined);
  assert.equal(check(schema, { name: 'A', token: 'sec' }), undefined);
  assert.equal(check(schema, { id: 'item_1', name: 'A', token: 'sec' }), undefined);
  assert.equal(check(schema, {}), '缺少 id，或同时提供 name、token');
  assert.equal(check(schema, { name: 'A' }), '缺少 id，或同时提供 name、token');
  assert.equal(check(schema, { id: 123 }), 'id 要是一段文字');
  assert.match(check(schema, { id: 'item_1', extra: true })!, /没有 extra 这个参数/);

  const forMember = memberInput(schema, { topic: 'topic' });
  assert.deepEqual(forMember.anyOf, [{ required: ['id'] }, { required: ['name'] }]);

  const doc = openapi(
    [{ name: 'demo', about: 'demo' }],
    [{ name: 'demo.save', about: 'save', input: schema, http: ['POST', '/api/demo/:topic'] }],
    { title: 'test', version: '0.0.0' },
  ) as any;
  const body = doc.paths['/api/demo/{topic}'].post.requestBody;
  assert.equal(body.required, true);
  assert.deepEqual(body.content['application/json'].schema.anyOf, [{ required: ['id'] }, { required: ['name', 'token'] }]);

  const pending = prepareInputs(schema, { name: 'A' }, [{ path: '/token', required: true }], undefined, undefined);
  assert.equal(check(pending.schema, pending.args, '', true), undefined);
  const submitted = prepareInputs(schema, { name: 'A' }, [{ path: '/token', required: true }], undefined, undefined, { '/token': 'filled-secret' });
  assert.equal(check(submitted.schema, submitted.args, '', true), undefined);
  assert.equal(submitted.args.token, 'filled-secret');
});

test('members.save patches existing agent and plugin members by id without losing fields and validates before approval', async (t) => {
  const picture = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==';
  const host = await testHost();
  let active = host;
  t.after(() => active.close());

  const apiKey = (await req(host, 'POST', '/api/keys', {
    name: 'Fixture', protocol: 'openai', endpoint: 'https://api.example.test/v1', apiKey: 'sk-fixture',
  })).body.id as string;

  const ann = host.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = host.members.save({
    name: 'Pat',
    handle: 'pat',
    adapter: 'echo',
    options: { model: 'echo-v2', contextWindow: '128000' },
    env: { CUSTOM_FLAG: '1' },
    key: apiKey,
    color: { primary: '#336699' },
    avatarPng: picture,
    enabled: false,
  });

  // HTTP: creating without adapter fails schema validation immediately.
  const noAdapter = await req(host, 'POST', '/api/members', { name: 'NoAdapter' });
  assert.equal(noAdapter.status, 400);
  assert.match(noAdapter.body.error, /缺少 id，或同时提供 name、adapter/);

  // HTTP: unknown id returns 404 instead of silently creating a new member; owner id is directed to members.owner_set.
  const unknown = await req(host, 'POST', '/api/members', { id: 'mem_missing', enabled: true });
  assert.equal(unknown.status, 404);
  const ownerEdit = await req(host, 'POST', '/api/members', { id: 'owner', name: 'NotAgent' });
  assert.equal(ownerEdit.status, 400);
  assert.match(ownerEdit.body.error, /members\.owner_set/);
  assert.equal(host.members.list().filter((m) => m.kind === 'agent').length, 2);

  // HTTP: renaming preserves handle, adapter, options, env, key, color, picture and enabled.
  const renamed = await req(host, 'POST', '/api/members', { id: pat.id, name: 'Pat Prime' });
  assert.equal(renamed.status, 200);
  assert.deepEqual(renamed.body, {
    ...pat,
    name: 'Pat Prime',
  });

  // HTTP: clearing optional fields with explicit null clears only those fields and keeps everything else.
  const clearedByNull = await req(host, 'POST', '/api/members', { id: pat.id, key: null, color: null, avatarPng: null, env: null });
  assert.equal(clearedByNull.status, 200);
  assert.equal(clearedByNull.body.key, undefined);
  assert.equal(clearedByNull.body.color, undefined);
  assert.equal(clearedByNull.body.avatarPath, undefined);
  assert.equal(clearedByNull.body.env, undefined);
  assert.deepEqual(clearedByNull.body.options, pat.options);
  assert.equal(clearedByNull.body.handle, 'pat');

  // Restore color/picture/env so subsequent approval check verifies full preservation too.
  assert.equal((await req(host, 'POST', '/api/members', { id: pat.id, color: pat.color, avatarPng: picture, env: pat.env })).status, 200);

  // Empty PATCH (only id): true no-op returning existing member without emitting members.changed.
  const memberEvents = await countEvents(host, 'members.changed');
  const emptyAgentPatch = await req(host, 'POST', '/api/members', { id: pat.id });
  assert.equal(emptyAgentPatch.status, 200);
  assert.equal(emptyAgentPatch.body.name, 'Pat Prime');
  assert.equal(memberEvents.count, 0);

  // Plugin member: partial update without name or handle keeps original name and handle; empty PATCH is no-op; color: null clears override.
  assert.equal((await req(host, 'POST', '/api/plugins/install', { source: { kind: 'local-directory', path: pluginMembersFixture } })).status, 200);
  const west = host.members.get('account-fixture:west')!;
  const pluginPatched = await req(host, 'POST', '/api/members', { id: west.id, color: { primary: '#127869' } });
  assert.equal(pluginPatched.status, 200);
  assert.equal(pluginPatched.body.name, west.name);
  assert.equal(pluginPatched.body.handle, west.handle);
  assert.deepEqual(pluginPatched.body.color, { primary: '#127869' });
  memberEvents.reset();
  assert.equal((await req(host, 'POST', '/api/members', { id: west.id })).status, 200);
  assert.equal(memberEvents.count, 0);
  const pluginColorCleared = await req(host, 'POST', '/api/members', { id: west.id, color: null });
  assert.equal(pluginColorCleared.status, 200);
  assert.deepEqual(pluginColorCleared.body.color, west.color);
  // Re-apply color override so restart persistence check below verifies it.
  assert.equal((await req(host, 'POST', '/api/members', { id: west.id, color: { primary: '#127869' } })).status, 200);

  // Member host_invoke approval flow: { id: '@pat', enabled: true } succeeds end-to-end.
  const topic = host.topics.create({ title: 'Member patch approval' });
  const tool = await hostlet(host, topic.id, ann.id);
  const badCreate = await tool('host_invoke', { name: 'members.save', args: { name: 'MissingAdapter' }, why: 'Try invalid create' });
  assert.equal(badCreate.isError, true);
  assert.match(badCreate.text, /缺少 id，或同时提供 name、adapter/);

  const badBlankName = await tool('host_invoke', { name: 'members.save', args: { id: '@pat', name: '   ' }, why: 'Try blank name' });
  assert.equal(badBlankName.isError, true);
  assert.match(badBlankName.text, /名字不能为空/);
  assert.deepEqual(host.host.runtime.get('cards').pending({ topicId: topic.id }), []);

  const asked = await tool('host_invoke', { name: 'members.save', args: { id: '@pat', enabled: true }, why: 'Re-enable Pat' });
  assert.equal(asked.isError, false, asked.text);
  const [proposal] = host.host.runtime.get('cards').pending({ topicId: topic.id });
  assert.ok(proposal);
  const card = proposal.parts[0] as Card;
  assert.equal(card.items?.[0]?.fields?.find((f) => f.label === '目标')?.value, 'Pat Prime（@pat）');
  assert.equal(card.items?.[0]?.fields?.find((f) => f.label === '影响')?.value, '启用成员');

  const answered = await req(host, 'POST', `/api/cards/${proposal.id}/answer`, { rev: card.rev, approved: true });
  assert.equal(answered.status, 200);
  await until(() => (host.messages.stored(proposal.id)?.parts[0] as Card | undefined)?.outcome?.ok === true, 'members.save approval outcome');

  const updated = host.members.get(pat.id)!;
  assert.equal(updated.enabled, true);
  assert.equal(updated.name, 'Pat Prime');
  assert.equal(updated.handle, 'pat');
  assert.equal(updated.adapter, 'echo');
  assert.deepEqual(updated.options, pat.options);
  assert.deepEqual(updated.env, pat.env);
  assert.deepEqual(updated.color, pat.color);
  assert.equal(updated.avatarPath, pat.avatarPath);

  // Persistence across host restart: patched agent and plugin member keep all preserved and updated fields.
  const home = host.home;
  await host.close(true);
  active = await testHost(home);
  assert.deepEqual(active.members.get(pat.id), updated);
  const restartedWest = active.members.get(west.id)!;
  assert.equal(restartedWest.name, west.name);
  assert.equal(restartedWest.handle, west.handle);
  assert.deepEqual(restartedWest.color, { primary: '#127869' });
});

test('members.owner_set patches single fields without requiring full profile', async (t) => {
  const host = await testHost();
  let active = host;
  t.after(() => active.close());

  const initial = await req(host, 'PUT', '/api/owner', { name: 'Lang', handle: 'lang', avatarPng: blackPng });
  assert.equal(initial.status, 200);
  assert.ok(initial.body.avatarPath);

  const nameOnly = await req(host, 'PUT', '/api/owner', { name: 'Lang Updated' });
  assert.equal(nameOnly.status, 200);
  assert.deepEqual(nameOnly.body, { name: 'Lang Updated', handle: 'lang', avatarPath: initial.body.avatarPath });

  const handleOnly = await req(host, 'PUT', '/api/owner', { handle: 'lang_new' });
  assert.equal(handleOnly.status, 200);
  assert.deepEqual(handleOnly.body, { name: 'Lang Updated', handle: 'lang_new', avatarPath: initial.body.avatarPath });

  const clearAvatar = await req(host, 'PUT', '/api/owner', { avatarPng: null });
  assert.equal(clearAvatar.status, 200);
  assert.deepEqual(clearAvatar.body, { name: 'Lang Updated', handle: 'lang_new' });

  const blankName = await req(host, 'PUT', '/api/owner', { name: '   ' });
  assert.equal(blankName.status, 400);

  const configEvents = await countEvents(host, 'config.changed');
  const emptyOwnerPatch = await req(host, 'PUT', '/api/owner', {});
  assert.equal(emptyOwnerPatch.status, 200);
  assert.deepEqual(emptyOwnerPatch.body, { name: 'Lang Updated', handle: 'lang_new' });
  assert.equal(configEvents.count, 0);
});

test('keys.save patches existing keys by id without wiping endpoint and rejects missing id or create fields', async (t) => {
  const host = await testHost();
  let active = host;
  t.after(() => active.close());

  const missingSecret = await req(host, 'POST', '/api/keys', { name: 'NoSecret', protocol: 'openai' });
  assert.equal(missingSecret.status, 400);
  assert.match(missingSecret.body.error, /缺少 id，或同时提供 name、protocol、apiKey/);

  const created = await req(host, 'POST', '/api/keys', {
    name: 'Gateway', protocol: 'openai', endpoint: 'https://gateway.example.test/v1', apiKey: 'sk-first',
  });
  assert.equal(created.status, 200);
  const keyId = created.body.id as string;

  const missingId = await req(host, 'POST', '/api/keys', { id: 'key_missing', name: 'Ghost' });
  assert.equal(missingId.status, 404);

  // Patching only name preserves protocol, endpoint and stored apiKey.
  const renamed = await req(host, 'POST', '/api/keys', { id: keyId, name: 'Gateway Renamed' });
  assert.equal(renamed.status, 200);
  assert.deepEqual(renamed.body, {
    id: keyId, name: 'Gateway Renamed', protocol: 'openai', endpoint: 'https://gateway.example.test/v1',
  });
  assert.equal(JSON.parse(readFileSync(join(host.home, 'secrets', 'keys.json'), 'utf8'))[keyId], 'sk-first');

  // Patching only apiKey preserves name, protocol and endpoint.
  const rotated = await req(host, 'POST', '/api/keys', { id: keyId, apiKey: 'sk-second' });
  assert.equal(rotated.status, 200);
  assert.deepEqual(rotated.body, renamed.body);
  assert.equal(JSON.parse(readFileSync(join(host.home, 'secrets', 'keys.json'), 'utf8'))[keyId], 'sk-second');

  // Empty PATCH (only id) is a true no-op and does not trigger key.changed / instance restarts.
  const keyEvents = await countEvents(host, 'key.changed');
  const emptyKeyPatch = await req(host, 'POST', '/api/keys', { id: keyId });
  assert.equal(emptyKeyPatch.status, 200);
  assert.deepEqual(emptyKeyPatch.body, renamed.body);
  assert.equal(keyEvents.count, 0);

  // Explicit null clears endpoint (as does empty string).
  const clearedByNull = await req(host, 'POST', '/api/keys', { id: keyId, endpoint: null });
  assert.equal(clearedByNull.status, 200);
  assert.deepEqual(clearedByNull.body, { id: keyId, name: 'Gateway Renamed', protocol: 'openai' });

  // Re-set endpoint and verify explicit empty string also clears it.
  assert.equal((await req(host, 'POST', '/api/keys', { id: keyId, endpoint: 'https://gateway.example.test/v2' })).status, 200);
  const clearedEndpoint = await req(host, 'POST', '/api/keys', { id: keyId, endpoint: '' });
  assert.equal(clearedEndpoint.status, 200);
  assert.deepEqual(clearedEndpoint.body, { id: keyId, name: 'Gateway Renamed', protocol: 'openai' });
});

test('mcp.save and mcp.topic_save patch existing servers without target and validate before approval', async (t) => {
  const host = await testHost();
  let active = host;
  t.after(() => active.close());

  const ann = host.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = host.topics.create({ title: 'MCP patch' });
  const tool = await hostlet(host, topic.id, ann.id);

  // Global HTTP and stdio MCP servers.
  assert.equal((await req(host, 'POST', '/api/mcp', {
    name: 'docs', target: 'https://docs.example.test/mcp', description: 'Initial', env: 'Authorization=Bearer s1',
  })).status, 200);
  assert.equal((await req(host, 'POST', '/api/mcp', {
    name: 'local-tool', target: '"/opt/my tool/bin" --flag "two words"', env: 'API_KEY=k1',
  })).status, 200);

  // Patch description only on HTTP server: keeps url, headers and enabled.
  assert.equal((await req(host, 'POST', '/api/mcp', { name: 'docs', description: 'Updated docs' })).status, 200);
  // Combine toggle + description on stdio server: updates both and keeps exact command, args and env.
  assert.equal((await req(host, 'POST', '/api/mcp', { name: 'local-tool', toggle: false, description: 'Paused stdio' })).status, 200);

  const mcpList = (await req(host, 'GET', '/api/mcp')).body.external as any[];
  const docs = mcpList.find((s) => s.name === 'docs');
  const local = mcpList.find((s) => s.name === 'local-tool');
  assert.deepEqual([docs.url, docs.description, docs.enabled, docs.headers], ['https://docs.example.test/mcp', 'Updated docs', true, ['Authorization']]);
  assert.deepEqual([local.command, local.args, local.description, local.enabled, local.env], ['/opt/my tool/bin', ['--flag', 'two words'], 'Paused stdio', false, ['API_KEY']]);

  // Empty PATCH on MCP is a true no-op; description: null clears description.
  const mcpEvents = await countEvents(host, 'mcp.changed');
  assert.equal((await req(host, 'POST', '/api/mcp', { name: 'docs' })).status, 200);
  assert.equal(mcpEvents.count, 0);
  assert.equal((await req(host, 'POST', '/api/mcp', { name: 'docs', description: null })).status, 200);
  const docsCleared = ((await req(host, 'GET', '/api/mcp')).body.external as any[]).find((s) => s.name === 'docs');
  assert.equal(docsCleared.description, undefined);
  assert.equal(docsCleared.url, 'https://docs.example.test/mcp');

  // Topic MCP incremental edit without target.
  assert.equal((await req(host, 'POST', `/api/topics/${topic.id}/mcp`, {
    name: 'topic-srv', target: 'https://topic.example.test/mcp', description: 'v1', env: 'X-Key=v1',
  })).status, 200);
  assert.equal((await req(host, 'POST', `/api/topics/${topic.id}/mcp`, {
    name: 'topic-srv', description: 'v2',
  })).status, 200);
  const topicServers = JSON.parse(readFileSync(join(topic.dir, 'mcp.json'), 'utf8')) as any[];
  assert.deepEqual(topicServers[0], {
    name: 'topic-srv', description: 'v2', enabled: true, url: 'https://topic.example.test/mcp', headers: ['X-Key'],
  });

  // Member pre-approval validation rejects missing target on create and invalid names immediately.
  const noTarget = await tool('host_invoke', { name: 'mcp.save', args: { name: 'brand-new', description: 'no target' }, why: 'Add' });
  assert.equal(noTarget.isError, true);
  assert.match(noTarget.text, /填它的地址/);

  const badName = await tool('host_invoke', { name: 'mcp.save', args: { name: 'bad name!', target: 'https://example.test' }, why: 'Add' });
  assert.equal(badName.isError, true);
  assert.match(badName.text, /名字只能用/);

  const topicNoTarget = await tool('host_invoke', { name: 'mcp.topic_save', args: { name: 'topic-new', description: 'no target' }, why: 'Add' });
  assert.equal(topicNoTarget.isError, true);
  assert.match(topicNoTarget.text, /填它的地址/);
  assert.deepEqual(host.host.runtime.get('cards').pending({ topicId: topic.id }), []);
});

test('members.prompt_set, host.plugin_install and topics.ref_add reject incomplete arguments before approval', async (t) => {
  const host = await testHost();
  let active = host;
  t.after(() => active.close());

  const ann = host.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = host.topics.create({ title: 'Pre-approval validation' });
  const other = host.topics.create({ title: 'Other topic' });
  const tool = await hostlet(host, topic.id, ann.id);

  // members.prompt_set requires text (prevents accidental blank wipe) and member for persona.
  const noText = await tool('host_invoke', { name: 'members.prompt_set', args: { edit: 'rules' }, why: 'Missing text' });
  assert.equal(noText.isError, true);
  assert.match(noText.text, /缺少 text/);

  const noMember = await tool('host_invoke', { name: 'members.prompt_set', args: { edit: 'persona', text: 'hello' }, why: 'Missing member' });
  assert.equal(noMember.isError, true);
  assert.match(noMember.text, /指定 member/);

  // host.plugin_install requires package for npm and path for local sources before approval.
  const noNpmPkg = await tool('host_invoke', { name: 'host.plugin_install', args: { source: { kind: 'npm' } }, why: 'Missing package' });
  assert.equal(noNpmPkg.isError, true);
  assert.match(noNpmPkg.text, /package/);

  const noLocalPath = await tool('host_invoke', { name: 'host.plugin_install', args: { source: { kind: 'local-directory' } }, why: 'Missing path' });
  assert.equal(noLocalPath.isError, true);
  assert.match(noLocalPath.text, /path/);

  // topics.ref_add requires exactly one of path or topicId before out-of-reach approval.
  const noRef = await tool('host_invoke', { name: 'topics.ref_add', args: { id: other.id }, why: 'Missing ref target' });
  assert.equal(noRef.isError, true);
  assert.match(noRef.text, /path.*topicId/);

  assert.deepEqual(host.host.runtime.get('cards').pending({ topicId: topic.id }), []);
});

test('topics.update, notes.update, schedule.update and schedule.event_update support null clears and empty-PATCH no-op', async (t) => {
  const host = await testHost();
  t.after(() => host.close());

  const ann = host.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const parent = host.topics.create({ title: 'Parent' });
  const child = host.topics.create({ title: 'Child', parentId: parent.id, routing: { mode: 'fix', target: ann.id } });
  host.topics.update(child.id, { members: [ann.id] });

  // topics.update: empty PATCH is no-op; null clears parentId and members; recent clears a fixed routing.
  const logsBefore = host.topics.log(50).length;
  const emptyTopic = await req(host, 'PATCH', `/api/topics/${child.id}`, {});
  assert.equal(emptyTopic.status, 200);
  assert.equal(host.topics.log(50).length, logsBefore);

  const clearedTopic = await req(host, 'PATCH', `/api/topics/${child.id}`, { parentId: null, members: null, routing: { mode: 'recent' } });
  assert.equal(clearedTopic.status, 200);
  assert.equal(clearedTopic.body.parentId, null);
  assert.deepEqual(clearedTopic.body.members, []);
  assert.deepEqual(clearedTopic.body.routing, { mode: 'recent' });

  // notes.update: empty PATCH is no-op without bumping version.
  const createdNote = await req(host, 'POST', '/api/notes', { text: 'Initial note', topicId: child.id });
  assert.equal(createdNote.status, 200);
  const noteId = createdNote.body.id as string;
  const emptyNote = await req(host, 'PATCH', `/api/notes/${noteId}`, {});
  assert.equal(emptyNote.status, 200);
  assert.equal(emptyNote.body.conflict, false);
  assert.equal(emptyNote.body.note.version, 1);
  assert.equal(emptyNote.body.note.updatedAt, createdNote.body.updatedAt);

  // schedule.update & schedule.event_update: empty PATCH is no-op.
  const task = await req(host, 'POST', '/api/schedule/tasks', {
    when: { kind: 'daily', time: '09:00' }, op: 'schedule.remind', args: { id: child.id, content: 'ping' }, topicId: child.id,
  });
  assert.equal(task.status, 200);
  const emptyTask = await req(host, 'PATCH', `/api/schedule/tasks/${task.body.id}`, {});
  assert.equal(emptyTask.status, 200);
  assert.deepEqual(emptyTask.body, task.body);

  const evt = await req(host, 'POST', '/api/schedule/events', {
    title: 'Milestone', startDate: '2026-12-10', topicId: child.id,
  });
  assert.equal(evt.status, 200);
  const emptyEvt = await req(host, 'PATCH', `/api/schedule/events/${evt.body.id}`, {});
  assert.equal(emptyEvt.status, 200);
  assert.equal(emptyEvt.body.updatedAt, evt.body.updatedAt);

  // MCP tools/list and host_api_info expose the refreshed incremental-PATCH/null-clear descriptions.
  const mcpTools = await host.host.runtime.get('tools').probe('hostlet');
  const topicUpdateTool = mcpTools.find((one) => one.name === 'topic_update');
  assert.ok(topicUpdateTool);
  assert.match(topicUpdateTool.description, /增量修改.*null/);
  const topicProps = (topicUpdateTool.inputSchema as any)?.properties;
  assert.deepEqual(topicProps.parentId.type, ['string', 'null']);
  assert.deepEqual(topicProps.members.type, ['array', 'null']);
  assert.equal(topicProps.routing.oneOf.length, 2);
  const memoryUpdateTool = mcpTools.find((one) => one.name === 'memory_update');
  assert.ok(memoryUpdateTool);
  assert.match(memoryUpdateTool.description, /增量修改.*无变更不升版本/);

  const tool = await hostlet(host, child.id, ann.id);
  const membersInfo = await tool('host_api_info', { name: 'members.save' });
  assert.match(membersInfo.text, /可选字段传 null 清空.*无变更则直接返回原记录/);
  assert.match(membersInfo.text, /"anyOf"/);
  const mcpInfo = await tool('host_api_info', { name: 'mcp.save' });
  assert.match(mcpInfo.text, /新增时必填；编辑已有服务时省略保留原值/);
  assert.match(mcpInfo.text, /也可与其他字段一起更新/);
  const eventUpdateInfo = await tool('host_api_info', { name: 'schedule.event_update' });
  assert.match(eventUpdateInfo.text, /省略保留原值，传 null 清除提醒/);
});
