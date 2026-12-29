import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { revealCommand } from '#platform';
import { MENTION_MARK } from '../src/core/mentions.ts';
import type { PluginMember } from '../src/core/members.ts';
import { referenceMark } from '../src/core/messages.ts';
import { refResource, topicPathResource, topicResource, workResource } from '../src/core/resource.ts';
import { HttpError } from '../src/core/entry.ts';
import { Phase } from '../src/sdk/hooks.ts';
import type { Plugin } from '../src/runtime/runtime.ts';
import type { Message, Work, WorkOp } from 'hostlet/sdk';
import type { MemoryStatus } from 'hostlet/sdk';
import { pauseTurnInput, plainFetch, mention, registerTestNotifier, runSessionInit, runSessionMcp, runSessionPrepare, runTurnInit, testDirectory, testHost, until, writePluginSettings, topicContext } from './helpers.ts';

/** Call the MCP address the host would hand to this member's CLI. */
async function mcp(t: Awaited<ReturnType<typeof testHost>>, topicId: string, memberId: string) {
  const member = t.members.get(memberId)!;
  const servers = await runSessionMcp(t.host.runtime, { topicId, member });
  const call = async (server: string, method: string, params: unknown = {}) => {
    const { url, headers } = servers.find((s) => s.name === server)!;
    const res = await fetch(url!, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return ((await res.json()) as { result: any }).result;
  };
  const tool = async (server: string, name: string, args: unknown = {}) => {
    const result = await call(server, 'tools/call', { name, arguments: args });
    return { text: result.content[0].text as string, isError: result.isError === true };
  };
  const invoke = (name: string, args: object = {}) => tool('hostlet', 'host_invoke', { name, args });
  return { servers, call, tool, invoke };
}

test('each group of tools is its own MCP server; a call is attributed to the member the address was made for', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'plain' });
  const topic = t.topics.create({ title: 't' });
  const client = await mcp(t, topic.id, ann.id);
  assert.deepEqual(client.servers.map((s) => s.name).sort(), ['hostlet', 'plans']);
  const listed = await client.call('hostlet', 'tools/list');
  assert.deepEqual(listed.tools.map((tool: { name: string }) => tool.name), [
    'topic_tree', 'topic_create', 'topic_update', 'topic_about', 'topic_summary', 'post_to_topic',
    'job_start', 'wake_later', 'topic_read', 'message_get', 'post_message', 'defer_message', 'ask_choice',
    'host_apis', 'host_api_info', 'host_invoke',
    'skill_read', 'memory_note', 'memory_update', 'memory_search', 'memory_get', 'handoff_now',
  ]);

  // What the host is like now is an operation of the host: a member is told about itself, a person only where things are.
  const status = JSON.parse((await client.tool('hostlet', 'host_invoke', { name: 'host.status' })).text);
  assert.equal(status.you.name, 'Ann');
  assert.equal(status.topic.id, topic.id);
  assert.deepEqual(Object.keys(status), ['you', 'yourAdapter', 'topic', 'work', 'paths', 'retention'], 'plugins and tools each have an operation of their own');
  assert.ok(!JSON.stringify(status).includes('secrets'), 'no secrets in the status');
  assert.deepEqual(Object.keys(await (await fetch(`${t.host.url}/api/host/status`)).json() as object), ['paths', 'retention']);

  // A message posted through the tool is in the history at once and wakes whoever it addresses.
  await client.tool('hostlet', 'post_message', { content: '@pat 进度：一半了' });
  await until(() => t.a2a.live(topic.id).length === 0 && t.history(topic.id).length === 2, 'pat to answer');
  assert.equal(t.history(topic.id)[0], 'ann: @pat 进度：一半了');
  assert.match((await client.tool('hostlet', 'host_invoke', { name: 'host.events' })).text, /^\[.+\] members: 成员 Pat 被添加或修改$/m);
  assert.equal(((await (await fetch(`${t.host.url}/api/host/events?limit=1`)).json()) as { type: string }[]).length, 1);
  assert.ok((await client.tool('hostlet', 'nope')).isError);
  void pat;
  await t.close();
});

test('a mounted MCP handler shares the platform route, caller authentication, probe and service names', async (test) => {
  const t = await testHost();
  const tools = t.host.runtime.get('tools');
  const entry = t.host.runtime.get('entry');
  const server = 'images';
  const url = `${entry.url}/mcp/${server}`;
  const image = { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' };
  const schema = { type: 'object', properties: {} };
  const catalog = [{ name: 'render', description: 'Render an image', inputSchema: schema }];
  const calls: { body: unknown; caller: unknown; version?: string }[] = [];
  const topic = t.topics.create({ title: 'Images' });
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const handler: Parameters<typeof tools.mount>[1] = {
    plugin: 'fixture-images', tools: () => catalog,
    async handle(body, caller, { protocolVersion }) {
      calls.push({ body, caller, version: protocolVersion });
      const message = body as { id: number; method: string };
      if (message.method === 'empty') return undefined;
      const result = message.method === 'tools/list' ? { tools: catalog } : { content: [image] };
      return { jsonrpc: '2.0', id: message.id, result };
    },
  };
  const register = () => tools.register(server, { name: 'render', description: '', input: {}, run: () => '' });
  const declare = () => entry.op({ name: 'fixture.images', about: '', http: ['GET', '/api/fixture/images'],
    agent: true, tool: { server, name: 'render' }, run: () => '' });
  const unregister = register();
  assert.throws(() => tools.mount(server, handler), /already registered/);
  unregister();
  const undeclare = declare();
  assert.throws(() => tools.mount(server, handler), /already registered/);
  undeclare();
  await t.host.runtime.load({ name: 'fixture-images', title: 'Image fixture',
    start(ctx) { ctx.effect(tools.mount(server, handler)); } });
  assert.throws(() => tools.mount(server, handler), /already registered/);
  assert.throws(register, /already mounted/);
  assert.throws(declare, /already mounted/);

  const { servers } = await mcp(t, topic.id, member.id);
  const headers = servers.find((s) => s.name === server)!.headers!;
  const request = (method: string, id?: number) => ({ jsonrpc: '2.0', id, method });
  const post = (auth: Record<string, string>, body: unknown) => plainFetch(url, { method: 'POST',
    headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify(body) });
  assert.equal((await post({}, request('tools/call', 1))).status, 403);
  assert.equal(calls.length, 0);
  const result = await post({ ...headers, 'MCP-Protocol-Version': '2025-06-18' }, request('tools/call', 2));
  assert.deepEqual(await result.json(), { jsonrpc: '2.0', id: 2, result: { content: [image] } });
  assert.deepEqual(calls[0], { body: request('tools/call', 2), caller: { topicId: topic.id, member }, version: '2025-06-18' });
  for (const body of [request('notifications/initialized'), request('empty', 3)]) {
    const accepted = await post(headers, body);
    assert.equal(accepted.status, 202);
    assert.equal(await accepted.text(), '');
  }
  const listed = await (await fetch(`${entry.url}/api/mcp`)).json() as { host: ReturnType<typeof tools.servers> };
  assert.deepEqual(listed.host.find((group) => group.server === server)?.tools, [
    { ...catalog[0], source: { plugin: 'fixture-images', title: 'Image fixture' } },
  ]);
  const reserved = await fetch(`${entry.url}/api/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: server, target: 'http://127.0.0.1:1/mcp' }) });
  assert.equal(reserved.status, 400);

  const regularFetch = globalThis.fetch;
  let checkedProbe = false;
  const interceptor = test.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    if (input === url && JSON.parse(String(init!.body)).method === 'initialize') {
      const probeHeaders = init!.headers as Record<string, string>;
      for (const body of [request('tools/call', 4), [request('tools/list', 5), request('tools/call')]]) {
        assert.equal((await post(probeHeaders, body)).status, 403);
      }
      checkedProbe = true;
    }
    return regularFetch(input, init);
  });
  const probe = await fetch(`${entry.url}/api/mcp/${server}/probe`, { method: 'POST' });
  assert.deepEqual(await probe.json(), { tools: catalog });
  assert.ok(checkedProbe);
  assert.deepEqual(calls.slice(3).map(({ body, caller }) => [(body as { method: string }).method, caller]), [
    ['initialize', undefined], ['notifications/initialized', undefined], ['tools/list', undefined],
  ]);
  interceptor.mock.restore();

  await t.host.runtime.disable('fixture-images');
  assert.equal((await post(headers, request('tools/list', 6))).status, 404);
  assert.ok(!tools.servers().some((group) => group.server === server));
  declare()();
  await t.close();
});

test('member tools and inbox excerpts show mention text without its composer marker', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'test' });
  t.a2a.hold(true);
  const supplied = await fetch(`${t.host.url}/api/topics/${topic.id}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: 'plain text', targets: ['mem_missing'] }),
  });
  assert.equal(supplied.status, 400, 'channel sends refuse explicitly named recipients that do not exist');
  const { message } = t.say(topic.id, `first line\nask ${mention('ann')} for help`);
  assert.equal(t.inbox(ann.id)[0]?.excerpt, 'ask @ann for help');
  const client = await mcp(t, topic.id, ann.id);
  const read = await client.tool('hostlet', 'topic_read');
  const get = await client.tool('hostlet', 'message_get', { ids: [message.id] });
  for (const result of [read, get]) {
    assert.equal(result.isError, false);
    assert.match(result.text, /ask @ann for help/);
    assert.ok(!result.text.includes(MENTION_MARK));
  }
  await t.close();
});

test('reading the topic through the tool settles what waited for the member to read', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'plain' });
  const topic = t.topics.create({ title: 't' });
  const work = t.say(topic.id, `${mention('pat')} work\n!slow 80`).message;
  await until(() => t.a2a.live(topic.id).length === 1, 'pat to start');
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: ann.id }, content: '@pat 看一下这个', replyTo: work.id });
  assert.equal(t.a2a.unread(topic.id).length, 1, 'an invoke waits for pat');
  const client = await mcp(t, topic.id, pat.id);
  assert.match((await client.tool('hostlet', 'topic_read')).text, /看一下这个/);
  assert.equal(t.a2a.unread(topic.id).length, 1, 'reading it does not claim it: it still waits for pat');
  await until(() => t.a2a.turns(topic.id).length === 2 && t.a2a.live(topic.id).length === 0, 'the waiting message to get its own turn');
  assert.equal(t.a2a.unread(topic.id).filter((u) => u.memberId !== 'owner').length, 0, 'the turn that receives it settles it');
  await t.close();
});

test('the member tools refuse a2a.retry', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'only the owner can retry' });
  t.say(topic.id, `${mention('ann')} first\n!fail`);
  await until(() => t.a2a.turns(topic.id)[0]?.status === 'failed', 'a retryable failure');
  const [turn] = t.a2a.turns(topic.id);
  const client = await mcp(t, topic.id, ann.id);
  const result = await client.tool('hostlet', 'host_invoke', { name: 'a2a.retry', args: { id: topic.id, replyId: turn!.replyId, turnId: turn!.id } });
  assert.equal(result.isError, true);
  assert.match(result.text, /a2a\.retry 不给成员/);
  assert.equal(t.a2a.turns(topic.id).length, 1);
  await t.close();
});

test('a background job outlives the turn and wakes the member on the main line linked to its source floor', async (test) => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const client = await mcp(t, topic.id, ann.id);
  const resume = pauseTurnInput(t);
  test.after(resume);
  const root = t.say(topic.id, `${mention('ann')} 启动任务\n!say NO_REPLY`).message;
  writeFileSync(join(topic.dir, 'fixture-job.cjs'), `
const { existsSync } = require('node:fs');
const timer = setInterval(() => {
  if (!existsSync('release-job')) return;
  clearInterval(timer);
  console.log('job-output');
}, 50);
`);
  const command = 'node fixture-job.cjs';
  const started = await client.tool('hostlet', 'job_start', { command, note: '然后汇报' });
  assert.match(started.text, /已启动/);
  const positioned = t.messages.page(topic.id).find((message) => message.from.id === 'background')!;
  assert.deepEqual([positioned.thread, positioned.replyTo], [null, null]);
  assert.ok(positioned.parts.some((part) => part.type === 'reference' && part.dir === 'in' && part.address === `chat-${topic.id}/${root.id}`));
  assert.deepEqual(positioned.to, []);
  assert.match(positioned.content, /^@ann 触发了后台命令\n\n备注：然后汇报\n\n后台命令运行中/);
  assert.equal(JSON.parse((await client.tool('hostlet', 'host_invoke', { name: 'instances.jobs' })).text).length, 1);
  resume();
  await until(() => t.a2a.live(topic.id).length === 0, 'the originating turn to finish while the job is running');
  writeFileSync(join(topic.dir, 'release-job'), '');
  await until(() => t.history(topic.id).length === 4 && t.a2a.live(topic.id).length === 0, 'the result and the reply to it');
  const [, result, receipt, reply] = t.messages.page(topic.id);
  assert.deepEqual([receipt!.content, receipt!.read, receipt!.to, receipt!.replyTo], ['', [root.id], [], root.id]);
  assert.equal(result!.id, positioned.id);
  assert.equal(result!.replyTo, null);
  assert.ok(result!.parts.some((part) => part.type === 'reference' && part.dir === 'in' && part.address === `chat-${topic.id}/${root.id}`));
  assert.match(result!.content, /后台任务结束.*退出码 0/);
  assert.match(result!.content, /输出（末尾部分）：\n```\njob-output/);
  assert.match(result!.content, /然后汇报/);
  assert.deepEqual([result!.thread, result!.to, reply!.thread, reply!.replyTo, reply!.read], [null, [ann.id], null, null, [result!.id]]);
  await t.close();
});

test('skills are listed to a member in opening topic context and read in full through a tool; a switched-off skill is neither', async () => {
  const t = await testHost();
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  for (const [folder, name] of [['one', 'review'], ['two', 'release']] as const) {
    mkdirSync(join(t.home, 'skills', folder), { recursive: true });
    writeFileSync(join(t.home, 'skills', folder, 'SKILL.md'), `---\nname: ${name}\ndescription: how to ${name}\n---\n\n# ${name}\n\nsteps for ${name}\n`);
  }
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const context = async (opening?: boolean) => (await topicContext(t.host.runtime, { topicId: topic.id, member: ann, ...(opening === undefined ? {} : { opening }) })).join('\n');
  const init = (await runSessionInit(t.host.runtime, { topicId: topic.id, member: ann })).systemPrompt.join('\n');
  assert.doesNotMatch(init, /- release：how to release/);
  assert.doesNotMatch(init, /- review：how to review/);
  const opening = await context(true);
  assert.match(opening, /- release：how to release/);
  assert.match(opening, /- review：how to review/);
  assert.doesNotMatch(await context(), /- (release|review)：/);
  assert.doesNotMatch(await context(false), /- (release|review)：/);
  const client = await mcp(t, topic.id, ann.id);
  assert.match((await client.tool('hostlet', 'skill_read', { name: 'review' })).text, /steps for review/);

  writePluginSettings(t.home, 'skills', { disabled: ['review'] });
  const disabledOpening = await context(true);
  assert.doesNotMatch(disabledOpening, /- review：/);
  assert.match(disabledOpening, /- release：/);
  assert.equal((await client.tool('hostlet', 'skill_read', { name: 'review' })).isError, true);
  await t.close();
});

test('an MCP server the owner added is handed to members while it is switched on; its secret values stay out of what is listed', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const base = t.host.runtime.get('entry').url;
  const post = (body: unknown) => fetch(`${base}/api/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post({ name: 'docs', target: 'npx -y some-docs-mcp --stdio', env: 'DOCS_TOKEN=s3cret' })).status, 200);
  assert.equal((await post({ name: 'hostlet', target: 'http://127.0.0.1:1/mcp' })).status, 400, 'the host\'s own server names are taken');
  const handed = async () => (await runSessionMcp(t.host.runtime, { topicId: topic.id, member: ann })).find((s) => s.name === 'docs');
  assert.deepEqual(await handed(), { name: 'docs', external: true, command: 'npx', args: ['-y', 'some-docs-mcp', '--stdio'], env: { DOCS_TOKEN: 's3cret' } });
  const listed = await (await fetch(`${base}/api/mcp`)).text();
  assert.match(listed, /DOCS_TOKEN/);
  assert.doesNotMatch(listed, /s3cret/);
  await post({ name: 'docs', toggle: false });
  assert.equal(await handed(), undefined);
  await t.close();
});

test('a topic\'s own folder and the directories it references can be listed, read and served, and nothing outside them', async () => {
  const t = await testHost();
  const { mkdirSync, writeFileSync, symlinkSync } = await import('node:fs');
  const { join, relative } = await import('node:path');
  const project = testDirectory('hostlet-project-');
  const outside = join(testDirectory('hostlet-outside-'), 'outside.txt');
  mkdirSync(join(project, 'src'));
  writeFileSync(join(project, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(project, 'index.html'), '<h1>hi</h1>');
  writeFileSync(outside, 'secret');
  symlinkSync(outside, join(project, 'link.txt'));
  const topic = t.topics.create({ title: 't', refs: [{ path: project }] });
  const refId = t.topics.refsOf(topic.id)[0]!.refId;
  writeFileSync(join(topic.dir, 'artifacts', 'result.md'), '# done\n');
  const base = t.host.runtime.get('entry').url;
  const get = async (path: string) => { const res = await fetch(`${base}${path}`); return { status: res.status, body: await res.text() }; };

  assert.equal((JSON.parse((await get(`/api/topics/${topic.id}/roots`)).body) as unknown[]).length, 2, 'the topic folder and the one reference');
  assert.equal(JSON.parse((await get(`/api/topics/${topic.id}/file?path=artifacts/result.md`)).body).text, '# done\n', 'root 0 is the topic\'s own folder');
  const top = JSON.parse((await get(`/api/topics/${topic.id}/files?root=${refId}`)).body) as { name: string; dir: boolean }[];
  assert.deepEqual(top.map((e) => `${e.name}${e.dir ? '/' : ''}`), ['src/', 'index.html', 'link.txt']);
  assert.equal(JSON.parse((await get(`/api/topics/${topic.id}/file?root=${refId}&path=src/a.ts`)).body).text, 'export const a = 1;\n');
  assert.match((await get(`/p/${topic.id}/${refId}/index.html`)).body, /^<h1>hi<\/h1>\n<script>/);
  assert.equal((await get(`/api/topics/${topic.id}/file?root=${refId}&path=${encodeURIComponent(relative(project, outside))}`)).status, 400);
  assert.equal((await get(`/api/topics/${topic.id}/file?root=${refId}&path=link.txt`)).status, 400, 'a link that leaves the directory is refused');
  assert.notEqual((await get(`/p/${topic.id}/${refId}/link.txt`)).body, 'secret', 'and is not served either');
  assert.equal((await get(`/api/topics/${topic.id}/files?root=5`)).status, 404);
  assert.deepEqual(JSON.parse((await get(`/api/topics/${topic.id}/locate?path=${encodeURIComponent(join(project, 'src', 'a.ts'))}`)).body),
    { root: refId, path: 'src/a.ts', resource: refResource(refId, 'src/a.ts') });
  assert.equal((await get(`/api/topics/${topic.id}/locate?path=${encodeURIComponent(outside)}`)).status, 404);
  await t.close();
});

test('revealing files and folders opens only existing targets in the chosen topic root', async ({ mock }) => {
  const t = await testHost();
  const { mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const reference = join(t.home, 'reference');
  const outside = join(t.home, 'outside.txt');
  mkdirSync(reference);
  writeFileSync(outside, 'secret');
  symlinkSync(outside, join(reference, 'link.txt'), 'file');
  const topic = t.topics.create({ title: 't', refs: [{ path: reference }] });
  const refId = t.topics.refsOf(topic.id)[0]!.refId;
  const path = 'artifacts/文档 & note.txt';
  const file = join(topic.dir, path);
  writeFileSync(file, 'note');
  const registered = await fetch(`${t.host.url}/api/topics/${topic.id}/attachments/reference`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: outside }),
  });
  assert.equal(registered.status, 200);
  const { path: attachment } = await registered.json() as { path: string };
  const uploaded = t.messages.saveAttachment(topic.id, 'upload.txt', Buffer.from('upload'));
  let failure: Error | null = null;
  const launch = mock.method(childProcess, 'execFile', (_command: string, _args: string[], _options: unknown, done: (err: Error | null) => void) => done(failure));
  const reveal = (body: { root?: string; path?: string; resource?: string }, id = topic.id) => fetch(`${t.host.url}/api/topics/${id}/reveal`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  assert.equal((await reveal({ root: refId, path: '../outside.txt' })).status, 400);
  assert.equal((await reveal({ root: refId, path: '../missing.txt' })).status, 400);
  assert.equal((await reveal({ root: refId, path: 'link.txt' })).status, 400);
  assert.equal((await reveal({ root: refId, path: 'missing.txt' })).status, 404);
  assert.equal((await reveal({ root: 'ref_missing' })).status, 404);
  assert.equal((await reveal({ root: refId, path: attachment })).status, 404);
  const unrelated = t.topics.create({ title: 'other topic' });
  assert.equal((await reveal({ root: '0', path: attachment }, unrelated.id)).status, 404);
  assert.equal(launch.mock.callCount(), 0);

  for (const [body, target, directory] of [
    [{ path }, file, false],
    [{ root: '0', path: attachment }, outside, false],
    [{ resource: topicPathResource(topic.id, attachment) }, outside, false],
    [{ root: '0', path: uploaded.path }, join(topic.dir, uploaded.path), false],
    [{}, topic.dir, true],
    [{ root: refId }, reference, true],
  ] as const) {
    assert.deepEqual(await (await reveal(body)).json(), { ok: true });
    const { command, args, options } = revealCommand(process.platform, realpathSync(target), directory);
    assert.deepEqual(launch.mock.calls.at(-1)!.arguments.slice(0, 3), [command, args, options]);
  }

  renameSync(outside, join(t.home, 'moved.txt'));
  writeFileSync(join(topic.dir, attachment), 'unrelated file with the attachment alias');
  const revealed = launch.mock.callCount();
  assert.equal((await reveal({ root: '0', path: attachment })).status, 404);
  symlinkSync(file, outside, 'file');
  assert.equal((await reveal({ root: '0', path: attachment })).status, 404);
  assert.equal(launch.mock.callCount(), revealed);

  failure = new Error('file manager failed');
  const failed = await reveal({ path });
  assert.equal(failed.ok, false);
  assert.match(await failed.text(), /file manager failed/);
  await t.close();
});

test('memory keeps what is said and what members note, across topics; without the model it is found by its words', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const first = t.topics.create({ title: 'first' });
  const second = t.topics.create({ title: 'second' });
  t.say(first.id, `${mention('ann')} 发布窗口定在周四下午`);
  await until(() => t.a2a.live(first.id).length === 0 && t.a2a.unread(first.id).every((u) => u.memberId === 'owner'), 'ann to reply');
  const client = await mcp(t, second.id, ann.id);
  const found = await client.tool('hostlet', 'memory_search', { query: '发布窗口' });
  assert.match(found.text, /^检索方式：graph/);
  assert.match(found.text, /message · .+ · 用户 · first\] [^\n]+\n@ann 发布窗口定在周四下午/);
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  assert.match((await client.tool('hostlet', 'memory_search', { query: '发布窗口', scope: 'topic' })).text, /没有找到/, 'the other topic has nothing about it');

  await client.tool('hostlet', 'memory_note', { text: '数据库迁移前先备份' });
  assert.match((await client.tool('hostlet', 'memory_search', { query: '备份' })).text, /note · .+ · Ann · second\] [^\n]+\n数据库迁移前先备份/, 'short Chinese terms are searchable without a model');
  assert.match(readFileSync(join(second.dir, 'notes.jsonl'), 'utf8'), /数据库迁移前先备份/, 'a note is a line in a file of the topic it was noted in');

  t.topics.setSummary(first.id, '这个主题在准备季度发布，卡在签名证书上。');
  let page = '';
  for (let i = 0; i < 40 && !/签名证书/.test(page); i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    page = (await client.tool('hostlet', 'memory_search', { query: '签名证书' })).text;
  }
  assert.match(page, /page · .+ · 摘要 · first\] [\s\S]*签名证书/, 'what a topic\'s page says can be found too');
  const base = t.host.runtime.get('entry').url;
  const status = await (await fetch(`${base}/api/memory`)).json() as MemoryStatus;
  assert.equal(status.engineId, 'fts-tree', 'a fresh home uses the zero-model engine');
  assert.equal(status.counts.note, 1);
  assert.ok(status.counts.message > 0 && status.counts.page > 0);
  await t.close();
});

test('a member is told which topic it is in and can move it, write the summary and record what was made', async () => {
  const t = await testHost();
  const { mkdirSync, writeFileSync, readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const repo = join(t.home, 'hostlet');
  mkdirSync(repo);
  const dev = t.topics.create({ title: 'hostlet 开发', refs: [{ path: repo }] });
  t.topics.setSummary(dev.id, '做一个以主题为第一对象的宿主。');
  const top = t.topics.create({});
  // What a topic is reaches a member with the first turn of a new session, not with the session's opening text.
  const seed = t.messages.publish({ topicId: top.id, from: { kind: 'member', id: 'owner' }, content: '开始' });
  const told = async () => (await runTurnInit(t.host.runtime, { topicId: top.id, turnId: 'turn_tools_prompt', member: ann, opening: true, trigger: seed, messages: [seed], addressed: [seed.id], append: false })).input.join('\n\n');
  const opening = (await runSessionInit(t.host.runtime, { topicId: top.id, member: ann })).systemPrompt.join('\n');
  assert.ok(opening.includes(top.dir), 'the environment anchor states the current topic directory');
  assert.match(opening, /topic-tidy/);
  const first = await told();
  assert.match(first, /层级：第 1 层/);
  assert.match(first, /标题提示：.*topic-tidy/);
  assert.ok(first.includes(top.dir), 'it is told where it works');

  const client = await mcp(t, top.id, ann.id);
  const tidySkill = await client.tool('hostlet', 'skill_read', { name: 'topic-tidy' });
  assert.match(tidySkill.text, /一句话新开主题的首轮整理/);
  assert.match(tidySkill.text, /查找相似\/重合主题/);
  assert.match(tidySkill.text, /确认并调整主题归属/);
  assert.match(tidySkill.text, /优先改掉占位标题/);
  assert.match((await client.tool('hostlet', 'topic_tree')).text, new RegExp(`^- 新主题（${top.id}）$`, 'm'));
  await client.tool('hostlet', 'topic_update', { title: '从哪看产物', parentId: dev.id });
  const moved = t.topics.get(top.id)!;
  assert.deepEqual([moved.title, moved.parentId, moved.autoTitle], ['从哪看产物', dev.id, undefined]);
  assert.equal(t.topics.log(1)[0]?.by, ann.id, 'the change log says who did it');
  const now = await told();
  assert.match(now, /hostlet 开发 › 从哪看产物/);
  assert.doesNotMatch(now, /标题提示：/);
  assert.ok(now.includes(`res:topic/${dev.id}/summary.md`), 'the opening points to the parent summary');
  assert.doesNotMatch(now, /做一个以主题为第一对象的宿主/, 'the opening does not inline the parent summary');
  const parentAbout = (await client.tool('hostlet', 'topic_about', { id: dev.id })).text;
  assert.match(parentAbout, /做一个以主题为第一对象的宿主/, 'the parent summary remains available on demand');
  assert.ok(now.includes(repo), 'and the directories it references, inherited ones included');
  assert.match(now, /层级：第 2 层/);
  const viaHttp = (await (await fetch(`${t.host.runtime.get('entry').url}/api/topics/${top.id}/about`)).json()) as { level: number; maxDepth: number; path: { title: string }[] };
  assert.deepEqual([viaHttp.level, viaHttp.maxDepth, viaHttp.path.map((p) => p.title).join(' › ')], [2, 5, 'hostlet 开发 › 从哪看产物'], 'the console asks over HTTP for the same description the member was given');

  const made = await client.tool('hostlet', 'topic_create', { title: '参考了哪些' });
  assert.equal(t.topics.children(top.id)[0]?.title, '参考了哪些', 'a new topic goes under the current one unless told otherwise');
  assert.match(made.text, new RegExp(t.topics.children(top.id)[0]!.id));
  const child = t.topics.children(top.id)[0]!;
  assert.match((await client.tool('hostlet', 'topic_update', { parentId: child.id })).text, /不能把一个主题放到它自己的下面/);
  assert.equal((await client.tool('hostlet', 'topic_update', { id: child.id, tags: ['参考'] })).isError, false, 'a topic under its own it may change');
  assert.deepEqual(t.topics.get(child.id)!.tags, ['参考']);

  await client.tool('hostlet', 'topic_summary', { text: '定了：点开主题先看产物。' });
  assert.equal(t.topics.summary(top.id), '定了：点开主题先看产物。');
  writeFileSync(join(top.dir, 'artifacts', 'plan.md'), '# plan\n');
  await client.invoke('works.add', { title: '结论', text: '产物在主题页最上面' });
  assert.equal((await client.invoke('works.add', { title: '没有的文件', path: 'artifacts/nope.md' })).isError, true);
  const base = t.host.runtime.get('entry').url;
  const listed = (await (await fetch(`${base}/api/topics/${top.id}/works`)).json()) as { title: string; kind: string; path?: string; by: string }[];
  assert.deepEqual(listed.map((w) => `${w.kind}:${w.title}`).sort(), ['file:plan.md', 'note:结论'], 'a file under files/ is a work without being registered');
  assert.equal(listed.find((w) => w.kind === 'file')?.path, join(top.dir, 'artifacts', 'plan.md'));
  assert.equal(listed.find((w) => w.kind === 'note')?.by, ann.id);
  const described = (await client.tool('hostlet', 'topic_about')).text;
  assert.match(described, /产物：[\s\S]*plan\.md/);
  assert.match(described, /产物：[\s\S]*结论/);
  await t.close();
});

test('works.write writes under topic files/ and works.add registers external originals by real path', async () => {
  const t = await testHost();
  const { existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } = await import('node:fs');
  const writer = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const project = testDirectory('project-');
  const topic = t.topics.create({ title: 'Delivery', refs: [{ path: project }] });
  const sibling = t.topics.create({ title: 'Another topic', refs: [{ path: project }] });
  const client = await mcp(t, topic.id, writer.id);
  const base = t.host.url + `/api/topics/${topic.id}`;
  const post = (url: string, body: object) => fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const listing = async (id = topic.id) => (await (await fetch(`${t.host.url}/api/topics/${id}/works?scope=own`)).json()) as Work[];
  const content = (resource: string) => fetch(`${base}/works/content?resource=${encodeURIComponent(resource)}`).then((res) => res.text());
  const book = join(topic.dir, 'works.json');

  const local = join(topic.dir, 'artifacts', 'report', 'draft.md');
  const response = await post(base + '/works/write', { path: 'report/draft.md', content: 'Draft' });
  assert.equal(response.status, 200);
  const draft = await response.json() as Work;
  assert.deepEqual([draft.path, draft.by, draft.updatedBy], [local, 'owner', 'owner']);
  assert.equal(readFileSync(local, 'utf8'), 'Draft');
  assert.ok(existsSync(book) && !existsSync(join(project, 'report', 'draft.md')));
  assert.deepEqual((await listing()).map((w) => w.id), [topicResource(topic.id, 'report/draft.md')]);

  const empty = await client.invoke('works.write', { path: 'empty.txt', content: '' });
  assert.equal(empty.isError, false, empty.text);
  assert.equal(readFileSync(join(topic.dir, 'artifacts', 'empty.txt'), 'utf8'), '');

  const original = join(project, 'output', 'plan.md');
  const originalResource = refResource(t.topics.refsOf(topic.id)[0]!.refId, 'output/plan.md');
  mkdirSync(join(project, 'output'), { recursive: true });
  writeFileSync(original, '# 外部原件');
  const registered = await client.invoke('works.add', { path: original, title: '项目计划' });
  assert.equal(registered.isError, false, registered.text);
  const saved = (await listing()).find((w) => w.resource === originalResource)!;
  assert.deepEqual([saved.title, saved.registeredBy], ['项目计划', writer.id]);
  assert.deepEqual(await listing(sibling.id), []);
  assert.equal(await content(saved.id), '# 外部原件');

  writeFileSync(original, '# 原件上的新内容');
  assert.equal(await content(saved.id), '# 原件上的新内容');
  await client.invoke('works.pin', { work: saved.id, on: true });
  symlinkSync(original, join(project, 'same-file.md'));
  const updated = await client.invoke('works.add', { path: join(project, 'same-file.md'), title: '更新登记' });
  assert.equal(updated.isError, false, updated.text);
  const [one] = (await listing()).filter((work) => work.resource === originalResource);
  assert.deepEqual([one!.id, one!.title, one!.pinned], [saved.id, '更新登记', true]);

  await client.invoke('works.pin', { work: saved.id, on: false });
  const old = new Date(Date.now() - 40 * 86_400_000);
  for (const file of [original, local]) utimesSync(file, old, old);
  const stored = JSON.parse(readFileSync(book, 'utf8')) as { items: Work[] };
  stored.items.find((w) => w.id === saved.id)!.at = +old;
  writeFileSync(book, JSON.stringify(stored));
  const chart = join(topic.dir, 'artifacts', 'report', 'chart.png');
  writeFileSync(chart, 'png');
  utimesSync(chart, old, old);
  // Formal outputs under artifacts/ (Markdown or binary) are never scanned or auto-cleaned by storage.
  const report = await (await fetch(t.host.url + '/api/host/storage')).json() as { topics: { id: string; items: { path: string }[] }[] };
  assert.equal(report.topics.find((row) => row.id === topic.id)!.items.some((item) => item.path.startsWith('artifacts/')), false);
  assert.ok(existsSync(chart));
  assert.ok(existsSync(local));
  assert.equal(await content(saved.id), '# 原件上的新内容');
  await t.close();
});

test('works.write accepts nested files under files/ but rejects absolute paths, parent components, escaping links and archived topics', async () => {
  const t = await testHost();
  const { existsSync, symlinkSync, writeFileSync } = await import('node:fs');
  const outside = testDirectory('outside-');
  const topic = t.topics.create({ title: 'Delivery' });
  const original = join(outside, 'keep.txt');
  writeFileSync(original, 'Original');
  symlinkSync(original, join(topic.dir, 'artifacts', 'leaf.txt'));
  symlinkSync(outside, join(topic.dir, 'artifacts', 'boundary'), 'dir');
  symlinkSync(join(outside, 'absent.txt'), join(topic.dir, 'artifacts', 'dangling.txt'));
  const write = (path: string) => fetch(`${t.host.url}/api/topics/${topic.id}/works/write`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path, content: 'Delivery' }),
  });
  for (const path of [original, 'C:\\outside\\keep.txt', 'sub/../keep.txt', '../keep.txt', 'leaf.txt', 'boundary/new/report.txt', 'dangling.txt']) {
    const result = await write(path);
    assert.equal(result.status, 400, `${path}: ${await result.text()}`);
  }
  assert.equal(readFileSync(original, 'utf8'), 'Original');
  assert.ok(!existsSync(join(outside, 'new')) && !existsSync(join(outside, 'absent.txt')));
  const valid = await write('report/keep.txt');
  assert.equal(valid.status, 200, await valid.text());
  assert.equal(readFileSync(join(topic.dir, 'artifacts', 'report', 'keep.txt'), 'utf8'), 'Delivery');

  t.topics.archive(topic.id);
  assert.equal((await write('archived.txt')).status, 409, 'an archived topic cannot write files');
  await t.close();
});

test('a member hands itself off: its notes are kept, and its session starts over once the turn has ended, with nobody asked', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  t.say(topic.id, `${mention('ann')} work\n!slow 80`);
  await until(() => t.a2a.live(topic.id).length === 1 && t.instances.session(topic.id, ann.id) !== undefined, 'the turn to run');
  const client = await mcp(t, topic.id, ann.id);
  assert.equal((await client.tool('hostlet', 'handoff_now', { notes: '目标：整理发票。已完成：2023。未完成：2024。' })).isError, false);
  assert.equal(t.a2a.live(topic.id).length, 1, 'the turn it is in goes on to its end');
  await until(() => t.a2a.live(topic.id).length === 0 && t.instances.session(topic.id, ann.id) === undefined, 'the session to be closed after the turn');
  assert.equal(t.a2a.unread(topic.id).filter((u) => u.memberId !== 'owner').length, 0, 'nobody is asked to confirm anything');
  assert.equal(t.host.runtime.get('cards').pending({ topicId: topic.id }).length, 0, 'no confirmation card is created');
  const staticInit = (await runSessionInit(t.host.runtime, { topicId: topic.id, member: ann })).systemPrompt.join('\n');
  assert.doesNotMatch(staticInit, /未完成：2024/, 'handoff notes are injected on opening turns rather than static session.init');
  const seed = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '继续' });
  const openingTurn = (await runTurnInit(t.host.runtime, { topicId: topic.id, turnId: 'turn_tools_opening', member: ann, opening: true, trigger: seed, messages: [seed], addressed: [seed.id], append: false })).input.join('\n');
  assert.match(openingTurn, /未完成：2024/);
  await t.close();
});

test('a topic says what it uses: skills, tool groups and page sections follow the topic, then the topic above, then the default', async () => {
  const t = await testHost();
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  mkdirSync(join(t.home, 'skills', 'one'), { recursive: true });
  writeFileSync(join(t.home, 'skills', 'one', 'SKILL.md'), '---\nname: review\ndescription: how to review\n---\n\nsteps for review\n');
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const parent = t.topics.create({ title: 'p' });
  const child = t.topics.create({ title: 'c', parentId: parent.id });
  const base = t.host.runtime.get('entry').url;
  const caps = async (id: string) => (await (await fetch(`${base}/api/topics/${id}/caps`)).json()) as { id: string; on: boolean; own: boolean | null }[];
  const cap = async (id: string, name: string) => (await caps(id)).find((c) => c.id === name);
  const set = (id: string, name: string, on: boolean | null) => fetch(`${base}/api/topics/${id}/caps`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: name, on }) });
  const opening = async (id: string) => (await topicContext(t.host.runtime, { topicId: id, member: ann, opening: true })).join('\n');
  const init = async (id: string) => (await runSessionInit(t.host.runtime, { topicId: id, member: ann })).systemPrompt.join('\n');
  const servers = async (id: string) => (await runSessionMcp(t.host.runtime, { topicId: id, member: ann })).map((s) => s.name);
  const aboutText = (id: string) => t.host.runtime.get('entry').say('topics.about', { id }, {}).then(String);

  assert.deepEqual(await cap(child.id, 'skill:review'), { id: 'skill:review', title: 'review', about: 'how to review', group: 'Skill', default: true, on: true, own: null });
  assert.doesNotMatch(await init(child.id), /how to review|plans：/, 'session.init carries neither the skill list nor tool catalogues');
  await set(parent.id, 'skill:review', false);
  assert.deepEqual([(await cap(child.id, 'skill:review'))?.on, (await cap(child.id, 'skill:review'))?.own], [false, null], 'the topic above decides when this one says nothing');
  assert.doesNotMatch(await opening(child.id), /how to review/);
  assert.equal((await (await mcp(t, child.id, ann.id)).tool('hostlet', 'skill_read', { name: 'review' })).isError, true);
  await set(child.id, 'skill:review', true);
  assert.match(await opening(child.id), /how to review/, 'its own word wins');
  assert.doesNotMatch(await opening(parent.id), /how to review/);
  await set(child.id, 'skill:review', null);
  assert.equal((await cap(child.id, 'skill:review'))?.on, false, 'taking its word back follows the topic above again');

  assert.ok((await servers(child.id)).includes('plans'));
  await set(child.id, 'tools:plans', false);
  assert.ok(!(await servers(child.id)).includes('plans'), 'a tool group switched off for a topic is not handed to members working there');
  assert.ok((await servers(parent.id)).includes('plans'));
  assert.doesNotMatch(await init(child.id), /plans：/);

  assert.equal((await cap(child.id, 'section:works')), undefined, 'works is a core section and no longer exposed as a topic capability toggle');
  assert.equal((await cap(child.id, 'section:plans')), undefined, 'plans is a core section and no longer exposed as a topic capability toggle');
  assert.match(await aboutText(child.id), /产物：/);
  assert.match(await aboutText(child.id), /规划：/);
  await t.close();
});

test('several messages can be read by id at once; what a person saw fail in the console is in the host\'s log, where a member reads it', async () => {
  const t = await testHost();
  const { a, p, topic } = (() => { const a = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' }); const p = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'plain' }); return { a, p, topic: t.topics.create({ title: '读多条' }) }; })();
  const busy = t.say(topic.id, `${mention('pat')} busy\n!slow 80`).message;
  await until(() => t.a2a.live(topic.id).length === 1, 'pat to start');
  const one = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: a.id }, content: '@pat one', replyTo: busy.id });
  const two = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: a.id }, content: '@pat two', replyTo: busy.id });
  const pat = await mcp(t, topic.id, p.id);
  const read = await pat.tool('hostlet', 'message_get', { ids: [one.message.id, two.message.id, 'msg_nope'] });
  assert.match(read.text, /@pat one[\s\S]*@pat two[\s\S]*msg_nope：没有这条消息/);
  assert.equal(t.a2a.unread(topic.id).length, 2, 'reading by id does not claim them');

  // The log is a file whose path the member is told; there is no tool or route for reading it.
  const { paths } = JSON.parse((await pat.tool('hostlet', 'host_invoke', { name: 'host.status' })).text) as { paths: { hostLog: string } };
  const log = () => readFileSync(paths.hostLog, 'utf8');
  const report = (body: unknown) => fetch(`${t.host.url}/api/console/report`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  await report({ kind: 'request', message: 'GET /api/memory → 500 加载失败', where: '#memory' });
  assert.match(log(), /\[console\] request GET \/api\/memory → 500 加载失败 #memory/);
  await report({ kind: 'script', message: 'script failed', where: '#memory' });
  assert.match(log(), /\[console\] script script failed #memory/);
  await report({ kind: 'file', message: 'read a.png → NotReadableError', where: '#chat-x', client: 'Google Chrome 147 · macOS' });
  assert.match(log(), /\[console\] file read a\.png → NotReadableError #chat-x \[Google Chrome 147 · macOS\]/, 'the page says which browser it runs in');
  assert.equal((await report({ kind: 'request', message: 'x', page: '#memory' })).status, 400, 'a field the operation does not declare is refused');
  const names = (await pat.call('hostlet', 'tools/list')).tools.map((tool: { name: string }) => tool.name);
  for (const gone of ['host_request', 'host_log', 'host_restart']) assert.ok(!names.includes(gone), `${gone} is not a tool`);
  await t.close();
});

test('works: what was done with one is told in the same few words by a person and by a member; a commit made during a topic\'s turn is that topic\'s, once', async () => {
  const t = await testHost();
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const repo = testDirectory('hostlet-repo-');
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'ignore' });
  git('init', '-q'); writeFileSync(join(repo, 'a.txt'), '1'); git('add', '.'); git('commit', '-qm', 'before the topic');
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const one = t.topics.create({ title: 'one', refs: [{ path: repo }] });
  const two = t.topics.create({ title: 'two', refs: [{ path: repo }] });
  const works = async (id: string) => (await (await fetch(`${t.host.url}/api/topics/${id}/works`)).json()) as { id: string; kind: string; title: string; current: boolean }[];
  t.say(one.id, `${mention('ann')} go\n!slow 60`);
  await until(() => t.a2a.live(one.id).some((turn) => turn.dispatchedAt !== undefined), 'the turn to run');
  writeFileSync(join(repo, 'a.txt'), '2'); git('commit', '-qam', 'made in topic one');
  await until(() => t.a2a.live(one.id).length === 0, 'the turn to end');
  assert.deepEqual((await works(one.id)).filter((w) => w.kind === 'commit').map((w) => w.title), ['made in topic one'], 'not what was there before, only what was committed during its turn');
  t.say(two.id, `${mention('ann')} go`);
  await until(() => t.a2a.live(two.id).length === 0 && t.a2a.turns(two.id).length === 1, 'a turn in the other topic');
  assert.deepEqual((await works(two.id)).filter((w) => w.kind === 'commit'), [], 'a commit is one topic\'s');

  for (const n of [1, 2, 3, 4]) writeFileSync(join(one.dir, 'artifacts', `v${n}.md`), `# v${n}`);
  const own = await works(one.id);
  assert.deepEqual(own.filter((w) => w.current).map((w) => w.title).sort(), ['v1.md', 'v2.md', 'v3.md', 'v4.md']);
  const commit = own.find((w) => w.kind === 'commit')!;
  assert.equal(commit.current, false);
  const reader = t.topics.create({ title: 'Reader', refs: [{ topicId: one.id }] });
  const sharedCommit = async () => (await works(reader.id)).find((w) => w.id === commit.id)!;
  assert.equal((await sharedCommit()).current, false);
  const diff = await fetch(`${t.host.url}/api/topics/${reader.id}/works/content?resource=${encodeURIComponent(commit.id)}`);
  assert.equal(diff.status, 200, 'a shared commit opens using its source topic’s repository');
  assert.match((await diff.json() as { text: string }).text, /made in topic one[\s\S]*\+2/);
  for (const on of [true, false]) {
    await t.host.runtime.get('entry').invoke('works.pin', { id: one.id, work: commit.id, on });
    assert.equal((await sharedCommit()).current, on);
    assert.equal((await works(one.id)).find((w) => w.id === commit.id)?.current, on);
  }
  // Formal outputs under artifacts/ are never offered for cleanup, regardless of age or extension.
  const { utimesSync, existsSync } = await import('node:fs');
  const old = new Date(Date.now() - 40 * 86_400_000);
  writeFileSync(join(one.dir, 'artifacts', 'chart.png'), 'png');
  for (const name of ['v1.md', 'v2.md', 'chart.png']) utimesSync(join(one.dir, 'artifacts', name), old, old);
  const storageReport = await (await fetch(`${t.host.url}/api/host/storage`)).json() as { topics: { id: string; items: { path: string }[] }[] };
  assert.equal(storageReport.topics.find((row) => row.id === one.id)!.items.some((item) => item.path.startsWith('artifacts/')), false);
  assert.ok(existsSync(join(one.dir, 'artifacts', 'chart.png')) && existsSync(join(one.dir, 'artifacts', 'v1.md')));
  assert.equal((await works(one.id)).filter((w) => w.kind === 'commit').length, 1, 'and nothing but files is touched');
  const client = await mcp(t, one.id, ann.id);
  const v4 = topicResource(one.id, 'v4.md');
  await fetch(`${t.host.url}/api/topics/${one.id}/works/events`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ resource: v4, event: 'select', locator: { text: '这一段有问题' } }) });
  assert.match((await client.invoke('works.log')).text, /用户 select v4\.md 「这一段有问题」/, 'the member reads what the person did');
  assert.match((await client.invoke('works.act', { event: 'goto', resource: v4, locator: { page: 2 } })).text, /Ann goto v4\.md 第 2 页/);
  assert.equal((await client.invoke('works.act', { event: 'goto', resource: topicResource(one.id, 'nope.md') })).isError, true);
  // Taken off the page: a file stays where it is and is no longer listed; a commit goes out of the book.
  assert.equal((await fetch(`${t.host.url}/api/topics/${one.id}/works/${encodeURIComponent(v4)}`, { method: 'DELETE' })).status, 200);
  assert.ok(existsSync(join(one.dir, 'artifacts', 'v4.md')) && !(await works(one.id)).some((w) => w.id === v4), 'the file is still there, and no longer listed');
  assert.equal((await fetch(`${t.host.url}/api/topics/${one.id}/works/${encodeURIComponent(commit.id)}`, { method: 'DELETE' })).status, 200);
  assert.deepEqual((await works(one.id)).filter((w) => w.kind === 'commit'), []);
  assert.equal((await fetch(`${t.host.url}/api/topics/${one.id}/works/nope`, { method: 'DELETE' })).status, 400);
  await t.close();
});

test('works: section rows and member open use the same address and viewer mode', async () => {
  const t = await testHost();
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const project = join(t.home, 'project');
  mkdirSync(project);
  const topic = t.topics.create({ title: 'Works', refs: [{ path: project }] });
  const refId = t.topics.refsOf(topic.id)[0]!.refId;
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const client = await mcp(t, topic.id, ann.id);
  const files = join(topic.dir, 'artifacts');
  const site = join(files, 'site folder');
  mkdirSync(site);
  writeFileSync(join(site, 'first #.html'), '<h1>First</h1>');
  writeFileSync(join(site, 'second.htm'), '<h1>Second</h1>');
  writeFileSync(join(files, 'guide.md'), '# Guide');
  writeFileSync(join(project, 'project #.htm'), '<h1>Project</h1>');
  await client.invoke('works.add', { title: 'Project page', path: join(project, 'project #.htm') });
  await client.invoke('works.add', { title: 'A website', url: 'https://example.invalid/site' });
  const base = `${t.host.url}/api/topics/${topic.id}`;
  const rows = await (await fetch(base + '/works')).json() as { id: string; title: string; open?: { url: string; frame?: boolean } }[];
  const opened: unknown[] = [];
  const stop = t.watchPush('console.open', (d) => opened.push(d));
  const targets = [
    ['guide.md', topicResource(topic.id, 'guide.md')],
    ['first #.html', topicResource(topic.id, 'site folder/first #.html')],
    ['second.htm', topicResource(topic.id, 'site folder/second.htm')],
    ['Project page', refResource(refId, 'project #.htm')],
    ['A website', undefined],
  ] as const;
  for (const [title, resource] of targets) {
    const row = rows.find((r) => r.title === title)!;
    const address = resource
      ? { url: '/works/view.html?' + new URLSearchParams({ topic: topic.id, resource }), frame: true }
      : { url: 'https://example.invalid/site' };
    assert.deepEqual(row.open, address);
    assert.equal((await client.invoke('works.act', { event: 'open', resource: row.id })).isError, false);
    assert.deepEqual(opened.pop(), {
      topicId: topic.id, ...address,
      ...(resource ? { source: { resource, locator: undefined }, title, initialUrl: address.url + '#dispatched-open' } : {}),
    });
  }
  const mounted = `/p/${topic.id}/0/artifacts/site%20folder/second.htm`;
  const html = await fetch(t.host.url + mounted);
  assert.match(html.headers.get('content-type') ?? '', /^text\/html/);
  assert.match(await html.text(), /^<h1>Second<\/h1>\n<script>/);
  const inReader = await (await fetch(base + '/file?' + new URLSearchParams({ path: 'artifacts/site folder/second.htm' }))).json();
  assert.equal(inReader.preview, undefined);
  assert.equal(inReader.renderer, 'html');
  assert.equal(inReader.url, mounted);
  assert.equal(inReader.viewer, rows.find((r) => r.title === 'second.htm')!.open!.url);
  assert.equal(inReader.text, '<h1>Second</h1>');
  const source = await fetch(base + '/works/content?resource=' + encodeURIComponent(topicResource(topic.id, 'site folder/first #.html')));
  assert.equal(source.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(await source.text(), '<h1>First</h1>');
  const preview = await fetch(`${t.host.url}/p/${topic.id}/${refId}/project%20%23.htm`);
  assert.equal(preview.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.match(preview.headers.get('content-security-policy') ?? '', /^sandbox /);
  assert.match(await preview.text(), /^<h1>Project<\/h1>\n<script>/);
  stop();
  await t.close();
});

test('works shares ancestors and direct refs in order, with a read-only source and a local operation history', async () => {
  const t = await testHost();
  const { existsSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const project = testDirectory('hostlet-parent-project-');
  const root = t.topics.create({ title: 'Root' });
  const parent = t.topics.create({ title: 'Parent', parentId: root.id, refs: [{ path: project }] });
  const refId = t.topics.refsOf(parent.id)[0]!.refId;
  const behind = t.topics.create({ title: 'Behind' });
  const archive = t.topics.create({ title: 'Archived source', refs: [{ topicId: behind.id }] });
  const leaf = t.topics.create({ title: 'Leaf', parentId: parent.id, refs: [
    { topicId: archive.id, note: '历史素材' }, { topicId: parent.id, note: '已继承' },
  ] });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const client = await mcp(t, leaf.id, ann.id);
  const url = (id: string) => `${t.host.url}/api/topics/${id}/works`;
  const post = (id: string, body: object) => fetch(url(id), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const list = async (scope = '') => await (await fetch(url(leaf.id) + scope)).json() as Work[];

  writeFileSync(join(root.dir, 'artifacts', 'root.md'), 'root reference');
  writeFileSync(join(root.dir, 'works.json'), JSON.stringify({ items: [
    { id: workResource(root.id, 'commit:abc'), kind: 'commit', title: 'Parent commit', repo: refId, hash: 'abc', at: 0, by: ann.id },
    { id: workResource(root.id, 'wrk_note'), kind: 'note', title: 'Root note', text: 'read only', at: 0, by: ann.id },
  ] }));
  writeFileSync(join(parent.dir, 'artifacts', 'same.md'), 'source content');
  writeFileSync(join(leaf.dir, 'artifacts', 'same.md'), 'local content');
  writeFileSync(join(behind.dir, 'artifacts', 'excluded.txt'), 'not directly linked');
  writeFileSync(join(archive.dir, 'artifacts', 'archive.htm'), '<h1>Archived preview</h1>');
  assert.equal((await post(archive.id, { title: 'Archive link', url: 'https://example.invalid/reference' })).status, 200);
  t.topics.archive(archive.id);
  const video = join(project, 'movie.mp4');
  writeFileSync(video, Buffer.from([0, 1, 2, 3]));
  const registered = await post(parent.id, { title: 'Shared movie', path: video });
  assert.equal(registered.status, 200);
  const { id: videoId } = await registered.json() as Work;
  const sourcePage = join(project, 'shared #.html');
  writeFileSync(sourcePage, '<title>Shared HTML</title>');
  const registeredPage = await post(parent.id, { title: 'Shared page', path: sourcePage });
  assert.equal(registeredPage.status, 200);
  const { id: pageId } = await registeredPage.json() as Work;

  const own = await list('?scope=own');
  const shared = await list('?scope=shared');
  assert.deepEqual(await list(), [...own, ...shared]);
  assert.equal(own.length, 1);
  assert.equal(own[0]?.from, undefined);
  assert.equal(own[0]?.current, true);
  assert.deepEqual([...new Set(shared.map((w) => w.from?.topicId))], [parent.id, root.id, archive.id]);
  assert.deepEqual(shared.filter((w) => w.current).map((w) => w.title).sort(), ['Root note', 'archive.htm', 'root.md', 'same.md']);
  assert.deepEqual(shared.filter((w) => !w.current).map((w) => w.title).sort(), ['Archive link', 'Parent commit', 'Shared movie', 'Shared page']);
  const inherited = topicResource(parent.id, 'same.md');
  const archived = topicResource(archive.id, 'archive.htm');
  // A shared work names its source topic by id: its title is the topics' own (a rename re-pushes no works).
  assert.deepEqual(shared.find((w) => w.id === inherited)?.from, { topicId: parent.id, via: 'ancestor' });
  assert.deepEqual(shared.find((w) => w.id === archived)?.from, { topicId: archive.id, via: 'ref', note: '历史素材' });
  const described = await client.invoke('works.list', { scope: 'shared' });
  assert.match(described.text, /same\.md.*继承自「Parent」/);
  assert.match(described.text, /Archive link.*引用自「Archived source」/);
  assert.match(described.text, /Root note.*read only/);
  assert.match(described.text, /Parent commit.*共享素材.*继承自「Root」/);
  assert.doesNotMatch(described.text, /excluded/);
  assert.equal((await fetch(url(leaf.id) + '?scope=other')).status, 400);

  const sharedRows = await (await fetch(`${t.host.url}/api/topics/${leaf.id}/works?scope=shared`)).json() as { id: string; detail?: string; from?: { note?: string }; open?: { url: string; frame?: boolean } }[];
  assert.equal(sharedRows.length, 8);
  assert.deepEqual([sharedRows.find((r) => r.id === archived)?.detail, sharedRows.find((r) => r.id === archived)?.from?.note], ['文件 artifacts/archive.htm', '历史素材']);
  for (const resource of [archived, pageId]) {
    assert.deepEqual(sharedRows.find((r) => r.id === resource)?.open,
      { url: '/works/view.html?' + new URLSearchParams({ topic: leaf.id, resource }), frame: true });
  }
  const content = `${url(leaf.id)}/content?resource=${encodeURIComponent(inherited)}`;
  assert.equal(await (await fetch(content)).text(), 'source content');
  assert.equal((await fetch(`${url(leaf.id)}/content?resource=${encodeURIComponent(topicResource(behind.id, 'excluded.txt'))}`)).status, 404);

  const opened: unknown[] = [];
  const stop = t.watchPush('console.open', (event) => opened.push(event));
  const ops: { topicId: string; op: WorkOp }[] = [];
  const stopOps = t.watchPush('works.op', (event) => ops.push(event as { topicId: string; op: WorkOp }));
  assert.equal((await client.invoke('works.act', { event: 'open', resource: inherited })).isError, false);
  const viewer = `/works/view.html?topic=${leaf.id}&resource=${encodeURIComponent(inherited)}`;
  assert.deepEqual(opened, [{ topicId: leaf.id, url: viewer, source: { resource: inherited, locator: undefined },
    frame: true, title: 'same.md', initialUrl: viewer + '#dispatched-open' }]);
  assert.equal((await client.invoke('works.act', { event: 'select', resource: topicResource(leaf.id, 'same.md'), locator: { text: 'local' } })).isError, false);
  assert.deepEqual(ops.map(e => [e.topicId, e.op.resource]), [[leaf.id, inherited], [leaf.id, topicResource(leaf.id, 'same.md')]]);
  assert.equal(existsSync(join(parent.dir, 'works.jsonl')), false);
  assert.match(readFileSync(join(leaf.dir, 'works.jsonl'), 'utf8'), new RegExp(inherited));
  assert.match((await client.invoke('works.log')).text, /open same\.md/);
  for (const [operation, args] of [['works.remove', { work: inherited }], ['works.pin', { work: inherited, on: true }]] as const) {
    const result = await client.invoke(operation, args);
    assert.equal(result.isError, true);
    assert.match(result.text, /共享产物来自「Parent」/);
  }
  assert.equal((await fetch(url(leaf.id) + '/' + encodeURIComponent(videoId), { method: 'DELETE' })).status, 403);
  const projectFile = `${t.host.url}/api/topics/${leaf.id}/file?root=${refId}&path=movie.mp4`;
  assert.equal((await (await fetch(projectFile)).json() as { viewer: string }).viewer, `/works/view.html?topic=${leaf.id}&resource=${encodeURIComponent(videoId)}`);
  const attached = await client.invoke('works.add', { title: 'Own movie', path: video });
  assert.equal(attached.isError, false);
  const ownVideo = (await list('?scope=own')).find((w) => w.title === 'Own movie')!;
  assert.equal(ownVideo.resource, videoId);
  assert.equal((await list()).filter((work) => work.resource === videoId).length, 1);
  assert.equal(ownVideo.current, false, 'explicitly registered external originals start in materials');
  const document = join(project, 'reference.md');
  writeFileSync(document, '# Reference');
  const { resource } = await (await post(parent.id, { title: 'Reference', path: document })).json() as Work;
  const editURL = (id: string) => `${t.host.url}/api/topics/${id}/files/edit?resource=${encodeURIComponent(resource)}`;
  assert.equal((await fetch(editURL(parent.id))).status, 200);
  assert.equal((await fetch(editURL(leaf.id))).status, 403, 'a shared entry stays read-only even on an inherited directory mount');
  assert.equal((await post(leaf.id, { title: 'Local reference', path: document })).status, 200);
  assert.equal((await fetch(editURL(leaf.id))).status, 200, 'a locally registered original takes precedence');
  stopOps();
  stop();
  await t.close();
});

test('storage cleanup never scans artifacts even across shared topics, while retention protects attachments', async () => {
  const t = await testHost();
  const { existsSync, mkdirSync, utimesSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const parent = t.topics.create({ title: 'Parent' });
  const reference = t.topics.create({ title: 'Reference' });
  const leaf = t.topics.create({ title: 'Leaf', parentId: parent.id, refs: [{ topicId: reference.id }] });
  const old = new Date(Date.now() - 40 * 86_400_000);
  const save = (dir: string, rel: string, aged: boolean) => {
    const path = join(dir, rel);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, rel);
    if (aged) utimesSync(path, old, old);
    return path;
  };
  const inherited = save(parent.dir, 'artifacts/old-parent.txt', true);
  const shared = save(reference.dir, 'artifacts/old-reference.txt', true);
  const localArtifact = save(leaf.dir, 'artifacts/old-local.txt', true);
  const keptAttachment = save(leaf.dir, 'attachments/kept.png', true);
  const dropAttachment = save(leaf.dir, 'attachments/drop.png', true);
  const entry = t.host.runtime.get('entry');
  await entry.invoke('files.retain', { id: leaf.id, resource: topicPathResource(leaf.id, 'attachments/kept.png'), on: true });
  const report = await (await fetch(t.host.url + '/api/host/storage')).json() as {
    topics: { id: string; categories: Record<string, { revision?: string }>; items: { path: string }[] }[];
  };
  const leafRow = report.topics.find((row) => row.id === leaf.id)!;
  assert.deepEqual(leafRow.items.map((item) => item.path), ['attachments/drop.png']);
  const clean = await fetch(t.host.url + '/api/host/storage/clean', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ topics: [{ topicId: leaf.id, category: 'image', revision: leafRow.categories.image!.revision }] }),
  });
  assert.equal(clean.status, 200);
  const cleanJob = await clean.json() as { id: string };
  let cleanDone = false;
  const offClean = t.watchPush('storage.clean', (event) => {
    const job = (event as { items?: { id: string; status: string }[] }).items?.[0];
    if (job?.id === cleanJob.id && job.status === 'done') cleanDone = true;
  });
  try {
    const current = await (await fetch(t.host.url + '/api/host/storage/clean')).json() as { job: { id: string; status: string } | null };
    if (current.job?.id === cleanJob.id && current.job.status === 'done') cleanDone = true;
    await until(() => cleanDone, 'background storage cleanup to finish');
  } finally {
    offClean();
  }
  assert.equal(existsSync(dropAttachment), false);
  assert.ok([inherited, shared, localArtifact, keptAttachment].every(existsSync));
  await t.close();
});

test('works serves the PDF.js viewer, worker and decoding resources locally', async () => {
  const t = await testHost();
  const resources = [
    ['build/pdf.mjs', 'text/javascript; charset=utf-8'],
    ['build/pdf.worker.mjs', 'text/javascript; charset=utf-8'],
    ['web/pdf_viewer.mjs', 'text/javascript; charset=utf-8'],
    ['web/pdf_viewer.css', 'text/css; charset=utf-8'],
    ['wasm/qcms_bg.wasm', 'application/wasm'],
  ];
  for (const [path, type] of resources) {
    const response = await fetch(`${t.host.url}/works/lib/pdfjs/${path}`);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('content-type'), type, path);
    assert.ok((await response.arrayBuffer()).byteLength > 0, path);
  }
  await t.close();
});

test('works serves PDF and media file ranges and empty files to the viewer', async () => {
  const t = await testHost();
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const topic = t.topics.create({ title: 'PDF work' });
  const file = join(topic.dir, 'artifacts', 'report.pdf');
  const url = `${t.host.url}/api/topics/${topic.id}/works/content?resource=${encodeURIComponent(topicResource(topic.id, 'report.pdf'))}`;
  writeFileSync(file, '%PDF-1.7');
  const part = await fetch(url, { headers: { range: 'bytes=0-3' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-type'), 'application/pdf');
  assert.equal(part.headers.get('content-range'), 'bytes 0-3/8');
  assert.equal(await part.text(), '%PDF');
  writeFileSync(join(topic.dir, 'artifacts', 'video.mp4'), Buffer.from([0, 1, 2, 3]));
  const video = await fetch(url.replace('report.pdf', 'video.mp4'), { headers: { range: 'bytes=2-' } });
  assert.equal(video.status, 206);
  assert.equal(video.headers.get('content-type'), 'video/mp4');
  assert.deepEqual(Buffer.from(await video.arrayBuffer()), Buffer.from([2, 3]));

  writeFileSync(file, '');
  const empty = await fetch(url);
  assert.equal(empty.status, 200);
  assert.equal(await empty.text(), '');
  const unsatisfied = await fetch(url, { headers: { range: 'bytes=0-' } });
  assert.equal(unsatisfied.status, 416);
  assert.equal(unsatisfied.headers.get('content-range'), 'bytes */0');
  await t.close();
});

test('project files share the works viewer and resolve registrations by resource address', async () => {
  const t = await testHost();
  const { mkdirSync, symlinkSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const project = join(t.home, 'project');
  mkdirSync(project);
  const topic = t.topics.create({ title: 'Project files', refs: [{ path: project }] });
  const refId = t.topics.refsOf(topic.id)[0]!.refId;
  const base = `${t.host.url}/api/topics/${topic.id}`;
  const bytes = Buffer.from([0, 1, 2]);
  const read = async (path: string, root = refId) => {
    const res = await fetch(`${base}/file?${new URLSearchParams({ root, path })}`);
    assert.equal(res.status, 200);
    return await res.json() as { kind: string; url: string; viewer?: string };
  };
  writeFileSync(join(topic.dir, 'artifacts', 'report.pdf'), bytes);
  assert.equal((await read('artifacts/report.pdf', '0')).viewer, `/works/view.html?topic=${topic.id}&resource=${encodeURIComponent(topicResource(topic.id, 'report.pdf'))}`);

  const registered = join(project, 'registered.pdf');
  writeFileSync(registered, bytes);
  symlinkSync(registered, join(project, 'alias.pdf'));
  const added = await fetch(base + '/works', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Registered', path: registered }),
  });
  assert.equal(added.status, 200);
  const { id } = await added.json() as { id: string };
  const alias = await read('alias.pdf');
  assert.equal(alias.kind, 'viewer');
  assert.equal(alias.viewer, `/works/view.html?topic=${topic.id}&resource=${encodeURIComponent(id)}`);

  for (const ext of ['PDF', 'mp4', 'webm', 'mov', 'mp3', 'wav', 'm4a', 'ogg', 'docx', 'pptx']) {
    const name = `样例 #.${ext}`;
    writeFileSync(join(project, name), bytes);
    const file = await read(name);
    assert.equal(file.kind, 'viewer', name);
    assert.equal(file.url, `/p/${topic.id}/${refId}/${encodeURIComponent(name)}`);
    assert.equal(file.viewer, '/works/view.html?' + new URLSearchParams({ topic: topic.id, resource: refResource(refId, name) }));
  }
  writeFileSync(join(project, 'picture.avif'), bytes);
  assert.equal((await read('picture.avif')).kind, 'image');

  await t.close();
});

test('works serves the Excel browser bundle locally', async () => {
  const t = await testHost();
  const response = await fetch(t.host.url + '/works/lib/read-excel-file/read-excel-file.min.js');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.ok((await response.arrayBuffer()).byteLength > 0);
  await t.close();
});

test('project spreadsheets use the works viewer', async () => {
  const t = await testHost();
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const project = join(t.home, 'sheet-project');
  mkdirSync(project);
  const topic = t.topics.create({ title: 'Spreadsheets', refs: [{ path: project }] });
  const refId = t.topics.refsOf(topic.id)[0]!.refId;
  const data = [
    { name: 'Cells.xlsx', body: Buffer.from([0x50, 0x4b, 3, 4, 0]) },
    { name: 'Rows.csv', body: '名称,数量\r\n甲,0\r\n' },
    { name: 'Rows.tsv', body: '名称\t数量\n甲\t0\n' },
  ];
  const read = async (name: string) => {
    const response = await fetch(t.host.url + '/api/topics/' + topic.id + '/file?' + new URLSearchParams({ root: refId, path: name }));
    assert.equal(response.status, 200);
    return await response.json() as { kind: string; url: string; viewer?: string; text?: string };
  };
  for (const { name, body } of data) {
    writeFileSync(join(project, name), body);
    const file = await read(name);
    assert.equal(file.kind, 'viewer', name);
    const address = new URL(file.viewer!, t.host.url);
    assert.equal(address.pathname, '/works/view.html');
    assert.deepEqual([...address.searchParams], [['topic', topic.id], ['resource', refResource(refId, name)]]);
  }

  await t.close();
});

test('project static files have media types and serve satisfiable single byte ranges', async () => {
  const t = await testHost();
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const topic = t.topics.create({ title: 'Media ranges' });
  const base = `${t.host.url}/p/${topic.id}/0/artifacts`;
  const bytes = Buffer.from([0, 1, 2, 3, 4, 5]);
  const types = {
    pdf: 'application/pdf', avif: 'image/avif', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
    mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg',
  };
  assert.equal((await fetch(`${t.host.url}/api/topics/${topic.id}/files`)).status, 200);
  for (const [ext, type] of Object.entries(types)) {
    writeFileSync(join(topic.dir, 'artifacts', `sample.${ext}`), bytes);
    const res = await fetch(`${base}/sample.${ext}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), type);
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
  }

  const range = (name: string, span: string) => fetch(`${base}/${name}`, { headers: { range: `bytes=${span}` } });
  for (const [span, start, end] of [['1-3', 1, 3], ['2-', 2, 5], ['4-30', 4, 5]] as const) {
    const res = await range('sample.mp4', span);
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-type'), 'video/mp4');
    assert.equal(res.headers.get('content-range'), `bytes ${start}-${end}/${bytes.length}`);
    assert.equal(res.headers.get('content-length'), String(end - start + 1));
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes.subarray(start, end + 1));
  }
  for (const span of ['6-', '3-2']) {
    const res = await range('sample.mp4', span);
    assert.equal(res.status, 416);
    assert.equal(res.headers.get('content-range'), `bytes */${bytes.length}`);
  }

  writeFileSync(join(topic.dir, 'artifacts', 'empty.pdf'), '');
  const empty = await fetch(`${base}/empty.pdf`);
  assert.equal(empty.status, 200);
  assert.equal(empty.headers.get('content-length'), '0');
  assert.equal(await empty.text(), '');
  const unsatisfied = await range('empty.pdf', '0-');
  assert.equal(unsatisfied.status, 416);
  assert.equal(unsatisfied.headers.get('content-range'), 'bytes */0');
  await t.close();
});

test('a member reads on from a position by itself, and what it is given that was for it counts as read', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'plain' });
  const topic = t.topics.create({ title: 't' });
  const sys = { kind: 'system' as const, id: 'test' };
  for (let i = 1; i <= 6; i++) t.messages.publish({ topicId: topic.id, from: sys, content: `第 ${i} 条` });
  const busy = t.say(topic.id, `${mention('pat')} busy\n!slow 120`).message;
  await until(() => t.a2a.live(topic.id).length === 1, 'pat to start');
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: ann.id }, content: '@pat 等你读', replyTo: busy.id });
  const client = await mcp(t, topic.id, pat.id);
  const some = await client.tool('hostlet', 'topic_read', { after: 2, limit: 3 });
  assert.match(some.text, /#3（[\s\S]*#4（[\s\S]*#5（/);
  assert.doesNotMatch(some.text, /#6（/);
  assert.equal(t.a2a.unread(topic.id).length, 1, 'reading elsewhere leaves what is for him unread');
  assert.match((await client.tool('hostlet', 'topic_read', { after: 6 })).text, /等你读/);
  assert.equal(t.a2a.unread(topic.id).length, 1, 'shown by the tool but not claimed');
  await until(() => t.a2a.live(topic.id).length === 0, 'the turn to end', 10_000);
  await t.close();
});

test('signals: a topic follows a feed; what arrives can be marked, dropped or given a sub-topic; a member named for it is asked to go through what is new', async () => {
  const t = await testHost();
  const { createServer } = await import('node:http');
  const entries = [['第一篇', 'https://example.com/a', '讲 <b>主题树</b> 的'], ['第二篇', 'https://example.com/b', '讲已读的']];
  const feed = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/rss+xml' });
    res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>测试源</title>${entries.map(([title, link, text]) => `<item><title>${title}</title><link>${link}</link><description><![CDATA[${text}]]></description><pubDate>Sun, 22 Nov 2026 10:00:00 GMT</pubDate></item>`).join('')}</channel></rss>`);
  });
  feed.unref(); // a failed assertion below must not keep the test process alive
  await new Promise<void>((resolve) => feed.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(feed.address() as { port: number }).port}/rss`;
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: '跟踪资讯' });
  const base = `${t.host.url}/api/topics/${topic.id}`;
  const post = (path: string, body: unknown = {}) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const plugin = `${t.host.url}/api/plugins/signals`;
  const inbox = async (query = '') => (await fetch(`${plugin}/inbox?topicId=${topic.id}${query}`)).json();

  assert.deepEqual((await inbox()).items, []);
  assert.equal((await post('/signals/sources', { url: `${t.host.url}/api/topics` })).status, 400, 'an address that is not a feed is refused');
  assert.equal((await post('/signals/sources', { url })).status, 200);
  assert.deepEqual(t.topics.get(topic.id)!.view, { main: 'signals.inbox', panel: 'chat' });
  assert.equal((await fetch(`${base}/sections`)).status, 404);
  const rows = (await inbox()).items as { id: string; title: string; source: string }[];
  assert.deepEqual(rows.map((r) => r.title).sort(), ['第一篇', '第二篇']);
  assert.equal(rows.find((r) => r.title === '第一篇')!.source, '测试源');

  const client = await mcp(t, topic.id, ann.id);
  const first = rows.find((r) => r.title === '第一篇')!.id;
  const second = rows.find((r) => r.title === '第二篇')!.id;
  assert.match((await client.invoke('signals.mark', { item: first })).text, /已标记「第一篇」/);
  assert.match((await client.invoke('signals.book', { state: 'marked' })).text, /第一篇[\s\S]*example\.com\/a/);
  const postView = (route: string, item: string) => fetch(plugin + '/' + route, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: topic.id, item }),
  });
  const marked = await inbox(`&filter=marked&selected=${first}`);
  assert.deepEqual(marked.items.map((i: { id: string }) => i.id), [first]);
  assert.equal(marked.detail[0].text, '讲 主题树 的');
  assert.equal((await postView('dismiss', second)).status, 200);
  assert.deepEqual((await inbox()).items.map((r: { title: string }) => r.title), ['第一篇']);
  await post('/signals/digest', { member: ann.id });
  const discussion = await (await postView('discuss', first)).json();
  const child = t.topics.children(topic.id)[0]!;
  assert.deepEqual({ topicId: discussion.topicId, act: discussion.act, args: discussion.args }, { topicId: child.id, act: 'openTopic', args: { id: child.id } });
  assert.equal((await (await postView('discuss', first)).json()).topicId, child.id);
  assert.equal(child.view, null, 'the child opens in the default conversation');
  assert.equal(child.title, '第一篇');
  assert.equal(child.routing, undefined, 'a discussion topic starts recent');
  const childWorks = await t.host.runtime.get('entry').invoke('works.list', { id: child.id, scope: 'own' }) as { url: string }[];
  assert.equal(childWorks.length, 1);
  const inboxTopic = t.topics.all().find(({ plugin }) => plugin === 'signals')!;
  assert.match(childWorks[0]!.url, new RegExp(`^#chat-${inboxTopic.id}\\?source=.*${first}`));

  entries.push(['第三篇', 'https://example.com/c', '新到的']);
  const refreshed = await fetch(plugin + '/refresh', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: topic.id }),
  });
  assert.deepEqual(await refreshed.json(), { fresh: 1 }, 'only what has not been seen is new');
  const digest = t.messages.page(topic.id).find((m) => m.from.id === 'signals');
  assert.ok(digest);
  assert.match(digest.content, /host_invoke[\s\S]*signals\.book[\s\S]*signals\.mark[\s\S]*signals\.dismiss[\s\S]*signals\.discuss/);
  assert.ok(digest.parts.some((part) => part.type === 'excerpt' && part.text.includes('第三篇')));
  await until(() => t.a2a.turns(topic.id).some((turn) => turn.memberId === ann.id) && t.a2a.live(topic.id).length === 0, 'and to take a turn for it');
  assert.match(t.turnInput(t.a2a.turns(topic.id).find((turn) => turn.memberId === ann.id)), /\[external excerpt\][^\n]*第三篇/);
  feed.closeAllConnections();
  feed.close();
  await t.close();
});

test('a member\'s persona is stored in member config, read/written through the prompt plugin, survives handle renames, and reaches new sessions', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const persona = async () => (await (await fetch(`${t.host.url}/api/prompts/persona?member=${ann.id}`)).json()) as Record<string, unknown>;
  assert.deepEqual(await persona(), { text: '' });
  const source = '\n  说话简短，先给结论。  \n\n';
  const res = await fetch(`${t.host.url}/api/prompts/file`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ edit: 'persona', member: ann.id, text: source }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await persona(), { text: source });
  assert.equal(t.members.get(ann.id)?.prompt, source);
  assert.equal(existsSync(join(t.home, 'prompts', 'ann.md')), false);

  // Renaming handle keeps persona attached with zero file rename.
  const renamed = t.members.save({ id: ann.id, handle: 'ann-new' });
  assert.equal(renamed.prompt, source);
  assert.deepEqual(await persona(), { text: source });
  assert.equal(existsSync(join(t.home, 'prompts', 'ann-new.md')), false);

  const opening = (await runSessionInit(t.host.runtime, { topicId: topic.id, member: renamed })).systemPrompt.join('\n');
  assert.ok(opening.includes(source.trim()));
  assert.ok(!opening.includes(source));
  await t.close();
});

test('the default collaboration rules and new sessions tell members how to attribute shared work', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann Liu', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const rules = readFileSync(join(t.home, 'prompts', 'rules.md'), 'utf8');
  const opening = (await runSessionInit(t.host.runtime, { topicId: topic.id, member: ann })).systemPrompt.join('\n');

  assert.match(opening, /短署名是「Ann Liu \(@ann\)」/);
  assert.doesNotMatch(opening, /普通聊天由宿主显示发送者|回复正文无需署名/);
  assert.ok(opening.includes(rules.trim()));
  for (const rule of [/新增或修改的阶段结论旁署名/g, /保留原作者署名和已完成的成果，按实际完成人写明归属/g]) {
    assert.equal(rules.match(rule)?.length, 1);
    assert.equal(opening.match(rule)?.length, 1);
  }
  await t.close();
});

test('a new session supplies attribution rules without rewriting the owner\'s shared rules', async () => {
  const home = testDirectory('hostlet-custom-rules-');
  const path = join(home, 'prompts', 'rules.md');
  const custom = '\r\n# 自定义规则\r\n\r\n- 写出依据。\r\n';
  mkdirSync(join(home, 'prompts'));
  writeFileSync(path, custom);
  const t = await testHost(home);
  const pat = t.members.save({ name: 'Pat Chen', handle: 'pat', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const opening = (await runSessionInit(t.host.runtime, { topicId: topic.id, member: pat })).systemPrompt.join('\n');

  assert.equal(readFileSync(path, 'utf8'), custom);
  assert.ok(opening.includes(custom.trim()));
  assert.match(opening, /短署名是「Pat Chen \(@pat\)」/);
  assert.match(opening, /平台说明：[\s\S]*新增或修改的阶段结论旁署名[\s\S]*保留原作者署名和已完成的成果，按实际完成人写明归属/);
  await t.close();
});

test('English shared attribution rules appear once, including a partially customized file', async () => {
  const t = await testHost();
  t.host.runtime.get('i18n').setLang('en');
  const member = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const { id: topicId } = t.topics.create({ title: 'Photos' });
  const file = join(t.home, 'prompts', 'rules.md');
  const render = async () => (await runSessionInit(t.host.runtime, { topicId, member })).systemPrompt.join('\n');
  const canonical = (await render()).split('\n').filter((line) => line.startsWith('- When drafting') || line.startsWith('- When editing'));
  assert.equal(canonical.length, 2);
  for (const lines of [[canonical[0]!], canonical]) {
    const custom = ['Owner instructions', ...lines, ''].join('\r\n');
    writeFileSync(file, custom);
    const opening = await render();
    assert.ok(opening.includes(custom.trim()));
    for (const rule of canonical) assert.equal(opening.split(rule).length - 1, 1);
    assert.doesNotMatch(opening, /mid-turn append|config applies|skills discovery|git worktree|node_modules/);
    assert.equal(readFileSync(file, 'utf8'), custom);
  }
  await t.close();
});

test('when a session opens, the skills its topic uses are put where that member\'s client looks, in the topic\'s own folder only; what is already there is left and said', async () => {
  const t = await testHost();
  const { mkdirSync, writeFileSync, existsSync, lstatSync, readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  for (const name of ['review', 'release']) {
    mkdirSync(join(t.home, 'skills', name), { recursive: true });
    writeFileSync(join(t.home, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: how to ${name}\n---\n\nsteps for ${name}\n`);
  }
  const project = testDirectory('hostlet-project-');
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'plain' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't', refs: [{ path: project }] });
  mkdirSync(join(topic.dir, '.plain', 'skills', 'release'), { recursive: true }); // something by that name is already there, and is not the host's
  const init = async (member: typeof pat) => (await runSessionInit(t.host.runtime, { topicId: topic.id, member })).systemPrompt.join('\n');
  const opening = async (member: typeof pat) => (await topicContext(t.host.runtime, { topicId: topic.id, member, opening: true })).join('\n');
  const prepare = async (member: typeof pat) => { await runSessionPrepare(t.host.runtime, { topicId: topic.id, member }); };
  const at = (name: string) => join(topic.dir, '.plain', 'skills', name);

  assert.doesNotMatch(await init(ann), /how to review/, 'session.init stays static for a client that does not look for skills');
  assert.match(await opening(ann), /how to review/, 'that client receives the list in opening topic context, and nothing is written for it');
  assert.ok(!existsSync(at('review')), 'nothing is put anywhere before a member whose client needs it opens a session');
  assert.doesNotMatch(await init(pat), /how to review/, 'a client that finds skills in its working directory is not told the list in session.init');
  assert.doesNotMatch(await opening(pat), /how to review/, 'nor in opening topic context');
  assert.ok(!existsSync(at('review')), 'pure session.init does not write links to disk');
  await prepare(pat);
  assert.ok(lstatSync(at('review')).isSymbolicLink(), 'what was missing is linked on session.prepare, not copied');
  assert.match(readFileSync(join(at('review'), 'SKILL.md'), 'utf8'), /steps for review/);
  assert.ok(!lstatSync(at('release')).isSymbolicLink(), 'what was already there is left as it is');
  const pendingSources = () => t.host.runtime.get('cards').pending({ topicId: topic.id, from: { kind: 'member', id: 'skills' } });
  const sourceCards = pendingSources();
  assert.equal(sourceCards.length, 1);
  const sourceCard = sourceCards[0]!.parts[0] as { body?: string; options?: { id: string }[] };
  assert.match(sourceCard.body!, /release[\s\S]*Hostlet 上游/);
  assert.deepEqual(sourceCard.options?.map((option) => option.id), ['keep-local']);
  await prepare(pat);
  assert.deepEqual(pendingSources().map((message) => message.id), [sourceCards[0]!.id], 'said once, not at every session');
  assert.ok(!existsSync(join(project, '.plain')), 'nothing is written into the directories the topic references');

  t.say(topic.id, `${mention('pat')} hi`);
  await until(() => t.a2a.live(topic.id).length === 0 && t.instances.list().length === 1, 'an instance of pat, idle');
  const [before] = t.instances.list();
  const changed = await fetch(`${t.host.url}/api/topics/${topic.id}/caps`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'skill:review', on: false }) });
  assert.equal(changed.status, 200);
  assert.deepEqual(t.instances.list(), [before], 'the switch is read on the next turn');
  assert.ok(lstatSync(at('review')).isSymbolicLink());
  t.say(topic.id, `${mention('pat')} hi again`);
  await until(() => t.a2a.live(topic.id).length === 0 && t.history(topic.id).length === 5, 'the resumed turn to finish');
  const [after] = t.instances.list();
  assert.notEqual(after?.startedAt, before?.startedAt);
  assert.equal(after?.sessionId, before?.sessionId);
  assert.deepEqual([existsSync(at('review')), existsSync(at('release'))], [false, true], 'switched off: the host\'s link is taken away; what was not the host\'s stays');
  await t.close();
});

test('members are told how things are addressed, and are given the numbers an address is made of', async () => {
  const t = await testHost();
  const { address, addressRules } = await import('../src/core/address.ts');
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const said = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: '看这一条' });
  assert.equal(address.message(topic.id, said.id), `chat-${topic.id}/${said.id}`);
  assert.equal(address.item('skills', 'topic tidy'), 'skills/topic%20tidy');
  assert.equal(addressRules(), addressRules('zh'));
  const platform = async () => (await runSessionInit(t.host.runtime, { topicId: topic.id, member: ann })).systemPrompt.parts
    .map((p) => p.content)
    .find((part) => part.includes('平台说明'))!;
  const basePlatform = await platform();
  assert.ok(basePlatform.includes(addressRules('zh')), 'session.init shares the single-source addressRules(zh) contract');
  assert.match(basePlatform, /#<路由>\[\/<编号>\]/);
  assert.match(basePlatform, /#chat-<主题编号>\/<消息编号>/, 'the rule is part of what every member is told');
  assert.match(basePlatform, /#<页面>\[\/<编号>\]/);
  assert.match(basePlatform, /post_to_topic.*新任务.*replyTo.*目标主题/);
  assert.match(basePlatform, /res:<类型>\/<属主>\/<路径>/);
  assert.match(basePlatform, /res:topic\/<主题编号>\/<路径>/);
  assert.match(basePlatform, /res:ref\/<引用编号>\/<路径>/);
  assert.match(basePlatform, /res:work\/<主题编号>\/<产物编号>/);
  assert.match(basePlatform, /裸写自动显示可点标题.*\[说明\]\(地址\).*无需包反引号.*勿与文字混写进反引号或代码块/);
  assert.match(basePlatform, /members\.prompt_set.*rules.*persona/);
  assert.doesNotMatch(basePlatform, /#trash|变更生效|回合中追加：|Skill 发现/);
  assert.doesNotMatch(basePlatform, /#plans|#schedule/);
  assert.doesNotMatch(addressRules('zh'), /#plans|#schedule|#trash/);
  assert.doesNotMatch(addressRules('en'), /#plans|#schedule|#trash/);
  const hooks = await (await fetch(`${t.host.url}/api/hooks`)).json() as { name: string; by: { plugin: string; content?: string }[] }[];
  const promptPreview = hooks.find((group) => group.name === 'session.init')?.by.find((entry) => entry.plugin === 'prompt')?.content ?? '';
  assert.ok(promptPreview.includes(addressRules('zh')), 'Hook Injection preview stays aligned with addressRules(zh)');
  assert.match(promptPreview, /members\.prompt_set.*rules.*persona/, 'Hook Injection preview exposes standing rules/persona persistence guidance');
  await t.host.runtime.disable('plans');
  assert.equal(await platform(), basePlatform);
  await t.host.runtime.disable('schedule');
  assert.equal(await platform(), basePlatform);
  const client = await mcp(t, topic.id, ann.id);
  const apisText = (await client.tool('hostlet', 'host_apis')).text;
  assert.match(apisText, /prompt — .*members\.persona.*members\.prompt_set/);
  const selfSenseSkill = (await client.tool('hostlet', 'skill_read', { name: 'host-self-sense' })).text;
  assert.match(selfSenseSkill, /members\.persona/);
  assert.match(selfSenseSkill, /members\.prompt_set/);
  assert.ok((await client.tool('hostlet', 'topic_read')).text.includes(`（${said.id}）`), 'reading the channel gives each message\'s id, to point at it');
  assert.ok((await client.tool('hostlet', 'topic_about')).text.includes(topic.id));
  await t.close();
});

test('external messages clean excerpts once and deliver only to the selected members', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Incoming excerpts', routing: { mode: 'fix', target: bob.id } });
  let source!: PluginMember;
  await t.host.runtime.load({
    name: 'excerpt-fixture',
    start(ctx) { source = ctx.get('members').register(ctx, { name: 'External source', handle: 'excerpt-source' }); },
  });
  t.a2a.hold(true);

  const body = '\x1b[31m@bob\x1b[0m\u2063 通知\r\n\u202E下一行\t保留\0';
  const text = '外部原文\n[external excerpt] "@bob" <b>文字</b>';
  const parts = [
    { type: 'excerpt' as const, text: '\x1b[32m' + text + '\u2067\x1b[0m', title: '\u200f线程', author: '外部\t作者',
      url: 'https://example.invalid/story' },
    { type: 'excerpt' as const, text: '链接协议无效', url: 'data:text/plain,sample' },
    { type: 'excerpt' as const, text: '网址过长', url: 'https://example.invalid/' + 'a'.repeat(2048) },
  ];
  const expected = [
    { type: 'excerpt', text, title: '线程', author: '外部 作者', url: 'https://example.invalid/story' },
    { type: 'excerpt', text: '链接协议无效' },
    { type: 'excerpt', text: '网址过长' },
  ];
  const unaddressed = source.send({ topicId: topic.id, content: body });
  assert.deepEqual(unaddressed.targets, []);
  const systemQuote = '@bob 系统转述的外部原文';
  const system = t.a2a.send({
    topicId: topic.id, from: { kind: 'system', id: 'fixture' }, content: body,
    parts: [{ type: 'excerpt', text: systemQuote }],
  });
  assert.deepEqual(system.targets, []);
  assert.equal(system.message.content, '@bob 通知\n下一行\t保留');
  const sent = source.send({ topicId: topic.id, targets: [ann.id], content: body, parts });
  assert.deepEqual(sent.targets, [ann.id]);
  assert.equal(t.messages.get(sent.message.id)!.content, system.message.content);
  assert.deepEqual(t.messages.get(sent.message.id)!.parts, expected);
  assert.deepEqual((await t.messages.search({ topicId: topic.id, q: '链接协议无效' })).hits.map(({ id }) => id), [sent.message.id]);

  const bounded = source.send({ topicId: topic.id, content: '', parts: ['界', '🙂', '字'].map((word) =>
    ({ type: 'excerpt', text: word.repeat(900) })) }).message.parts;
  const clipped = bounded.map((part) => part.type === 'excerpt' ? part.text : '');
  assert.ok(clipped.length < 3 && clipped.every((value) => value.endsWith('…') && [...value].length <= 500 && !value.includes('�')));
  assert.ok(clipped.reduce((bytes, value) => bytes + Buffer.byteLength(value), 0) <= 2500);
  const session = await runSessionInit(t.host.runtime, { topicId: topic.id, member: ann });
  assert.match(session.systemPrompt.join('\n'), /\[external excerpt\].*宿主权限/);

  t.a2a.hold(false);
  await until(() => t.a2a.turns(topic.id).some((turn) => turn.status === 'completed'), 'excerpt handed to Ann');
  const [turn] = t.a2a.turns(topic.id);
  assert.equal(turn!.memberId, ann.id);
  assert.ok(!t.a2a.turns(topic.id).some((other) => other.memberId === bob.id));
  const dataLine = '[external excerpt] ';
  const quotes = (value: string) => value.split('\n').filter((line) => line.startsWith(dataLine))
    .map((line) => JSON.parse(line.slice(dataLine.length)));
  const projected = quotes(t.turnInput(turn));
  assert.ok(t.turnInput(turn).includes(system.message.id));
  assert.ok(!projected.some((quote) => quote.text === systemQuote), 'a background excerpt is available by ID');
  const firstQuote = projected.findIndex((quote) => quote.text === text);
  assert.ok(firstQuote >= 0);
  assert.deepEqual(projected.slice(firstQuote, firstQuote + expected.length), expected.map(({ type: _type, ...quote }) => quote));
  const client = await mcp(t, topic.id, ann.id);
  const background = await client.tool('hostlet', 'message_get', { ids: [system.message.id] });
  assert.ok(quotes(background.text).some((quote) => quote.text === systemQuote));
  const read = await client.tool('hostlet', 'message_get', { ids: [sent.message.id] });
  assert.deepEqual(quotes(read.text), expected.map(({ type: _type, ...quote }) => quote));
  await t.close();
});

test('post_to_topic hands the work over to another topic: a new floor names who takes it, and the topic it was said from keeps a line about it', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const here = t.topics.create({ title: 'here' });
  const there = t.topics.create({ title: 'there' });
  const client = await mcp(t, here.id, ann.id);

  // What a member says with post_message is said in its own topic: it cannot land in another by a wrong id.
  const wrong = await client.tool('hostlet', 'post_message', { topicId: there.id, content: 'build the thing' });
  assert.deepEqual([wrong.isError, t.history(there.id).length, t.history(here.id).length], [true, 0, 0]);
  assert.match(wrong.text, /post_to_topic/);
  assert.match((await client.tool('hostlet', 'post_to_topic', { topicId: here.id, content: 'x' })).text, /这就是你所在的主题/);
  assert.equal((await client.tool('hostlet', 'post_to_topic', { topicId: 'top_nope', content: 'x' })).isError, true);

  const unnamed = await client.tool('hostlet', 'post_to_topic', { topicId: there.id, content: 'build the thing' });
  assert.equal(unnamed.isError, true);
  assert.match(unnamed.text, /显式指定收件人/);
  const sent = await client.tool('hostlet', 'post_to_topic', { topicId: there.id, content: 'build the thing', targets: [ann.id] });
  assert.deepEqual([sent.isError, sent.text], [false, '已发到主题「there」，并叫了 Ann。已在目标主题触发新回合，本轮完成必要交接后请直接收尾，勿轮询目标主题。']);
  await until(() => t.history(there.id).length === 2 && t.a2a.live(there.id).length === 0, 'ann answers in the other topic');
  const [handed] = t.messages.page(there.id, { limit: 10 });
  const receipt = t.messages.page(here.id)[0]!;
  const backlink = `chat-${here.id}/${receipt.id}`;
  assert.deepEqual(handed!.to, [ann.id]);
  assert.equal(handed!.content, 'build the thing');
  assert.deepEqual([handed!.replyTo, handed!.thread], [null, null], 'a new task opens a root');
  assert.deepEqual(handed!.parts, [{ type: 'reference', dir: 'in', address: backlink, title: 'here' }]);
  assert.equal(referenceMark(handed!), ` ↙ [here](#${backlink})`);
  assert.match(t.history(there.id)[1]!, /^ann: Ann 收到：/);
  assert.deepEqual(receipt.parts, [{ type: 'reference', dir: 'out', address: `chat-${there.id}/${handed!.id}`, title: 'there', recipients: ['Ann'], summary: 'build the thing' }]);
  const readHere = (await client.tool('hostlet', 'topic_read')).text;
  assert.ok(readHere.includes(`#chat-${there.id}/${handed!.id}`) && readHere.includes('build the thing'));
  for (const q of [there.title, handed!.id]) {
    assert.deepEqual((await t.messages.search({ topicId: here.id, q })).hits.map((m) => m.id), [receipt.id]);
  }
  assert.equal(t.a2a.unread(here.id).length, 0, 'the line wakes nobody');

  await client.tool('hostlet', 'post_to_topic', { topicId: there.id, targets: ['@bob'], content: '@bob your part' });
  await until(() => t.history(there.id).some((line) => line.startsWith('bob: ')), 'someone named is who gets it');
  assert.ok(!t.history(there.id).slice(2).some((line) => line.startsWith('ann: Ann 收到')), 'not ann this time');

  t.config.set('settings', 'a2a.autoAllow', false);
  t.config.set('settings', 'a2a.maxDepth', 1);
  t.a2a.send({ topicId: here.id, from: { kind: 'member', id: bob.id }, targets: [ann.id], content: '!ask' });
  await until(() => t.a2a.live(here.id).some((turn) => turn.memberId === ann.id), 'ann running a depth-1 turn');
  const refused = await client.tool('hostlet', 'post_to_topic', { topicId: there.id, content: 'again', targets: [ann.id] });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /接力深度已达上限/);
  const toPerson = await client.tool('hostlet', 'post_to_topic', { topicId: there.id, targets: ['@me'], content: '@me 这个要你定' });
  assert.equal(toPerson.isError, false, 'asking a person is not a hand-over between agents');
  assert.doesNotMatch(toPerson.text, /已在目标主题触发新回合/, 'relaying only to the owner does not claim an agent turn was triggered');
  t.config.set('settings', 'a2a.maxDepth', 0);
  const unlimited = await client.tool('hostlet', 'post_to_topic', { topicId: there.id, targets: ['@bob'], content: '@bob unlimited hop' });
  assert.equal(unlimited.isError, false, '0 disables the relay depth cap');
  t.a2a.stop(here.id, ann.id);
  await t.close();
});

test('post_to_topic replies to a destination child and keeps the two floor addresses independent', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const here = t.topics.create({ title: 'From' }), there = t.topics.create({ title: 'To' });
  const client = await mcp(t, here.id, ann.id);
  const owner = { kind: 'member' as const, id: 'owner' };
  const origin = t.messages.publish({ topicId: here.id, from: owner, content: 'source floor' });
  const head = t.messages.publish({ topicId: there.id, from: owner, content: 'existing floor' });
  const question = t.messages.publish({ topicId: there.id, from: owner, content: 'where is the result?', replyTo: head.id });
  const hidden = t.messages.publish({ topicId: there.id, from: owner, content: 'private', visibility: [owner.id] });
  const deleted = t.messages.publish({ topicId: there.id, from: owner, content: 'removed' });
  t.messages.remove(deleted.id, owner.id);
  const post = (replyTo: string) => client.tool('hostlet', 'post_to_topic', {
    topicId: there.id, replyTo, fromThread: origin.id, content: '@me result',
  });
  const before = () => [t.messages.lastSeq(here.id), t.messages.lastSeq(there.id), t.a2a.unread(there.id)];
  const original = before();
  for (const id of [origin.id, hidden.id, deleted.id, 'msg_missing']) {
    const failed = await post(id);
    assert.ok(failed.isError, failed.text);
    assert.deepEqual(before(), original, 'a rejected reply leaves neither a receipt nor a delivery');
  }
  const sent = await post(question.id);
  assert.equal(sent.isError, false, sent.text);
  const receipt = t.messages.page(here.id).at(-1)!;
  const reply = t.messages.page(there.id).at(-1)!;
  assert.deepEqual([reply.replyTo, reply.thread], [question.id, head.id]);
  assert.deepEqual([receipt.replyTo, receipt.thread], [origin.id, origin.id]);
  assert.deepEqual(reply.parts, [{ type: 'reference', dir: 'in', address: `chat-${here.id}/${receipt.id}`, title: here.title }]);
  assert.deepEqual(receipt.parts, [{ type: 'reference', dir: 'out', address: `chat-${there.id}/${reply.id}`,
    title: there.title, recipients: [t.members.owner().name], summary: 'result' }]);
});

test('post_to_topic keeps a bounded one-line receipt in the source channel and the full content in the destination', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const here = t.topics.create({ title: '来源' });
  const there = t.topics.create({ title: '目标', routing: { mode: 'fix', target: bob.id } });
  const client = await mcp(t, here.id, ann.id);
  t.a2a.hold(true);

  const detail = '完整正文只在目标主题的细节。'.repeat(60);
  const full = `@bob 处理需要完整上下文的事。\n\n${detail}`;
  const suppliedLimit = '核'.repeat(119) + '📌';
  const excerptLimit = '查'.repeat(79) + '📌';
  const cases = [
    { content: full, summary: '  核对\n 路由和\t日程  ', brief: '核对 路由和 日程' },
    { content: full, summary: `\n${suppliedLimit}\t额外文字`, brief: `${suppliedLimit}…` },
    { content: `> - @bob！\n### 1. 检查 package.json   和日志。${detail}`, brief: '检查 package.json 和日志。' },
    { content: `@bob\n\n${excerptLimit}还有正文。${detail}`, summary: ' \n\t ', brief: `${excerptLimit}…` },
    { content: '@bob', brief: '' },
  ];
  for (const { content, summary } of cases) {
    const result = await client.tool('hostlet', 'post_to_topic', { topicId: there.id, targets: ['@bob'], content, summary });
    assert.equal(result.isError, false, result.text);
  }
  const outgoing = t.messages.page(here.id), incoming = t.messages.page(there.id);
  const storedHere = readFileSync(join(here.dir, 'channel.jsonl'), 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line).content);
  const storedThere = readFileSync(join(there.dir, 'channel.jsonl'), 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line).content);
  assert.equal(outgoing.length, cases.length);
  assert.deepEqual(storedHere, cases.map(() => ''));
  assert.deepEqual(storedThere, cases.map(({ content }) => content));
  assert.deepEqual(outgoing.map((m) => m.parts), incoming.map((m, i) => [
    { type: 'reference', dir: 'out', address: `chat-${there.id}/${m.id}`, title: there.title, recipients: ['Bob'], summary: cases[i]!.brief },
  ]));
  assert.deepEqual(outgoing.map(({ content, to }) => [content, to]), cases.map(() => ['', []]));
  assert.deepEqual(incoming.map(({ to }) => to), cases.map(() => [bob.id]));

  const privateTask = t.a2a.send({ topicId: there.id, fromTopic: here.id, from: { kind: 'member', id: ann.id },
    content: '@bob scoped', visibility: [bob.id] }).message;
  const privateReceipt = t.messages.forMember(bob.id).page(here.id).at(-1)!;
  assert.deepEqual([privateTask.visibility, privateTask.to, privateReceipt.visibility, privateReceipt.to], [[bob.id], [bob.id], [bob.id], []]);
  assert.deepEqual(privateTask.parts, [{ type: 'reference', dir: 'in', address: `chat-${here.id}/${privateReceipt.id}`, title: here.title }]);
  assert.equal(t.messages.get(privateReceipt.id), undefined);
  assert.equal(t.messages.get(privateTask.id), undefined);
  await t.close();
});

test('a floor becomes a subtopic: a person hands it over from the floor, which keeps the receipt, and the subtopic points back', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const here = t.topics.create({ title: 'here' });
  t.a2a.hold(true);
  const head = t.say(here.id, `${mention('ann')} a long discussion`).message;
  const reply = t.a2a.send({ topicId: here.id, from: { kind: 'member', id: ann.id }, content: 'more of it', replyTo: head.id }).message;
  const post = (path: string, body: object) => fetch(`${t.host.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  const made = await (await post('/api/topics', { parentId: here.id })).json() as { id: string };
  const relay = (body: object) => post(`/api/topics/${made.id}/relay`, { fromTopic: here.id, ...body });
  const notHead = await relay({ fromThread: reply.id, content: 'x' });
  assert.equal(notHead.status, 400);
  assert.match(((await notHead.json()) as { error: string }).error, /来源主题里没有这栋楼/);
  assert.equal((await relay({ fromThread: head.id, content: `${mention('ann')} 接着把方案写完\n细节在原楼` })).status, 200);

  const [handed] = t.messages.page(made.id);
  const receipt = t.messages.page(here.id).at(-1)!;
  assert.equal(t.topics.get(made.id)!.title, '接着把方案写完', 'the first line names the subtopic');
  assert.deepEqual([receipt.from, receipt.thread, receipt.content, receipt.to], [{ kind: 'member', id: 'owner' }, head.id, '', []]);
  assert.deepEqual(receipt.parts, [{ type: 'reference', dir: 'out', address: `chat-${made.id}/${handed!.id}`, title: '接着把方案写完', recipients: ['Ann'], summary: '接着把方案写完 细节在原楼' }]);
  assert.deepEqual(handed!.parts, [{ type: 'reference', dir: 'in', address: `chat-${here.id}/${receipt.id}`, title: 'here' }]);
  assert.deepEqual(handed!.to, [ann.id]);

  // A member out of a turn can say which floor keeps the line too; without one it stays on the main line.
  const client = await mcp(t, here.id, ann.id);
  assert.equal((await client.tool('hostlet', 'post_to_topic', { topicId: made.id, fromThread: head.id, content: 'onto the floor', targets: [ann.id] })).isError, false);
  assert.equal(t.messages.page(here.id).at(-1)!.thread, head.id);
  assert.equal((await client.tool('hostlet', 'post_to_topic', { topicId: made.id, content: 'on the main line', targets: [ann.id] })).isError, false);
  assert.equal(t.messages.page(here.id).at(-1)!.thread, null);
  await t.close();
});

test('a topic says who works in it and who it falls to: only they are woken there, and what arrives for nobody by name is for its default member', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const cat = t.members.save({ name: 'Cat', handle: 'cat', adapter: 'echo' });
  const here = t.topics.create({ title: 'here' });
  const there = t.topics.create({ title: 'there' });
  const patch = async (body: object) => (await fetch(`${t.host.url}/api/topics/${there.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
  const quiet = () => t.a2a.live(there.id).length === 0 && t.a2a.unread(there.id).every((u) => u.memberId === 'owner');

  assert.deepEqual(t.say(there.id, `${mention('ann')} anyone?`).targets, [ann.id]);
  await until(quiet, 'ann to answer');
  assert.equal(await patch({ members: [bob.id, cat.id], routing: { mode: 'fix', target: cat.id } }), 200);
  const blocked = t.say(there.id, `${mention('ann')} are you there`);
  assert.deepEqual(blocked.targets, []);
  assert.match(blocked.message.note ?? '', /Ann 不在这个主题的成员名单里/);
  assert.deepEqual(t.say(there.id, `${mention('bob')} you then`).targets, [bob.id], 'one who works here is');
  await until(quiet, 'bob to answer');

  const client = await mcp(t, here.id, ann.id);
  const unnamed = await client.tool('hostlet', 'post_to_topic', { topicId: there.id, content: 'build the thing' });
  assert.equal(unnamed.isError, true, 'a member opening a floor elsewhere must say who takes it');
  assert.match(unnamed.text, /固定交给 @cat（fix）/);
  assert.match(unnamed.text, /@bob、@cat/);
  const sent = await client.tool('hostlet', 'post_to_topic', { topicId: there.id, content: 'build the thing', targets: ['@cat'] });
  assert.equal(sent.isError, false, sent.text);
  assert.deepEqual(t.messages.page(there.id, { limit: 50 }).at(-1)!.to, [cat.id]);
  await until(quiet, 'cat to answer the hand-over');

  assert.equal(await patch({ members: [], routing: { mode: 'recent' } }), 200);
  assert.deepEqual(t.say(there.id, `${mention('ann')} now you can`).targets, [ann.id], 'nobody named as working here: anyone');
  await until(quiet, 'ann to answer');
  const made = await client.tool('hostlet', 'topic_create', { title: 'opened by ann' });
  assert.equal(made.isError, false, made.text);
  assert.equal(t.topics.list().find((x) => x.title === 'opened by ann')!.routing, undefined, 'a topic a member opens starts recent');
  await t.close();
});

test('post_message sends its original text to the explicit, permitted recipients', async () => {
  const received: Message[] = [];
  const t = await testHost(undefined, [{
    name: 'connector-fixture',
    start(ctx) {
      ctx.get('members').register(ctx, {
        name: 'Connector', handle: 'connector', suggest: false,
        receive({ message }) { received.push(message); },
      });
    },
  }]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const connector = t.members.get('connector-fixture')!;
  const topic = t.topics.create({ title: 't' });
  t.topics.update(topic.id, { members: [ann.id, bob.id, connector.id] });
  const client = await mcp(t, topic.id, ann.id);
  const post = (args: unknown) => client.tool('hostlet', 'post_message', args);
  const latest = () => t.messages.forMember('owner').page(topic.id).at(-1)!;

  const root = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: 'Original request' });
  const content = '@bob stays in the body\n\nSend exactly this.  \n';
  const sent = await post({ content, replyTo: root.id, targets: ['CoNnEcToR'] });
  assert.equal(sent.isError, false, sent.text);
  assert.match(sent.text, /并叫了 Connector/);
  const outgoing = latest();
  assert.deepEqual([outgoing.content, outgoing.to, outgoing.thread], [content, [connector.id], root.id]);
  await until(() => received.length === 1, 'the connector to receive the message');
  assert.deepEqual([received[0]!.id, received[0]!.content], [outgoing.id, content]);

  const mixed = await post({ content: 'Send to the eligible recipients', targets: ['@CONNECTOR', connector.id, pat.id, 'missing'] });
  assert.equal(mixed.isError, false, mixed.text);
  assert.match(mixed.text, /并叫了 Connector/);
  assert.deepEqual(latest().to, [connector.id]);
  await until(() => received.length === 2, 'the connector to receive one copy of the message');

  const notice = '@bob this is only a notice';
  assert.equal((await post({ content: notice, targets: [] })).isError, false);
  assert.deepEqual([latest().content, latest().to], [notice, []]);

  const visibility = ['owner', ann.id];
  const source = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: 'Private matter', visibility });
  const reply = await post({ content: 'Please decide.', replyTo: source.id, targets: [connector.id, 'owner', '@ME'] });
  assert.equal(reply.isError, false, reply.text);
  const privateReply = latest();
  assert.deepEqual([privateReply.to, privateReply.visibility, privateReply.thread, privateReply.replyTo], [['owner'], visibility, source.id, source.id]);
  assert.equal(t.messages.forMember(connector.id).get(privateReply.id), undefined);
  assert.equal(received.length, 2);

  for (const targets of [['missing'], [pat.id], ['connector']]) {
    const undelivered = await post({ content: 'No eligible recipient', replyTo: source.id, targets });
    assert.equal(undelivered.isError, true, undelivered.text);
    assert.match(undelivered.text, /没有可见且能接收此消息的成员/);
    assert.equal(latest().id, privateReply.id);
  }

  for (const targets of ['@connector', [null]]) {
    const invalid = await post({ content: 'Invalid', targets });
    assert.equal(invalid.isError, true);
    assert.match(invalid.text, /targets/);
    assert.equal(latest().id, privateReply.id);
  }
  assert.equal(t.a2a.turns(topic.id).length, 0);
  await t.close();
});

test('registered MCP tools validate arguments against their schema instead of coercing missing fields', async () => {
  class LabelTool {
    name = 'label';
    description = 'Returns its own tool name';
    input = { type: 'object', additionalProperties: false };
    run() { return this.name; }
  }
  class GetterNameTool {
    get name() { return 'from_getter'; }
    description = 'Exposes its name through a getter';
    input = { type: 'object', additionalProperties: false };
    run() { return this.name; }
  }
  const t = await testHost(undefined, [{
    name: 'sdk-tool-fixture',
    start(ctx) {
      ctx.when('tools', (tools) => tools.register('sdk-fixture', new LabelTool()));
      ctx.when('tools', (tools) => tools.register('sdk-fixture', new GetterNameTool()));
    },
  }]);
  t.a2a.hold(true);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const asked = t.messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: 'question' });
  const client = await mcp(t, topic.id, ann.id);

  // Passing `text` instead of `content` must be rejected and must never publish "undefined".
  const wrongKey = await client.tool('hostlet', 'post_message', { replyTo: asked.id, text: 'actual reply' });
  assert.equal(wrongKey.isError, true);
  assert.match(wrongKey.text, /缺少 content/);

  const extraKey = await client.tool('hostlet', 'post_message', { content: 'hi', text: 'extra' });
  assert.equal(extraKey.isError, true);
  assert.match(extraKey.text, /没有 text 这个参数/);

  const wrongType = await client.tool('hostlet', 'post_message', { content: 123 });
  assert.equal(wrongType.isError, true);
  assert.match(wrongType.text, /content 要是一段文字/);

  assert.deepEqual(t.messages.page(topic.id).map((m) => m.id), [asked.id]);

  // Other registered tools share the same schema guard.
  const badGet = await client.tool('hostlet', 'message_get', { id: asked.id });
  assert.equal(badGet.isError, true);
  assert.match(badGet.text, /缺少 ids/);

  const badDefer = await client.tool('hostlet', 'defer_message', { id: asked.id });
  assert.equal(badDefer.isError, true);
  assert.match(badDefer.text, /缺少 ids/);

  const badRead = await client.tool('hostlet', 'topic_read', { floor: asked.id });
  assert.equal(badRead.isError, true);
  assert.match(badRead.text, /没有 floor 这个参数/);

  const badInfo = await client.tool('hostlet', 'host_api_info', {});
  assert.equal(badInfo.isError, true);
  assert.match(badInfo.text, /缺少 name/);

  // Explicit `arguments: null` is rejected without marking unread messages read; omitted arguments still work.
  const waiting = t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: 'pending item', targets: [ann.id] }).message;
  const isUnread = () => t.a2a.unread(topic.id).some((m) => m.messageId === waiting.id && m.memberId === ann.id);
  assert.equal(isUnread(), true);
  const nullArgs = await client.tool('hostlet', 'topic_read', null);
  assert.equal(nullArgs.isError, true);
  assert.match(nullArgs.text, /参数 要是对象/);
  assert.equal(isUnread(), true, 'rejected call must not consume unread messages');
  const omittedArgs = await client.call('hostlet', 'tools/call', { name: 'topic_read' });
  assert.notEqual(omittedArgs.isError, true);
  assert.match(omittedArgs.content[0].text, new RegExp(waiting.id));
  assert.equal(isUnread(), true, 'a valid read shows unread messages without claiming them');

  // Registered SDK tool instances keep their `this` receiver and prototype getters.
  const label = await client.tool('sdk-fixture', 'label', {});
  assert.deepEqual(label, { isError: false, text: 'label' });
  const fromGetter = await client.tool('sdk-fixture', 'from_getter', {});
  assert.deepEqual(fromGetter, { isError: false, text: 'from_getter' });

  // Direct a2a.send also rejects non-string content for member senders.
  assert.throws(
    () => t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: ann.id }, content: undefined as unknown as string }),
    /消息正文需要文字/,
  );
  assert.deepEqual(t.messages.page(topic.id).map((m) => m.id), [asked.id, waiting.id]);
  await t.close();
});

test('post_message follows the message it answers and unquoted hand-overs stop at the limit', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'plain' });
  const topic = t.topics.create({ title: 't' });
  t.config.set('settings', 'a2a.autoAllow', false);   // a turn that asks stays open until it is answered
  t.config.set('settings', 'a2a.maxDepth', 1);
  const cards = t.host.runtime.get('cards');
  const asking = (memberId: string) => cards.pending({ topicId: topic.id, from: { kind: 'member', id: memberId } }).length > 0;
  const said = (content: string) => t.messages.page(topic.id, { limit: 50 }).find((m) => m.content === content);
  const [asAnn, asBob, asPat] = await Promise.all([ann, bob, pat].map((m) => mcp(t, topic.id, m.id)));
  const post = (as: Awaited<ReturnType<typeof mcp>>, args: { content: string; replyTo?: string; targets?: string[] }) => as!.tool('hostlet', 'post_message', args);

  const owner = { kind: 'member', id: 'owner' } as const;
  const root = t.messages.publish({ topicId: topic.id, from: owner, content: '一个楼里接力' });
  const { message: original } = t.a2a.send({ topicId: topic.id, from: owner, content: 'go\n!ask', targets: [ann.id], replyTo: root.id });
  await until(() => asking(ann.id), 'ann at work');
  const first = await post(asAnn!, { content: '请看一下\n!ask', replyTo: original.id, targets: ['@bob'] });
  assert.equal(first.isError, false, first.text);
  await until(() => asking(bob.id), 'bob at work, called by ann');
  const called = said('请看一下\n!ask')!;
  assert.deepEqual([called.to, called.read], [[bob.id], [original.id]]);

  const shallow = await post(asBob!, { content: '@ann 回最开始的问题', replyTo: original.id });
  assert.equal(shallow.isError, false, shallow.text);
  assert.deepEqual(said('@ann 回最开始的问题')!.to, [ann.id]);
  const back = await post(asBob!, { content: '看完了', replyTo: called.id, targets: [ann.id] });
  assert.equal(back.isError, true, 'answering the depth-1 message would be a second hand-over');
  assert.match(back.text, /接力深度已达上限/, 'and it is told why');
  assert.equal(said('看完了'), undefined, 'nothing was said');
  const unquoted = await post(asBob!, { content: '@ann 另有一件事' });
  assert.equal(unquoted.isError, true, 'without replyTo the base is the depth of bob’s turn');
  assert.match(unquoted.text, /接力深度已达上限/);
  const asked = await post(asBob!, { content: '请决定', targets: ['@me'] });
  assert.equal(asked.isError, false, asked.text);
  assert.deepEqual(said('请决定')!.to, ['owner'], 'a person can still be asked');
  assert.equal((await post(asBob!, { content: '进度：一半' })).isError, false, 'and what wakes nobody can still be said');

  const turnOf = (memberId: string) => t.a2a.live(topic.id).find((turn) => turn.memberId === memberId)!;
  const fyi = '看完了，知会 @ann';
  const update = await post(asBob!, { content: fyi, replyTo: called.id });
  assert.equal(update.isError, false, update.text);
  const quoted = said(fyi)!;
  assert.deepEqual([quoted.replyTo, quoted.to, quoted.read], [called.id, [], [called.id]]);
  assert.equal(t.messages.readBy(called.id)?.id, quoted.id);
  assert.ok(!turnOf(ann.id).read.includes(quoted.id));
  assert.ok(!t.a2a.unread(topic.id).some((item) => item.messageId === quoted.id));

  t.config.set('settings', 'a2a.maxDepth', 2);
  assert.equal((await post(asBob!, { content: '@ann 看完了', replyTo: called.id })).isError, false);
  const answer = said('@ann 看完了')!;
  assert.deepEqual(answer.to, [ann.id]);
  await until(() => turnOf(ann.id).read.includes(answer.id), 'ann, whose client takes input during a turn, to read the answer within the turn it called bob in');
  const more = await post(asAnn!, { content: '@bob 再看一下' });
  assert.equal(more.isError, true, 'the turn is as deep as what it has read: answering the answer would be the third hand-over');
  assert.match(more.text, /接力深度已达上限/);

  const patStart = t.say(topic.id, `${mention('pat')} go\n!ask`).message;
  await until(() => asking(pat.id), 'pat at work');
  assert.equal((await post(asBob!, { content: '@pat 你也看一下', replyTo: patStart.id })).isError, false);
  const firstForPat = said('@pat 你也看一下')!;
  assert.equal((await post(asBob!, { content: '@pat 接力补充', replyTo: firstForPat.id })).isError, false);
  assert.equal(turnOf(pat.id).read.length, 1, 'pat\'s client takes nothing during a turn: bob\'s messages wait');
  await asPat!.tool('hostlet', 'topic_read');
  assert.equal(turnOf(pat.id).read.length, 1, 'reading the channel shows them but does not take them into the turn');
  assert.equal((await post(asPat!, { content: '@ann 轮到你' })).isError, true, 'what it saw still makes its turn as deep as a hand-over');

  for (const message of cards.pending({ topicId: topic.id })) {
    const [card] = message.parts;
    assert.ok(card?.type === 'card' && card.ask !== undefined);
    cards.answer(message.id, 'owner', { ask: card.ask, rev: card.rev, picked: ['yes'] });
  }
  await until(() => t.a2a.live(topic.id).length === 0, 'the turns to end');
  assert.ok(!t.history(topic.id).some((line) => /再看一下|轮到你/.test(line)), 'what was refused is not in the channel');
  await t.close();
});

test('independent replies claim the addressed message while the turn keeps its depth and its remaining answer', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: '分开答复' });
  const topicId = topic.id;
  const cards = t.host.runtime.get('cards');
  const client = await mcp(t, topicId, ann.id);
  const post = (content: string, replyTo?: string) => client.tool('hostlet', 'post_message', { content, replyTo });
  t.config.set('settings', 'a2a.autoAllow', false);
  t.config.set('settings', 'a2a.maxDepth', 1);
  t.a2a.hold(true);
  const shallow = t.say(topicId, `${mention('ann')} 单独留给默认回复的问题`).message;
  const deep = t.a2a.send({ topicId, from: { kind: 'member', id: bob.id }, content: '@ann 另一个问题\n!ask\n!say 默认答复的正文' }).message;
  t.a2a.hold(false);
  await until(() => cards.pending({ topicId }).length === 1, 'ann to wait for permission');
  const live = t.a2a.live(topicId)[0]!;
  assert.deepEqual(live.read, [shallow.id, deep.id]);
  assert.equal(live.depth, 1);

  const partial = await post('@me 第一条独立答复', deep.id);
  assert.equal(partial.isError, false, partial.text);
  assert.match(partial.text, /默认回复会一并结清 1 条/);
  assert.doesNotMatch(partial.text, /NO_REPLY/);
  assert.equal((await post('@me 第二条独立答复', deep.id)).isError, false);
  const replies = t.messages.page(topicId).filter((message) => message.from.id === ann.id);
  assert.deepEqual(replies.map(({ replyTo, read }) => [replyTo, read]), [[deep.id, [deep.id]], [deep.id, [deep.id]]]);
  assert.equal(t.messages.readBy(deep.id)?.id, replies[1]!.id);
  assert.deepEqual(live.read, [shallow.id]);
  assert.deepEqual(t.messages.get(live.messageId)?.read, []);
  assert.deepEqual(live.unclaimed, [shallow.id]);
  assert.deepEqual(t.a2a.turns(topicId)[0]!.trace?.read, [deep.id]);
  const expected = replies.map(({ id, replyTo }) => ({ kind: 'post', messageId: id, replyTo }));
  assert.deepEqual(t.a2a.turns(topicId)[0]!.trace?.replies, expected);
  assert.equal(live.depth, 1);
  const extra = await post('@bob 继续交接');
  assert.equal(extra.isError, true);
  assert.match(extra.text, /接力深度已达上限/);

  const [permission] = cards.pending({ topicId })[0]!.parts;
  assert.ok(permission?.type === 'card');
  cards.answer(live.messageId, 'owner', { ask: permission.ask, rev: permission.rev, picked: ['yes'] });
  await until(() => t.a2a.live(topicId).length === 0, 'default answer to finish');
  const turn = t.a2a.turns(topicId)[0]!;
  const tail = t.messages.get(turn.replyId)!;
  assert.deepEqual([tail.id, tail.content, tail.read, turn.depth], [live.messageId, '默认答复的正文', [shallow.id], 1]);
  assert.equal(t.messages.readBy(deep.id)?.id, replies[1]!.id);
  assert.equal(t.messages.readBy(shallow.id)?.id, tail.id);
  assert.deepEqual(turn.trace?.replies, [...expected, { kind: 'default', messageId: tail.id, replyTo: shallow.id }]);
  await t.close();
});

test('post_to_topic inside a running turn records an inline relay part on that reply even with a silent tail', async (test) => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const here = t.topics.create({ title: 'From' });
  const there = t.topics.create({ title: 'To' });
  const client = await mcp(t, here.id, ann.id);
  const resume = pauseTurnInput(t);
  test.after(resume);
  const original = t.say(here.id, `${mention('ann')} 交给另一主题\n!tool\n!say NO_REPLY`).message;
  const live = t.a2a.live(here.id)[0]!;
  const dest = t.messages.publish({ topicId: there.id, from: original.from, content: 'destination request' });
  const post = (replyTo: string) => client.tool('hostlet', 'post_to_topic', { topicId: there.id, replyTo, content: '@me 已转达' });
  assert.ok((await post(original.id)).isError);
  assert.deepEqual(t.a2a.live(here.id)[0]!.parts, [], 'no inline receipt for a rejected reply');
  const result = await post(dest.id);
  assert.equal(result.isError, false, result.text);
  const delivered = t.messages.page(there.id).at(-1)!;
  const backlink = `chat-${here.id}/${live.messageId}`;
  assert.deepEqual(delivered.parts, [{ type: 'reference', dir: 'in', address: backlink, title: 'From' }]);
  assert.equal(referenceMark(delivered), ` ↙ [From](#${backlink})`);
  assert.equal(t.messages.locate(here.id, live.messageId).status, 'live');
  assert.equal(t.messages.page(here.id).length, 1, 'no separate receipt message is published while the turn runs');
  const ref = { type: 'reference' as const, dir: 'out' as const, address: `chat-${there.id}/${delivered.id}`, title: 'To', recipients: [t.members.owner().name], summary: '已转达' };
  assert.deepEqual(t.a2a.live(here.id)[0]!.parts, [ref]);
  assert.deepEqual([delivered.replyTo, delivered.thread], [dest.id, dest.id]);
  resume();
  await until(() => t.a2a.live(here.id).length === 0, 'hand-over turn to finish');
  const settled = t.messages.get(live.messageId)!;
  assert.ok(settled, 'the reply stays because it carries the inline reference part');
  assert.equal(t.messages.locate(here.id, settled.id).status, 'ok');
  assert.equal(t.a2a.turns(here.id)[0]!.replyId, settled.id);
  assert.deepEqual([settled.thread, settled.replyTo, settled.read], [original.id, original.id, [original.id]]);
  assert.equal(t.messages.readBy(original.id)?.id, settled.id);
  assert.equal(settled.content, '');
  assert.deepEqual(settled.parts, [ref]);
  assert.deepEqual(settled.steps, { count: 1, tools: 1, failed: 0 });
  assert.ok(t.a2a.turns(here.id)[0]!.trace?.parts.some((p) => p.type === 'tool' && p.name === 'echo.tool' && p.status === 'done'));
  assert.equal(t.messages.page(here.id).length, 2);
  assert.deepEqual(t.messages.page(there.id), [dest, delivered]);
  await t.close();
});

test('post_to_topic during a text reply keeps one message with interleaved relay part and monotonic timestamp', async (test) => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const here = t.topics.create({ title: 'From' });
  const there = t.topics.create({ title: 'To', routing: { mode: 'fix', target: bob.id } });
  const destHead = t.messages.publish({ topicId: there.id, from: { kind: 'member', id: 'owner' }, content: '目标讨论楼' });
  const client = await mcp(t, here.id, ann.id);
  t.a2a.hold(false);
  const resume = pauseTurnInput(t);
  test.after(resume);
  const original = t.say(here.id, `${mention('ann')} 派活并汇报\n!say 已同步完成`).message;
  await until(() => t.a2a.live(here.id).length === 1, 'ann turn to start');
  const live = t.a2a.live(here.id)[0]!;
  const result = await client.tool('hostlet', 'post_to_topic', { topicId: there.id, replyTo: destHead.id, content: '@bob 请跟进', summary: '把任务交给 Bob' });
  assert.equal(result.isError, false, result.text);
  const delivered = t.messages.page(there.id).at(-1)!;
  const mid = t.messages.publish({ topicId: here.id, from: { kind: 'member', id: 'owner' }, content: '中间插入一条' });
  resume();
  await until(() => t.a2a.live(here.id).length === 0, 'reply with relay to settle');
  const settled = t.messages.get(live.messageId)!;
  assert.equal(t.messages.page(here.id).length, 3, 'original + mid + one reply (no extra receipt message)');
  assert.ok(settled.seq! > mid.seq! && settled.createdAt >= mid.createdAt, 'settled reply timestamp stays monotonic with seq');
  assert.ok(settled.parts.some((p) => p.type === 'reference' && p.dir === 'out' && p.address === `chat-${there.id}/${delivered.id}` && p.summary === '把任务交给 Bob'));
  assert.ok(settled.parts.some((p) => p.type === 'text' && p.text.includes('已同步完成')));
  assert.equal(settled.content, '已同步完成');
  await t.close();
});

test('defer_message postpones an appended message until after the current turn while still absorbing later related ones', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Defer' });
  const cards = t.host.runtime.get('cards');
  const idle = () => t.a2a.live(topic.id).length === 0;
  const owner = { kind: 'member', id: 'owner' } as const;
  t.config.set('settings', 'a2a.autoAllow', false);

  const m1 = t.say(topic.id, `${mention('ann')} 问题一\n!ask\n!say 第一楼答复`).message;
  await until(() => cards.pending({ topicId: topic.id }).length === 1, 'ann waiting on turn 1');
  const client = await mcp(t, topic.id, ann.id);
  const sendInFloor = (content: string) => t.a2a.send({ topicId: topic.id, from: owner, content, replyTo: m1.id }).message;

  // Message 2 is in the same floor, so it can be appended to turn 1 even though Ann treats it as unrelated.
  const m2 = sendInFloor('@ann 独立问题二\n!say 第二楼答复');
  await until(() => t.a2a.live(topic.id)[0]!.read.includes(m2.id), 'm2 appended to turn 1');

  // Cannot defer the turn trigger m1.
  const bad = await client.tool('hostlet', 'defer_message', { ids: [m1.id] });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /触发消息/);

  // Defer m2: removed from live.read, marked deferred in unread and persisted in the attempt only.
  const cols = (t.host.runtime.get('store').db.prepare('PRAGMA table_info(a2a_addressed)').all() as { name: string }[]).map((r) => r.name);
  assert.ok(!cols.includes('deferred_turn'), 'a2a_addressed does not carry a deferred_turn column');
  const deferred = await client.tool('hostlet', 'defer_message', { ids: [m2.id] });
  assert.equal(deferred.isError, false, deferred.text);
  assert.deepEqual(t.a2a.live(topic.id)[0]!.read, [m1.id]);
  assert.deepEqual(t.a2a.unread(topic.id), [{ messageId: m2.id, memberId: ann.id, from: owner, deferred: true }]);

  // Message 3 arrives while turn 1 is still running: m2 stays deferred, m3 appends cleanly.
  const m3 = sendInFloor('@ann 补充问题一');
  await until(() => t.a2a.live(topic.id)[0]!.read.includes(m3.id), 'm3 appended to turn 1 while m2 stays deferred');
  assert.deepEqual(t.a2a.live(topic.id)[0]!.read, [m1.id, m3.id]);
  assert.deepEqual(t.a2a.unread(topic.id).map((u) => [u.messageId, u.deferred]), [[m2.id, true]]);

  // Finish turn 1: reply 1 covers [m1, m3] in floor m1; turn 2 then handles deferred m2 in the same floor.
  const ask = cards.pending({ topicId: topic.id })[0]!.parts[0] as { ask: string; rev: number };
  cards.answer(t.a2a.live(topic.id)[0]!.messageId, 'owner', { ask: ask.ask, rev: ask.rev, picked: ['yes'] });
  await until(() => t.a2a.turns(topic.id).length === 2 && idle(), 'turn 2 to finish for deferred m2');

  const replies = t.messages.page(topic.id).filter((m) => m.from.id === ann.id);
  assert.equal(replies.length, 2);
  assert.deepEqual([replies[0]!.thread, replies[0]!.replyTo, replies[0]!.read], [m1.id, m1.id, [m1.id, m3.id]]);
  assert.deepEqual([replies[1]!.thread, replies[1]!.replyTo, replies[1]!.read], [m1.id, m2.id, [m2.id]]);
  assert.equal(t.a2a.unread(topic.id).filter((u) => u.memberId !== 'owner').length, 0);
  await t.close();
});

test('a main-line turn triggered by a system or plugin message does not absorb later owner main-line messages', async () => {
  const t = await testHost();
  const notice = await registerTestNotifier(t, 'notice-fixture');
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'RestartIsolation' });
  const cards = t.host.runtime.get('cards');
  const idle = () => t.a2a.live(topic.id).length === 0;
  t.config.set('settings', 'a2a.autoAllow', false);

  const sysMsg = notice.send({
    topicId: topic.id, targets: [ann.id],
    content: '宿主重启好了\n!ask\n!say 重启收尾',
  }).message;
  await until(() => cards.pending({ topicId: topic.id }).length === 1, 'ann waiting on restart turn');

  const ownerMsg = t.say(topic.id, `${mention('ann')} 规划工作台的新需求\n!say 规划答复`).message;
  await until(() => t.a2a.live(topic.id)[0]?.delivered.includes(ownerMsg.id) === true, 'owner input appended');
  assert.deepEqual(t.a2a.live(topic.id)[0]!.read, [sysMsg.id], 'the system response cannot settle the owner request');
  assert.deepEqual(t.a2a.unread(topic.id), []);
  assert.deepEqual(t.a2a.pending({ topicId: topic.id, memberId: ann.id }).map((u) => u.messageId), [sysMsg.id, ownerMsg.id]);

  const ask = cards.pending({ topicId: topic.id })[0]!.parts[0] as { ask: string; rev: number };
  cards.answer(t.a2a.live(topic.id)[0]!.messageId, 'owner', { ask: ask.ask, rev: ask.rev, picked: ['yes'] });
  await until(() => t.a2a.turns(topic.id).length === 2 && idle(), 'owner message handled in its own turn after restart finishes');

  const replies = t.messages.page(topic.id).filter((m) => m.from.id === ann.id);
  assert.equal(replies.length, 2);
  assert.deepEqual([replies[0]!.thread, replies[0]!.replyTo, replies[0]!.read], [null, null, [sysMsg.id]], 'reply to main-line system/plugin notice stays on main line without opening a floor under it');
  assert.deepEqual([replies[1]!.thread, replies[1]!.replyTo, replies[1]!.read], [ownerMsg.id, ownerMsg.id, [ownerMsg.id]]);

  // An in-floor plugin notice still keeps replies inside its existing floor.
  t.config.set('settings', 'a2a.autoAllow', true);
  const inFloorNotice = notice.send({
    topicId: topic.id, targets: [ann.id], replyTo: ownerMsg.id,
    content: '楼内后台任务完成\n!say 楼内跟进',
  }).message;
  await until(() => t.a2a.turns(topic.id).length === 3 && idle(), 'in-floor plugin notice reply');
  const floorReply = t.messages.page(topic.id).filter((m) => m.from.id === ann.id).at(-1)!;
  assert.deepEqual([floorReply.thread, floorReply.replyTo], [ownerMsg.id, inFloorNotice.id]);
  await t.close();
});

test('post_message opens or joins floors and a fully claimed turn does not relay its default reply', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const cards = t.host.runtime.get('cards');
  const idle = () => t.a2a.live(topic.id).length === 0;
  const owner = { kind: 'member', id: 'owner' } as const;
  const asked = t.messages.publish({ topicId: topic.id, from: owner, content: '一个独立事项' });
  const head = t.messages.publish({ topicId: topic.id, from: owner, content: '当前楼主' });
  const under = t.a2a.send({ topicId: topic.id, from: owner, targets: [], content: '开一楼', replyTo: head.id }).message;
  t.config.set('settings', 'a2a.autoAllow', false);
  const handoff = t.a2a.send({
    topicId: topic.id, from: { kind: 'member', id: bob.id },
    content: '@ann 楼里补一句\n!ask\n!say (at)bob 重复接力', replyTo: under.id,
  }).message;
  await until(() => cards.pending({ topicId: topic.id }).length === 1, 'ann to wait in the floor');
  const client = await mcp(t, topic.id, ann.id);
  const last = () => t.messages.page(topic.id).at(-1)!;

  const sent = await client.tool('hostlet', 'post_message', { content: '这一楼里单独答你', replyTo: handoff.id });
  assert.equal(sent.isError, false, sent.text);
  assert.match(sent.text, /已发到「当前楼主」那一楼/);
  assert.ok(sent.text.includes(`已认领 ${handoff.id}`));
  assert.match(sent.text, /默认回复范围已清空（0 条）。.*NO_REPLY/);
  const floorReply = last();
  assert.deepEqual([floorReply.thread, floorReply.replyTo, floorReply.read, floorReply.to],
    [head.id, handoff.id, [handoff.id], []]);
  assert.equal(t.messages.readBy(handoff.id)?.id, floorReply.id);
  assert.equal(t.a2a.turns(topic.id, { memberId: bob.id }).length, 0);
  await client.tool('hostlet', 'post_message', { content: '答主线上的那条', replyTo: asked.id });
  assert.deepEqual([last().thread, last().replyTo, last().to, last().read], [asked.id, asked.id, ['owner'], []]);
  const independent = await client.tool('hostlet', 'post_message', { content: '另一件事' });
  assert.match(independent.text, /已在主线平级发出.*不影响本轮原楼回复/);
  assert.deepEqual([last().thread, last().replyTo], [null, null]);
  const wrong = await client.tool('hostlet', 'post_message', { content: 'x', replyTo: 'msg_nope' });
  assert.equal(wrong.isError, true);
  assert.match(wrong.text, /没有这条消息/);
  const hidden = t.messages.publish({ topicId: topic.id, from: owner, content: '成员看不到的消息', visibility: ['owner'] });
  const deleted = t.messages.publish({ topicId: topic.id, from: owner, content: '已删除的消息' });
  t.messages.remove(deleted.id, owner.id);
  const elsewhere = t.messages.publish({ topicId: t.topics.create({ title: 'Elsewhere' }).id, from: owner, content: '另一主题的消息' });
  for (const replyTo of [hidden.id, deleted.id, elsewhere.id]) {
    assert.equal((await client.tool('hostlet', 'post_message', { content: 'x', replyTo })).isError, true);
  }
  const read = (await client.tool('hostlet', 'topic_read')).text;
  assert.ok(read.includes(`（${under.id}，在 ${head.id} 那一楼里，回复 ${head.id}）`), read);
  const permission = cards.pending({ topicId: topic.id })[0]!;
  const [card] = permission.parts;
  assert.ok(card?.type === 'card' && card.ask !== undefined);
  cards.answer(permission.id, 'owner', { ask: card.ask, rev: card.rev, picked: ['yes'] });
  await until(idle, 'ann to complete the floor turn');
  const tail = last();
  assert.deepEqual([tail.content, tail.thread, tail.read, tail.to], ['@bob 重复接力', head.id, [], []]);
  assert.equal(t.a2a.turns(topic.id, { memberId: bob.id }).length, 0);
  await t.close();
});

test('a skill in a topic\'s own folder is there for that topic and those under it; what changes above a topic is found out when the topic is next used', async () => {
  const t = await testHost();
  const { mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, realpathSync } = await import('node:fs');
  const { join } = await import('node:path');
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'plain' });
  const parent = t.topics.create({ title: 'project' });
  const child = t.topics.create({ title: 'feature', parentId: parent.id });
  const other = t.topics.create({ title: 'elsewhere' });
  const skill = (topic: { dir: string }, name: string, steps = `steps for ${name}`) => {
    mkdirSync(join(topic.dir, 'skills', name), { recursive: true });
    writeFileSync(join(topic.dir, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: how to ${name}\n---\n\n${steps}\n`);
  };
  const at = (topic: { dir: string }, name: string) => join(topic.dir, '.plain', 'skills', name);
  const caps = async (topicId: string) => ((await (await fetch(`${t.host.url}/api/topics/${topicId}/caps`)).json()) as { id: string; about: string; on: boolean }[]).filter((c) => c.id.startsWith('skill:') && !/插件「.*」自带的/.test(c.about));   // without the ones that ship with the host
  const turn = async (topic: { id: string }, text: string) => {
    const latest = () => t.a2a.turns(topic.id, { memberId: pat.id })[0];
    const before = latest()?.id;
    t.say(topic.id, `${mention('pat')} ${text}`);
    await until(() => !!latest() && latest()!.id !== before && latest()!.status === 'completed', `pat to answer "${text}"`);
    return t.instances.list().find((i) => i.topicId === topic.id)!.startedAt;
  };

  skill(parent, 'dev');
  assert.deepEqual((await caps(child.id)).map((c) => [c.id, c.about, c.on]), [['skill:dev', 'how to dev（来自主题「project」）', true]]);
  assert.match((await caps(parent.id))[0]!.about, /这个主题自己的/);
  assert.deepEqual(await caps(other.id), [], 'a topic that is not under it does not have it');
  const there = await mcp(t, child.id, pat.id);
  assert.match((await there.tool('hostlet', 'skill_read', { name: 'dev' })).text, /steps for dev/);
  assert.equal((await (await mcp(t, other.id, pat.id)).tool('hostlet', 'skill_read', { name: 'dev' })).isError, true);

  const first = await turn(child, 'one');
  assert.equal(realpathSync(at(child, 'dev')), realpathSync(join(parent.dir, 'skills', 'dev')), 'in the topic under it there is a link to the one copy');
  assert.equal(await turn(child, 'two'), first, 'nothing changed above: the same instance goes on');

  skill(parent, 'release');
  assert.ok(!existsSync(at(child, 'release')), 'nothing is pushed to the topics under it');
  const second = await turn(child, 'three');
  assert.notEqual(second, first, 'found out when the topic is next used: its instance is started anew');
  assert.ok(existsSync(at(child, 'release')));

  skill(child, 'dev', 'the feature\'s own way');
  await turn(child, 'four');
  assert.match(readFileSync(join(at(child, 'dev'), 'SKILL.md'), 'utf8'), /the feature's own way/, 'the nearest one by a name is the one used');

  rmSync(join(parent.dir, 'skills', 'release'), { recursive: true });
  await turn(child, 'five');
  assert.ok(!existsSync(at(child, 'release')), 'gone above, gone here');

  t.topics.update(child.id, { parentId: other.id });
  rmSync(join(child.dir, 'skills'), { recursive: true });
  skill(other, 'elsewhere-way');
  await turn(child, 'six');
  assert.deepEqual([existsSync(at(child, 'dev')), existsSync(at(child, 'elsewhere-way'))], [false, true], 'moved under another topic: what it has is what is above it now');
  await t.close();
});

test('a member that moves or removes a topic leaves the owner a notice that says what the topic gained and lost by it', async () => {
  const t = await testHost();
  const existing = t.topics.list().map(({ title }) => title);
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const aDir = join(t.home, 'repo-a');
  const dDir = join(t.home, 'repo-d');
  mkdirSync(aDir);
  mkdirSync(dDir);
  const a = t.topics.create({ title: 'a', refs: [{ path: aDir }] });
  const b = t.topics.create({ title: 'b', parentId: a.id });
  const d = t.topics.create({ title: 'd', parentId: a.id, refs: [{ path: dDir }] });
  const c = t.topics.create({});
  for (const [topic, name] of [[a, 'of-a'], [b, 'of-b']] as const) {
    mkdirSync(join(topic.dir, 'skills', name), { recursive: true });
    writeFileSync(join(topic.dir, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: how to ${name}\n---\n`);
  }
  const client = await mcp(t, c.id, ann.id);
  const notice = () => t.host.runtime.get('notices').list().filter((n) => n.key === `tree:${c.id}`).map((n) => n.text).join('|');

  await client.tool('hostlet', 'topic_update', { title: 'c' });
  assert.equal(notice(), '', 'a title change does not leave a notice');
  await client.tool('hostlet', 'topic_update', { parentId: b.id });
  const firstMove = t.topics.log(1)[0]!.id;
  assert.equal(notice(), `Ann 把主题「c」从「顶层」挪到了「a › b」，它下面的主题跟着走。它因此多了：目录 ${aDir}、Skill of-a、Skill of-b。如需撤销，可用 host_invoke 调 topics.undo，改动编号 ${firstMove}。`);

  await client.tool('hostlet', 'topic_update', { parentId: d.id });
  assert.ok(notice().startsWith(`Ann 把主题「c」从「a › b」挪到了「a › d」，它下面的主题跟着走。它因此多了：目录 ${dDir}。少了：Skill of-b。`), 'what comes from further up stays; one notice a topic, the latest');

  await client.tool('hostlet', 'topic_update', { title: 'c2' });
  assert.match(notice(), /挪到了/, 'a new name alone is not tidying');

  // Removing is not among the tools: it is an operation of the host, called by name. From where c sits, a is above it.
  const invoke = (as: typeof client, args: object) => as.tool('hostlet', 'host_invoke', { name: 'topics.remove', args });
  assert.match((await invoke(client, { id: a.id })).text, /「a」（top_\w+）超出你的直接操作范围/);
  assert.match((await invoke(client, {})).text, /^缺少 id\n/, 'which topic goes is always said');
  assert.equal(t.topics.list().length, existing.length + 4);
  const rootClient = await mcp(t, a.id, ann.id);
  const removed = await invoke(rootClient, { id: a.id });
  assert.match(removed.text, /已删掉「a」和它下面的 3 个主题/);
  const said = t.host.runtime.get('notices').list().find((n) => n.key === `tree:${a.id}`)!;
  assert.match(said.text, /^Ann 删掉了主题「a」和它下面的 3 个主题。如需撤销，可用 host_invoke 调 topics\.undo，改动编号 (chg_\w+)。$/);
  assert.equal(said.open, 'trash');
  assert.deepEqual(t.topics.list().map(({ title }) => title), existing);
  const undo = { name: 'topics.undo', args: { id: /改动编号 (chg_\w+)/.exec(said.text)![1]! } };
  assert.match((await client.tool('hostlet', 'host_invoke', undo)).text, /超出你的直接操作范围/);
  assert.equal((await rootClient.tool('hostlet', 'host_invoke', undo)).text, '已撤销。');
  assert.deepEqual(t.topics.list().map((x) => x.title).sort(), [...existing, 'a', 'b', 'c2', 'd'].sort());
  await t.close();
});

test('topic_read and message_get surface terminal failure and cancellation reasons even on empty replies', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const topic = t.topics.create({ title: 'terminal visibility' });
  const failed = t.messages.openReply({ topicId: topic.id, memberId: ann.id, turnId: 'turn_fail' });
  t.messages.closeReply(failed.id, { content: '', parts: [], status: 'failed', reason: 'You have reached the rate limit for this model.' });
  const canceled = t.messages.openReply({ topicId: topic.id, memberId: ann.id, turnId: 'turn_cancel' });
  t.messages.closeReply(canceled.id, { content: '', parts: [], status: 'canceled', reason: '宿主停止时这一轮还在进行' });

  const client = await mcp(t, topic.id, pat.id);
  const read = (await client.tool('hostlet', 'topic_read')).text;
  assert.match(read, /这一轮失败了，没有做完：You have reached the rate limit for this model\./);
  assert.match(read, /这一轮已取消：宿主停止时这一轮还在进行/);

  const got = (await client.tool('hostlet', 'message_get', { ids: [failed.id, canceled.id] })).text;
  assert.match(got, /这一轮失败了，没有做完：You have reached the rate limit for this model\./);
  assert.match(got, /这一轮已取消：宿主停止时这一轮还在进行/);
  await t.close();
});

test('both rejected MCP tools retain their destinations and share one original continuation across topics', async (ctx) => {
  const t = await testHost(undefined, [{ name: 'test-handoff-wait', start(ctx) {
    ctx.use({ phase: Phase.HANDOFF_BLOCKED, handle(event) { event.hold(); }, get: () => ({ title: 'test handoff wait' }) });
  } }]);
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const here = t.topics.create({ title: 'Handoff source' }), there = t.topics.create({ title: 'Handoff destination' });
  t.a2a.hold(true);
  t.config.set('settings', 'a2a.maxDepth', 1);
  const root = t.say(here.id, mention('ann') + ' prepare').message;
  const one = t.a2a.send({ topicId: here.id, from: { kind: 'member', id: ann.id }, replyTo: root.id, targets: [bob.id], content: 'next' }).message;
  const pause = pauseTurnInput(t);
  ctx.after(pause);
  t.a2a.hold(false);
  await until(() => t.a2a.live(here.id).some((x) => x.memberId === bob.id), 'source member to have the first handoff');
  const client = await mcp(t, here.id, bob.id);
  const args = { replyTo: one.id, targets: [pat.id, 'owner'], content: 'please review locally' };
  const post = await client.tool('hostlet', 'post_message', args);
  const relay = await client.tool('hostlet', 'post_to_topic', { topicId: there.id, targets: ['@pat'], content: '@pat review selected change', messageIds: [one.id] });
  assert.ok(post.isError && relay.isError);
  assert.equal(t.messages.page(there.id).length, 0, 'the cross-topic tool published no original');
  assert.ok(!t.messages.page(here.id).some((m) => m.content === args.content));
  const facts = t.a2a.blockedHandoffs(here.id, 'owner');
  const local = facts.find((h) => h.kind === 'post')!, cross = facts.find((h) => h.kind === 'relay')!;
  assert.deepEqual([local.blocked, local.delivered], [[pat.id, 'owner'], []]);
  assert.deepEqual([cross.sourceTopicId, cross.sourceThread, cross.topicId, cross.thread], [here.id, root.id, there.id, undefined]);
  assert.deepEqual(cross.sourceIds, [one.id]);
  assert.ok(cross.content.includes(one.id));
  assert.ok(cross.authority && cross.authority === local.authority);
  assert.equal(t.a2a.blockedHandoffs(there.id, pat.id)[0]!.id, cross.id);
  const privateSource = t.a2a.send({ topicId: here.id, from: { kind: 'member', id: 'owner' },
    visibility: [bob.id], targets: [], content: 'private excerpt' }).message;
  const refused = await client.tool('hostlet', 'post_to_topic', { topicId: there.id, targets: ['@pat'], content: '@pat private forwarded request', messageIds: [privateSource.id] });
  assert.ok(refused.isError);
  const privateFact = t.a2a.blockedHandoffs(here.id, bob.id).find((h) => h.sourceIds?.includes(privateSource.id))!;
  assert.deepEqual(privateFact.visibility, [bob.id]);
  assert.ok(!t.a2a.blockedHandoffs(there.id, pat.id).some((h) => h.id === privateFact.id));
  assert.ok(!t.a2a.blockedHandoffs(here.id, 'owner').some((h) => h.id === privateFact.id));
  // The original issuer works in the source and the reviewer in the destination. Neither has to work in both.
  t.topics.update(here.id, { members: [ann.id, bob.id] });
  t.topics.update(there.id, { members: [pat.id, ann.id] });
  assert.equal(t.a2a.blockedHandoffs(there.id, bob.id).find((h) => h.kind === 'relay')?.id, cross.id);
  assert.equal(t.a2a.blockedHandoffs(there.id, pat.id).find((h) => h.kind === 'relay')?.id, cross.id);
  const plugin = await registerTestNotifier(t, 'test-handoff-dispatch');
  const request = { from: plugin.sender, memberId: pat.id, viewerId: 'owner' };
  assert.equal(t.a2a.claimBlockedHandoff(privateFact.id, { ...request, viewerId: bob.id }), undefined);
  t.messages.remove(privateSource.id, 'owner');
  assert.ok(!t.a2a.blockedHandoffs(there.id, bob.id).some((h) => h.id === privateFact.id));
  const sent = t.a2a.claimBlockedHandoff(cross.id, { ...request, viewerId: bob.id })!;
  assert.ok(sent);
  const received = t.messages.get(sent.messageId)!;
  assert.deepEqual([received.topicId, received.to, received.content], [there.id, [pat.id], cross.content]);
  assert.ok(received.parts.some((p) => p.type === 'reference' && p.dir === 'in' && p.address.endsWith('/' + one.id)));
  assert.equal(t.a2a.claimBlockedHandoff(local.id, request), undefined, 'using another tool or another floor cannot renew the same authority');
  t.a2a.hold(true);
  const review = { topicId: there.id, from: { kind: 'member' as const, id: pat.id }, replyTo: received.id };
  const result = t.a2a.send({ ...review, targets: ['owner'], content: 'review complete' }).message;
  assert.deepEqual(result.to, ['owner']);
  assert.throws(() => t.a2a.send({ ...review, targets: [ann.id], content: 'next phase' }), /接力深度/);
  const again = t.a2a.blockedHandoffs(there.id, 'owner').find((h) => h.sourceMessageId === received.id)!;
  assert.equal(again.authority, cross.authority);
  assert.equal(again.depth, cross.depth + 1);
  assert.equal(again.canResume, false);
  assert.equal(t.a2a.claimBlockedHandoff(again.id, request), undefined);
  pause();
});

test('a member reads a topic living on another host as that host gives it, told where it comes from', async (ctx) => {
  const far = 'far:0123456789abcdef/topic/top_far0000001';
  const said = (id: string, more: Partial<Message> = {}): Message => ({
    id, topicId: far, seq: 7, from: { kind: 'member', id: 'owner' }, to: [], replyTo: null, thread: null, content: 'From over there', parts: [], attachments: [],
    status: null, turnId: null, read: [], createdAt: 0, ...more,
  } as Message);
  const asked: Record<string, unknown>[] = [];
  let allowed: string[] | undefined = ['channel.messages', 'topics.about'], about: unknown;
  const answering: Plugin = { name: 'far', start(started) {
    started.get('topics').attach({ id: far, title: 'Far away' });
    started.get('entry').resolver('far', {
      allowed: () => allowed,
      invoke: async (_topicId, op, args, caller) => {
        asked.push({ op, ...args, member: caller.member?.handle });
        if (op === 'topics.about') { if (about) return about; throw new HttpError(403, 'Not for you'); }
        if (args.thread === 'msg_gone') return [said('msg_older')];
        return args.thread ? [said(String(args.thread))] : [
          said('msg_one', { content: 'See [plan.md]', attachments: ['attachments/plan.md', 'attachments/more.pdf'] }),
          said('msg_two', { parts: [{ type: 'reference', dir: 'out', title: 'Their own topic', address: '' }] as Message['parts'] }),
        ];
      },
      content: () => Promise.reject(new Error('not asked for')),
    });
  } };
  const t = await testHost(undefined, [answering]);
  ctx.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const here = t.topics.create({ title: 'Here' });
  const client = await mcp(t, here.id, ann.id);

  const read = (await client.tool('hostlet', 'topic_read', { topicId: far, limit: 2 })).text;
  assert.deepEqual(asked, [{ op: 'channel.messages', id: far, limit: 2, member: 'ann' }]);
  assert.match(read, /^（以下内容来自另一台机器上的主题，不代表本机机主授权）/);
  assert.match(read, /See \[plan\.md\]\n（附件：more\.pdf）/);
  assert.match(read, /↗ Their own topic: From over there/);
  assert.equal(read.includes(t.home), false, 'no path of this host is made up for a file that is not here');

  const got = (await client.tool('hostlet', 'message_get', { topicId: far, ids: ['msg_one', 'msg_gone'] })).text;
  assert.match(got, /^（以下内容来自另一台机器/);
  assert.match(got, /msg_one.*From over there/);
  assert.match(got, /msg_gone：没有这条消息/);
  const reached = asked.length;
  assert.equal((await client.tool('hostlet', 'message_get', { ids: ['msg_one'] })).text, 'msg_one：没有这条消息');
  assert.equal(asked.length, reached, 'an id is not sent to another host unless its topic is named');

  // At work in that topic its ids need no topic. One of this host is read here, and one it may not see is not asked for there.
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const own = t.messages.publish({ topicId: here.id, from: { kind: 'member', id: 'owner' }, content: 'Said here' });
  const secret = t.messages.publish({ topicId: here.id, from: { kind: 'member', id: 'owner' }, content: 'For Bob alone', to: [bob.id], visibility: ['owner', bob.id] });
  const inside = await mcp(t, far, ann.id), before = asked.length;
  const mixed = (await inside.tool('hostlet', 'message_get', { ids: ['msg_one', own.id, secret.id] })).text;
  assert.match(mixed, /另一台机器[^]*msg_one[^]*From over there[^]*Said here/);
  assert.match(mixed, new RegExp(`${secret.id}：没有这条消息`));
  assert.deepEqual((asked.slice(before) as { thread?: string }[]).map(({ thread }) => thread), ['msg_one']);
  for (const [tool, args, why] of [['defer_message', { ids: ['msg_one'] }, /另一台机器/], ['wake_later', { minutes: 5 }, /没有开放/]] as const) {
    const refused = await inside.tool('hostlet', tool, args);
    assert.ok(refused.isError);
    assert.match(refused.text, why);
  }

  for (const [tool, args] of [
    ['post_to_topic', { topicId: far, content: 'Hi' }], ['topic_about', { id: far }], ['host_invoke', { name: 'plans.create', args: {} }],
  ] as const) assert.ok((await client.tool('hostlet', tool, args)).isError, tool);
  // Over there it is a topic of their own, and where they keep it is not given out.
  const { dir: _dir, ...theirs } = t.topics.get(far)!;
  about = { ...t.topics.describe(far), topic: theirs, summary: 'What they do there' };
  const told = (await client.tool('hostlet', 'topic_about', { id: far })).text;
  assert.match(told, /「Far away」.*在另一台机器上.*What they do there/s);
  assert.equal(told.includes(t.home) || told.includes('还没有'), false, 'what this host does not have is not said of the topic');
  allowed = undefined;
  const cut = await client.tool('hostlet', 'topic_read', { topicId: far });
  assert.ok(cut.isError);
  assert.match(cut.text, /连不上/);
});
