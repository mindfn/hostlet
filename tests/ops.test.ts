import assert from 'node:assert/strict';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Events, Plugin } from '../src/runtime/runtime.ts';
import { HANDLED, HttpError, OperationReceiptError, operationErrorText } from '../src/core/entry.ts';
import { check, httpArgs, memberInput, object, type Schema } from '../src/core/ops.ts';
import type { Card } from '../src/sdk/contracts.ts';
import type { Message, Topic } from '../src/core/types.ts';
import type { Task } from '../src/plugins/schedule/index.ts';
import { Phase, type InstanceContext, type TurnInput, type Work, type WorkOp } from 'hostlet/sdk';
import { echoAdapter } from './fixtures/echo-adapter.ts';
import { recentEvents } from '../src/plugins/works/events.ts';
import { refResource, topicPathResource, topicResource } from '../src/core/resource.ts';
import { mention, plainFetch, readPluginSettings, runSessionMcp, runSessionPrepare, testDirectory, testHost, until, writePluginSettings } from './helpers.ts';

type T = Awaited<ReturnType<typeof testHost>>;

/** A member's tools, called as its client would: at the address and with the headers the host hands over. */
async function hostlet(t: T, topicId: string, memberId: string, server = 'hostlet') {
  const servers = await runSessionMcp(t.host.runtime, { topicId, member: t.members.get(memberId)! });
  const { url, headers } = servers.find((s) => s.name === server)!;
  return async (name: string, args: unknown = {}) => {
    const res = await fetch(url!, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const { result } = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
    return { text: result.content[0]!.text, isError: result.isError === true };
  };
}

async function memberOperations(t: T, topicId: string, memberId: string) {
  const tool = await hostlet(t, topicId, memberId);
  const invoke = (name: string, args: object = {}) => tool('host_invoke', { name, args });
  const say = async (name: string, args: object = {}) => {
    const result = await invoke(name, args);
    assert.equal(result.isError, false, result.text);
    return result.text;
  };
  return { invoke, say };
}

test('arguments are checked against the declaration: types, what is required, what is allowed, and nothing else', () => {
  const schema = object({ name: { type: 'string' }, n: { type: 'integer' }, on: { type: 'boolean' }, kind: { type: 'string', enum: ['a', 'b'] }, list: { type: 'array', items: object({ id: { type: 'string' } }, ['id']) }, any: {} }, ['name']);
  assert.equal(check(schema, { name: 'x', n: 3, on: false, kind: 'b', list: [{ id: '1' }], any: { whatever: 1 } }), undefined);
  assert.equal(check(schema, {}), '缺少 name');
  assert.equal(check(schema, { name: 1 }), 'name 要是一段文字');
  assert.equal(check(schema, { name: 'x', n: 1.5 }), 'n 要是整数');
  assert.equal(check(schema, { name: 'x', kind: 'c' }), 'kind 只能是 "a"、"b"');
  assert.equal(check(schema, { name: 'x', list: [{ id: '1' }, {}] }), '缺少 list[1].id');
  assert.match(check(schema, { name: 'x', extra: 1 })!, /^没有 extra 这个参数（有的是：name、n、/);
  assert.equal(check(schema, 'x'), '参数 要是对象');
  assert.equal(check(object(), { a: 1 }), '没有 a 这个参数（它不带参数）');
  const either = object({ on: { type: ['boolean', 'null'] } });
  assert.deepEqual([check(either, { on: null }), check(either, { on: true }), check(either, { on: 'yes' })], [undefined, undefined, 'on 要是true 或 false或 null']);

  // Over HTTP: what is in the address is text, and is made what the declaration asks for; the path wins.
  assert.deepEqual(httpArgs(schema, { name: 'from-path' }, new URLSearchParams('n=3&on=true&kind=a&name=q'), { any: 1 }), { n: 3, on: true, kind: 'a', any: 1, name: 'from-path' });
  assert.deepEqual(httpArgs(schema, {}, new URLSearchParams('n=abc&on=yes'), undefined), { n: 'abc', on: 'yes' }, 'what cannot be made one is left for the check to refuse');
  assert.throws(() => httpArgs(schema, {}, new URLSearchParams(), [1]), /JSON 对象/);
});

test('a request that changes the host is taken only from a page of the host\'s own, and every request has to be meant for the host', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 't' });
  const read = `${t.host.url}/api/topics/${topic.id}/read`;
  const post = (headers: Record<string, string>, body = '{}') => plainFetch(read, { method: 'POST', headers, body });
  // What any page on the web can make a browser send without asking first: a POST of plain text, from its own origin.
  assert.equal((await post({ origin: 'http://evil.example', 'content-type': 'text/plain' })).status, 403);
  assert.equal((await post({ 'content-type': 'application/json' })).status, 403, 'nothing said about where it comes from');
  assert.equal((await post({ origin: 'null', 'content-type': 'application/json' })).status, 403);
  assert.equal((await post({ origin: t.host.url, 'content-type': 'application/json' })).status, 200, 'the console\'s own page');
  assert.equal((await post({ origin: t.host.url.replace('127.0.0.1', 'localhost'), 'content-type': 'application/json' })).status, 200, 'the same host by its other name');
  assert.equal((await plainFetch(`${t.host.url}/api/topics`)).status, 200, 'reading is not asked where it comes from');
  assert.equal((await plainFetch(`${t.host.url}/api/notices`, { method: 'DELETE' })).status, 403);

  // A name that only resolves to this machine is not the host's name.
  const as = (host: string) => new Promise<number>((resolve, reject) => {
    const { hostname, port } = new URL(t.host.url);
    request({ hostname, port, path: '/api/topics', headers: { host } }, (res) => { res.resume(); resolve(res.statusCode!); }).on('error', reject).end();
  });
  assert.equal(await as(`evil.example:${new URL(t.host.url).port}`), 403);
  assert.equal(await as(`localhost:${new URL(t.host.url).port}`), 200);
  assert.equal(await as('127.0.0.1:1'), 403, 'another port is another place');
  await t.close();
});

test('the token that says which member is calling goes in a header, not in the address', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const servers = await runSessionMcp(t.host.runtime, { topicId: topic.id, member: ann });
  const { url, headers } = servers.find((s) => s.name === 'hostlet')!;
  assert.equal(url, `${t.host.url}/mcp/hostlet`);
  const token = /^Bearer (\S+)$/.exec(headers!.Authorization!)![1]!;
  const call = (to: string, more: Record<string, string> = {}) => plainFetch(to, { method: 'POST', headers: { 'content-type': 'application/json', ...more }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal((await call(url!, headers)).status, 200, 'a member\'s client says no Origin, and needs none');
  assert.equal((await call(url!)).status, 403, 'without the token nobody is calling');
  assert.equal((await call(url!, { authorization: 'Bearer nope' })).status, 403);
  assert.equal((await call(`${url}/${token}`)).status, 404, 'the address with the token in it is gone');
  await t.close();
});

/** A plugin with a group of its own: one operation for members, one for people only, one to be approved. */
const demo: Plugin = {
  name: 'demo',
  start(ctx) {
    const entry = ctx.get('entry');
    ctx.effect(entry.group('demo', '试验用的一组'));
    ctx.effect(entry.op({
      name: 'demo.echo', about: '把给的原样给回来，带上是谁调的。',
      input: object({ id: { type: 'string' }, n: { type: 'number' }, fail: { type: 'string', enum: ['said', 'bug'] } }, ['id']),
      http: ['GET', '/api/demo/:id'], agent: true,
      run(args: { id: string; n?: number; fail?: string }, caller) {
        if (args.fail === 'said') throw new Error('现在做不了');
        if (args.fail === 'bug') (undefined as unknown as { x: { y: number } }).x.y;
        return { ...args, by: caller.member?.handle ?? 'person', in: caller.topicId ?? null };
      },
    }));
    ctx.effect(entry.op({ name: 'demo.words', about: '给成员的是一句话。', http: ['POST', '/api/demo/words'], agent: true, run: () => ({ n: 2 }), text: (result: { n: number }, _args, caller) => `${caller.member!.name}：一共 ${result.n} 个` }));
    ctx.effect(entry.op({ name: 'demo.mine', about: '只有人能做的。', http: ['POST', '/api/demo/mine'], run: () => ({ done: true }) }));
    ctx.effect(entry.op({ name: 'demo.big', about: '要人批准的。', http: ['POST', '/api/demo/big'], agent: 'approve', run: () => ({ done: true }) }));
    // Done to a topic: the member's own; its own or one under it; any.
    const about = object({ id: { type: 'string', description: '主题编号' }, note: { type: 'string' } }, ['id']);
    const where = (args: { id: string; note?: string }, caller: { member?: { handle: string } }) => ({ ...args, by: caller.member?.handle ?? 'person' });
    ctx.effect(entry.op({ name: 'demo.here', about: '对一个主题做的。', input: about, http: ['POST', '/api/demo/topics/:id/here'], agent: true, topic: 'id', tool: { server: 'demo', name: 'demo_here' }, run: where, text: (done: { id: string }) => `做在 ${done.id}` }));
    ctx.effect(entry.op({ name: 'demo.below', about: '对一个主题或它下面的做的。', input: about, http: ['POST', '/api/demo/topics/:id/below'], agent: true, topic: 'id', reach: 'below', run: where }));
    ctx.effect(entry.op({ name: 'demo.gone', about: '要说是哪个的。', input: about, http: ['DELETE', '/api/demo/topics/:id'], agent: true, topic: 'id', reach: 'below', named: true, run: where }));
    ctx.effect(entry.op({ name: 'demo.any', about: '读哪个主题都行的。', input: about, http: ['GET', '/api/demo/topics/:id'], agent: true, topic: 'id', reach: 'any', run: where }));
  },
};

test('an operation is declared once: the console\'s route, what a member is shown and calls, and the document are that one declaration', async () => {
  const t = await testHost(undefined, [demo]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const get = async (path: string) => { const res = await fetch(`${t.host.url}${path}`); return { status: res.status, body: (await res.json()) as any }; };

  // Over HTTP it is a person asking; the arguments come from the path and the address.
  assert.deepEqual(await get('/api/demo/7?n=3'), { status: 200, body: { id: '7', n: 3, by: 'person', in: null } });
  assert.deepEqual(await get('/api/demo/7?n=many'), { status: 400, body: { error: 'n 要是数字' } });
  assert.equal((await get('/api/demo/7?more=1')).status, 400, 'what the declaration does not name is refused');
  assert.deepEqual(await get('/api/demo/7?fail=said'), { status: 400, body: { error: '现在做不了' } });
  assert.equal((await get('/api/demo/7?fail=bug')).status, 500, 'a bug is not the caller\'s mistake');
  assert.deepEqual((await (await fetch(`${t.host.url}/api/demo/mine`, { method: 'POST' })).json()), { done: true });

  // A member is shown the groups that have something for it, then one group, then one operation.
  const tool = await hostlet(t, topic.id, ann.id);
  const groups = (await tool('host_apis')).text;
  assert.match(groups, /^annotations — .*\n {2}list · read · create · append · ask · edit_entry · remove_entry · decide · remove$/m);
  const hostOps = groups.match(/^host — .*\n {2}(.+)$/m)?.[1]?.split(' · ');
  assert.deepEqual(hostOps?.sort(), [
    'approval_ops', 'hooks', 'status', 'storage', 'config', 'config_set（要批准）', 'plugins', 'plugin_catalog', 'plugin_detail', 'plugin_reload',
    'plugin_switch（要批准）', 'plugin_install（要批准）', 'plugin_check_update', 'plugin_data', 'plugin_update（要批准）', 'plugin_uninstall（要批准）',
    'events', 'tools', 'restart_status', 'restart',
  ].sort());
  assert.match(groups, /^demo — 试验用的一组\n {2}echo · words · big（要批准） · here · below · gone · any$/m);
  assert.match(groups, /^ops — .*\n {2}usage · metrics · traces · trace$/m);
  assert.doesNotMatch(groups, /restart_cancel|console_report|plugins_scan|plugin_config_set/);
  assert.match((await tool('host_apis', { group: 'demo' })).text, /^demo — 试验用的一组\n- demo\.echo：把给的原样给回来，带上是谁调的。（必填：id）\n- demo\.words：给成员的是一句话。\n- demo\.big（要批准）：要人批准的。\n- demo\.here：对一个主题做的。（也是工具 demo_here）（必填：id）\n/);
  const missing = (await tool('host_apis', { group: 'nope' })).text;
  assert.match(missing, /^没有 nope 这一组，有：/);
  const listed = missing.split('有：')[1]!.split('、').filter((name) => name !== 'memory_fts_tree').sort();
  assert.deepEqual(listed,
    ['annotations', 'cards', 'channel', 'console', 'demo', 'files', 'host', 'instances', 'keys', 'members', 'memory', 'mcp', 'notes', 'ops', 'plans', 'profiles', 'prompt', 'recovery', 'schedule', 'signals', 'skills', 'terminal', 'topics', 'works'].sort());
  const info = (await tool('host_api_info', { name: 'demo.echo' })).text;
  assert.match(info, /^demo\.echo — 把给的原样给回来/);
  assert.match(info, /"required":\["id"\]/);
  assert.match(info, /GET \/api\/demo\/:id/);
  assert.match((await tool('host_api_info', { name: 'demo.nope' })).text, /没有 demo\.nope。demo 这一组有：demo\.echo、demo\.words、/);
  assert.match((await tool('host_api_info', { name: 'restart' })).text, /名字是 组\.接口/);

  // It calls as itself, in its topic; the same implementation runs.
  assert.deepEqual(JSON.parse((await tool('host_invoke', { name: 'demo.echo', args: { id: '7', n: 3 } })).text), { id: '7', n: 3, by: 'ann', in: topic.id });
  assert.equal((await tool('host_invoke', { name: 'demo.words' })).text, 'Ann：一共 2 个');
  const wrong = await tool('host_invoke', { name: 'demo.echo', args: { id: '7', n: '3' } });
  assert.equal(wrong.isError, true);
  assert.match(wrong.text, /^n 要是数字\ndemo\.echo — [\s\S]*"n":\{"type":"number"\}/, 'what was wrong, with what it takes, so it need not ask again');
  assert.deepEqual([(await tool('host_invoke', { name: 'demo.echo', args: { id: '7', fail: 'said' } })).text, (await tool('host_invoke', { name: 'demo.mine' })).isError], ['现在做不了', true]);
  // One that is there and not for members is said to be so, by the one way in; one that is not there, with what is.
  assert.equal((await tool('host_invoke', { name: 'demo.mine' })).text, 'demo.mine 不给成员：请人在控制台里做');
  assert.match((await tool('host_invoke', { name: 'demo.big' })).text, /要人批准/);
  assert.match((await tool('host_invoke', { name: 'demo.nope' })).text, /^没有 demo\.nope。demo 这一组有：demo\.echo、demo\.words、/);
  assert.match((await tool('host_api_info', { name: 'demo.mine' })).text, /^demo\.mine 不给成员直接调：请人在控制台里做。demo 这一组有/);
  const entry = t.host.runtime.get('entry');
  await assert.rejects(entry.invoke('demo.mine', {}, { member: ann, topicId: topic.id }), /控制台/);
  await assert.rejects(entry.invoke('demo.big', {}, { member: ann, topicId: topic.id }), /why/);
  assert.match((await tool('host_invoke', { name: 'host.plugins' })).text, /"name": "demo"/);
  const log = readFileSync(join(t.home, 'logs', 'host.log'), 'utf8');
  assert.match(log, new RegExp(`\\[op\\] demo\\.echo by @ann in ${topic.id}: ok`), 'each call of a member is one line in the log');
  assert.match(log, new RegExp(`\\[op\\] demo\\.echo by @ann in ${topic.id}: wrong arguments n 要是数字`));
  for (const name of ['demo.mine', 'demo.nope']) assert.match(log, new RegExp(`\\[op\\] ${name.replace('.', '\\.')} by @ann in ${topic.id}: failed`), 'what did not go through is a line too');

  // The document.
  const doc = (await get('/api/openapi.json')).body;
  assert.equal(doc.openapi, '3.1.0');
  assert.deepEqual(doc.tags.find((tag: { name: string }) => tag.name === 'demo'), { name: 'demo', description: '试验用的一组' });
  const echo = doc.paths['/api/demo/{id}'].get;
  assert.deepEqual([echo.operationId, echo.tags, echo['x-agent']], ['demo.echo', ['demo'], true]);
  assert.deepEqual(echo.parameters.map((p: { name: string; in: string; required: boolean }) => [p.name, p.in, p.required]), [['id', 'path', true], ['n', 'query', false], ['fail', 'query', false]]);
  assert.equal(doc.paths['/api/demo/big'].post['x-agent'], 'approve');
  assert.equal(doc.paths['/api/host/restart'].post.operationId, 'host.restart');
  assert.deepEqual(Object.keys(doc.paths['/api/host/restart'].post.requestBody.content['application/json'].schema.properties), ['note', 'force', 'check']);
  assert.equal(doc.paths['/api/plugins/{name}/{action}'], undefined);
  assert.equal(doc.paths['/api/plugins/{name}/enable'], undefined);
  assert.equal(doc.paths['/api/plugins/{name}/disable'], undefined);
  const pluginSwitch = doc.paths['/api/plugins/{name}/switch'].post;
  assert.equal(pluginSwitch.operationId, 'host.plugin_switch');
  assert.deepEqual(pluginSwitch.requestBody.content['application/json'].schema.properties.action.enum, ['enable', 'disable']);
  assert.equal(pluginSwitch['x-agent'], 'approve');
  assert.equal(doc.paths['/api/plugins/scan'], undefined);
  assert.equal(doc.paths['/api/plugins/{name}'].get['x-agent'], true);
  assert.equal(doc.paths['/api/plugins/install'].post['x-agent'], 'approve');
  assert.equal(doc.paths['/api/plugins/{name}/update'].post['x-agent'], 'approve');
  assert.equal(doc.paths['/api/plugins/{name}'].delete['x-agent'], 'approve');
  assert.equal(doc.paths['/api/plugins/{name}/config'], undefined);
  assert.equal(doc.paths['/api/ops/settings'], undefined, 'the old ops settings routes are gone');
  assert.equal((await fetch(`${t.host.url}/api/ops/settings`)).status, 404);
  assert.equal((await fetch(`${t.host.url}/api/ops/settings`, { method: 'POST' })).status, 404);

  // What a plugin declared goes with it.
  await t.host.runtime.disable('demo');
  assert.equal((await get('/api/demo/7')).status, 404);
  assert.doesNotMatch((await tool('host_apis')).text, /demo/);
  assert.equal((await get('/api/openapi.json')).body.paths['/api/demo/{id}'], undefined);
  await t.close();
});


test('ops configuration uses the unified registry, validates OTLP endpoints, carries export risk, and exports traces live', async () => {
  const t = await testHost();
  const { url, runtime } = t.host;
  const entry = runtime.get('entry');
  const put = (updates: Record<string, unknown>) => fetch(`${url}/api/config`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'plugin:ops', updates }),
  });

  for (const endpoint of ['not a url', 'ftp://example.test/traces', 'mailto:ops@example.test']) {
    assert.equal((await put({ otlpEndpoint: endpoint })).status, 400, endpoint);
  }
  assert.equal((await put({ otlpEndpoint: '' })).status, 200);
  assert.equal(t.config.get('plugin:ops', 'otlpEndpoint'), undefined, 'an empty endpoint clears the value');
  assert.equal((await put({ otlpEndpoint: null })).status, 200);
  assert.equal(t.config.get('plugin:ops', 'otlpEndpoint'), undefined, 'null clears the value');

  const projected = await (await fetch(`${url}/api/config?scope=plugin:ops`)).json() as {
    groups: { approvalRisk?: string; fields: { key: string; kind: string; label: string; approvalRisk?: string }[] }[];
  };
  const group = projected.groups[0]!;
  assert.equal(group.fields.length, 6);
  assert.equal(group.fields.find((field) => field.key === 'metrics')?.kind, 'boolean');
  assert.equal(group.fields.find((field) => field.key === 'trace')?.kind, 'boolean');
  assert.equal(group.fields.find((field) => field.key === 'otlpEndpoint')?.kind, 'url');
  assert.match(group.approvalRisk ?? '', /性能诊断数据.*向外导出/);

  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'ops approval' });
  const caller = { member, topicId: topic.id };
  const args = { scope: 'plugin:ops', updates: { trace: true, otlpEndpoint: 'http://127.0.0.1:9/v1/traces' } };
  const prepared = entry.prepare('host.config_set', args, caller);
  const approval = prepared.op.approval!(prepared.args as typeof args, prepared.asked, caller);
  assert.match(approval.risk ?? '', /性能诊断数据/);
  assert.match(approval.risk ?? '', /向外导出|外部地址/);
  const asked = await entry.invoke('host.config_set', args, { ...caller, why: 'Need diagnostics' });
  assert.match(String(asked), /已提请审批/);
  const pending = runtime.get('cards').pending({ topicId: topic.id })[0]!;
  const sender = t.members.get(pending.from.id);
  assert.deepEqual([pending.from, sender?.name, sender?.handle, sender?.icon], [
    { kind: 'member', id: 'host-api' }, '审批', 'approval', 'shieldCheck',
  ]);
  const card = pending.parts[0] as Card;
  const item = card.items?.[0];
  assert.equal(card.title, '修改配置');
  assert.equal(item?.title, undefined);
  assert.equal(item?.fields?.find((field) => field.label === '影响')?.value, '新值保存后立即生效');
  assert.equal(item?.fields?.find((field) => field.label === '风险')?.value, approval.risk);
  assert.deepEqual(item?.code, { label: '操作参数（JSON）', text: JSON.stringify(args, null, 2) });
  assert.equal(t.config.get('plugin:ops', 'trace'), false, 'an unapproved member request does not apply');

  const exported: unknown[] = [];
  const receiver = createServer((req, res) => {
    assert.equal(req.url, '/v1/traces');
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => { exported.push(JSON.parse(Buffer.concat(chunks).toString())); res.writeHead(200).end('{}'); });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  try {
    const port = (receiver.address() as { port: number }).port;
    await entry.invoke('host.config_set', {
      scope: 'plugin:ops', updates: { trace: true, otlpEndpoint: `http://127.0.0.1:${port}/v1/traces` },
    });
    const traceId = '00000000000000000000000000000077';
    const traceparent = `00-${traceId}-0000000000000078-01`;
    assert.equal((await fetch(`${url}/api/members`, { headers: { traceparent } })).status, 200);
    assert.equal((await fetch(`${url}/api/ops/traces/${traceId}`)).status, 200, 'reading local history flushes pending spans');
    const hasTrace = () => exported.some((body) => (body as { resourceSpans: { scopeSpans: { spans: { traceId: string; name: string }[] }[] }[] }).resourceSpans
      .some((resource) => resource.scopeSpans.some((scope) => scope.spans.some((span) => span.traceId === traceId && span.name === 'http.server'))));
    await until(hasTrace, 'an OTLP export containing the request trace');
    assert.ok(hasTrace());

    await entry.invoke('host.config_set', { scope: 'plugin:ops', updates: { otlpEndpoint: '' } });
    assert.equal(t.config.get('plugin:ops', 'otlpEndpoint'), undefined, 'clearing the endpoint stops future exports without disabling tracing');
  } finally {
    receiver.close();
    await t.close();
  }
});

test('the public SDK operations describe their actual successful JSON responses', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo', color: '#336699' });
  const entry = t.host.runtime.get('entry');
  const declarations = new Map(entry.ops().ops.map((op) => [op.name, op]));
  const expected = [
    'topics.list', 'topics.create', 'topics.get', 'topics.update', 'topics.archive', 'topics.unarchive',
    'topics.remove', 'topics.about', 'topics.caps', 'topics.cap_set', 'topics.ref_add',
    'topics.ref_update', 'topics.ref_remove', 'topics.summary_set', 'topics.log', 'topics.undo',
    'channel.messages', 'channel.send', 'channel.state', 'members.list', 'members.get', 'members.owner', 'host.status',
    'plans.note', 'plans.list', 'plans.history', 'plans.get', 'plans.set', 'plans.start',
  ].sort();
  type Operation = {
    operationId: string;
    'x-sdk'?: true;
    responses: { 200: { description: string; content?: { 'application/json': { schema: Schema } } } };
  };
  const doc = await (await fetch(`${t.host.url}/api/openapi.json`)).json() as { paths: Record<string, Record<string, Operation>> };
  const documented = Object.values(doc.paths).flatMap((methods) => Object.values(methods));
  assert.deepEqual(documented.filter((op) => op['x-sdk']).map((op) => op.operationId).sort(), expected);
  for (const name of expected) {
    const declared = declarations.get(name)!;
    const published = documented.find((op) => op.operationId === name)!;
    assert.equal(declared.sdk, true, name);
    assert.ok(declared.output, name);
    assert.deepEqual(published.responses[200], {
      description: '结果，JSON', content: { 'application/json': { schema: declared.output } },
    }, name);
  }
  for (const name of ['keys.list', 'host.console_report', 'files.dirs', 'channel.drafts', 'terminal.open']) {
    const op = documented.find((op) => op.operationId === name)!;
    assert.equal(op['x-sdk'], undefined, name);
    assert.deepEqual(op.responses[200], { description: '结果，JSON' }, name);
  }

  const checked = new Set<string>();
  const call = async <R = unknown>(name: string, path?: string, body?: object): Promise<R> => {
    const op = declarations.get(name)!;
    const res = await fetch(`${t.host.url}${path ?? op.http[1]}`, {
      method: op.http[0],
      ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    const result = await res.json();
    assert.equal(res.status, 200, `${name}: ${JSON.stringify(result)}`);
    assert.equal(check(op.output!, result), undefined, name);
    checked.add(name);
    return result as R;
  };

  const here = await call<{ id: string; dir: string }>('topics.create', '/api/topics', { title: 'Contract example', summary: 'Original' });
  const child = t.topics.create({ title: 'Child', parentId: here.id });
  const topic = `/api/topics/${here.id}`;
  const childPath = `/api/topics/${child.id}`;
  writeFileSync(join(here.dir, 'artifacts', 'contract.txt'), 'SDK example');
  await call('topics.update', topic, {
    tags: ['sdk'], refs: [t.home], topicRefs: [child.id], members: [ann.id], routing: { mode: 'fix', target: ann.id },
    view: { main: 'files', panel: 'chat', tabs: ['run'], args: { hidden: false } },
  });
  const project = join(t.home, 'plugins');
  await call('topics.ref_add', topic + '/refs', { path: project, note: 'Plugins' });
  const { refId } = t.topics.refsOf(here.id).find((ref) => ref.path === project)!;
  await call('topics.ref_update', topic + '/refs/' + refId, { path: join(t.home, 'topics') });
  await call('topics.list');
  await call('topics.get', topic);
  await call('topics.about', childPath + '/about');
  await call('topics.cap_set', topic + '/caps', { id: 'tools:plans', on: true });
  await call('topics.caps', topic + '/caps');
  await call('topics.ref_remove', topic + '/refs/remove', { topicId: child.id });
  const summarySaved = await call<{ ok: true; summaryVersion: string }>('topics.summary_set', topic + '/summary', { text: 'Updated' });
  assert.equal(summarySaved.ok, true);
  assert.equal(summarySaved.summaryVersion, t.topics.summaryVersion(here.id));
  await call('topics.archive', childPath + '/archive');
  await call('topics.unarchive', childPath + '/unarchive');
  await call('topics.remove', childPath);
  const changes = await call<{ id: string; before: { members?: string[] | null; routing?: unknown } }[]>('topics.log');
  const [removed] = changes;
  assert.deepEqual(await call('topics.undo', '/api/tree/undo', { id: removed!.id }), { ok: true });
  const roster = changes.find((change) => change.before.members === null && change.before.routing === null);
  assert.ok(roster);
  await call('topics.undo', '/api/tree/undo', { id: roster.id });
  const restored = await call<{ members: string[] | null; routing: unknown }>('topics.get', topic);
  assert.deepEqual([restored.members, restored.routing], [null, null]);
  await call('members.list');
  await call('members.get', '/api/members/' + ann.id);
  await call('members.owner');
  await call('host.status');

  t.a2a.hold(true);
  const posted = await call<{ message: { id: string } }>('channel.send', topic + '/messages', { content: 'First message' });
  const followup = await call<{ message: { id: string } }>('channel.send', topic + '/messages', {
    content: `${mention(ann.handle)} Follow-up for the contract test\n!slow 450`, replyTo: posted.message.id,
  });
  t.messages.remove(posted.message.id, 'owner');
  const history = await call<{ id: string; replyToDeleted?: boolean }[]>('channel.messages', topic + '/messages');
  assert.equal(history.find((message) => message.id === followup.message.id)?.replyToDeleted, true);
  const waiting = await call<{ unread: { messageId: string; memberId: string; from: { kind: string; id: string } }[] }>('channel.state', topic + '/state');
  assert.deepEqual(waiting.unread, [{ messageId: followup.message.id, memberId: ann.id, from: { kind: 'member', id: 'owner' } }]);
  t.a2a.hold(false);
  await until(() => t.a2a.live(here.id)[0]?.dispatchedAt !== undefined, 'the contract test turn to reach its instance');
  const [turn] = t.a2a.live(here.id);
  t.host.runtime.emit('instance.event', { topicId: here.id, memberId: ann.id, event: { type: 'model', turn: turn!.turnId, model: 'sdk-example' } });
  const live = await call<{ live: { memberId: string; model?: string }[] }>('channel.state', topic + '/state');
  assert.deepEqual([live.live[0]?.memberId, live.live[0]?.model], [ann.id, 'sdk-example']);
  const status = await entry.invoke('host.status', {}, { member: ann, topicId: here.id }) as { you: { instance: { memberId: string } } };
  assert.equal(check(declarations.get('host.status')!.output!, status), undefined);
  assert.equal(status.you.instance.memberId, ann.id);

  const plan = await call<{ id: string }>('plans.note', topic + '/plans', { title: 'Try a client', message: followup.message.id });
  await call('plans.get', '/api/plans/' + plan.id);
  await call('plans.list');
  await call('plans.list', `/api/plans?topic=${here.id}&closed=true&summary=true`);
  await call('plans.start', `/api/plans/${plan.id}/start`, { topic: child.id, member: ann.id });
  await call('plans.set', `/api/plans/${plan.id}`, { state: 'done', pinned: true, why: 'Verified' });
  await call('plans.history', '/api/plans/history');
  assert.deepEqual([...checked].sort(), expected);
  await t.close();
});

test('members, keys, skills, MCP and memory share declared routes and member access', async () => {
  const t = await testHost();
  // Engine-specific routes appear after the initial index has reconciled.
  await t.host.runtime.implementations('memory')[0]!.value.search('');
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo', enabled: false });
  const topic = t.topics.create({ title: 't' });
  const want = {
    'GET /api/members': ['members.list', true],
    'GET /api/topics/{id}/recipients': ['members.participants', true],
    'POST /api/members/resolve': ['members.resolve_external', null],
    'GET /api/members/{id}': ['members.get', true],
    'POST /api/members': ['members.save', 'approve'],
    'DELETE /api/members/{id}': ['members.remove', 'approve'],
    'GET /api/owner': ['members.owner', true],
    'PUT /api/owner': ['members.owner_set', null],
    'GET /api/adapters': ['members.adapters', true],
    'GET /api/adapters/{name}/options': ['members.adapter_options', true],
    'POST /api/adapters/{name}/login/status': ['keys.local_login_status', null],
    'POST /api/adapters/{name}/login': ['keys.local_login', null],
    'GET /api/adapters/{name}/quota': ['keys.quota', true],
    'GET /api/adapters/{name}/quota/state': ['keys.quota_state', true],
    'GET /api/prompts/persona': ['members.persona', true],
    'PUT /api/prompts/file': ['members.prompt_set', 'approve'],
    'GET /api/keys': ['keys.list', true],
    'GET /api/keys/accounts/local': ['keys.local_accounts', null],
    'GET /api/keys/{id}/status': ['keys.credential_status', null],
    'GET /api/keys/tiers': ['keys.tiers', true],
    'POST /api/keys/tiers': ['keys.tier_set', null],
    'POST /api/keys/{id}/proxy': ['keys.proxy_set', null],
    'POST /api/keys': ['keys.save', 'approve'],
    'POST /api/keys/accounts': ['keys.account_add', null],
    'POST /api/keys/accounts/draft': ['keys.account_draft', null],
    'POST /api/keys/{id}/token': ['keys.account_token', null],
    'POST /api/keys/{id}/login': ['keys.account_login', null],
    'POST /api/keys/{id}/logout': ['keys.account_logout', null],
    'DELETE /api/keys/{id}': ['keys.remove', 'approve'],
    'GET /api/keys/{id}/models': ['keys.models', null],
    'GET /api/skills': ['skills.list', true],
    'GET /api/skills/{name}': ['skills.get', true],
    'POST /api/skills/install': ['skills.install', 'approve'],
    'PUT /api/skills/defaults': ['skills.defaults_set', null],
    'POST /api/skills/{name}/{action}': ['skills.switch', 'approve'],
    'GET /api/topics/{id}/skills/conflicts': ['skills.conflicts', true],
    'POST /api/topics/{id}/skills/conflict': ['skills.conflict', true],
    'GET /api/mcp': ['mcp.list', true],
    'POST /api/mcp/{name}/probe': ['mcp.probe', null],
    'POST /api/mcp/{name}/call': ['mcp.call', true],
    'POST /api/mcp': ['mcp.save', 'approve'],
    'DELETE /api/mcp/{name}': ['mcp.remove', 'approve'],
    'POST /api/topics/{id}/mcp': ['mcp.topic_save', 'approve'],
    'POST /api/topics/{id}/mcp/conflict': ['mcp.conflict', null],
    'GET /api/topics/{id}/mcp/sources': ['mcp.topic_sources', true],
    'GET /api/memory': ['memory.status', true],
    'POST /api/memory/rebuild': ['memory.rebuild', null],
    'GET /api/memory/engines/fts-tree/inspect': ['memory_fts_tree.inspect', true],
    'GET /api/memory/search': ['memory.search', null],
    'GET /api/notes': ['notes.list', true],
    'GET /api/notes/{id}': ['notes.get', true],
    'POST /api/notes': ['notes.add', null],
    'PATCH /api/notes/{id}': ['notes.update', null],
    'DELETE /api/notes/{id}': ['notes.remove', null],
  } as const;
  type Operation = { operationId: string; 'x-agent'?: true | 'approve' };
  const doc = await (await fetch(`${t.host.url}/api/openapi.json`)).json() as { paths: Record<string, Record<string, Operation>> };
  const groups = new Set(Object.values(want).map(([name]) => name.split('.')[0]));
  const routes = Object.entries(doc.paths).flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, op]) => [`${method.toUpperCase()} ${path}`, op] as const));
  const actual = Object.fromEntries(routes
    .filter(([, op]) => groups.has(op.operationId.split('.')[0]))
    .map(([route, op]) => [route, [op.operationId, op['x-agent'] ?? null]]));
  assert.deepEqual(actual, want);

  const tool = await hostlet(t, topic.id, ann.id);
  const invoke = (name: string) => tool('host_invoke', { name });
  const list = await invoke('members.list');
  assert.equal(list.isError, false);
  assert.deepEqual(list.text.split('\n').slice(0, 2), ['@ann（Ann）· echo', '@pat（Pat）· echo · 已停用']);
  assert.match(list.text, /^@schedule（日程）$/m);
  for (const [name, expected] of [
    ['skills.list', /"skills": \[/], ['mcp.list', /"external": \[\]/], ['memory.status', /"engineId": "fts-tree"/],
  ] as const) {
    const result = await invoke(name);
    assert.equal(result.isError, false, name);
    assert.match(result.text, expected);
  }
  const keys = await invoke('keys.list');
  assert.equal(keys.isError, false, keys.text);
  assert.equal(keys.text.trim(), '[]');
  const tierSet = await invoke('keys.tier_set');
  assert.equal(tierSet.isError, true);
  assert.match(tierSet.text, /不给成员/);
  const save = await invoke('members.save');
  assert.equal(save.isError, true);
  assert.match(save.text, /缺少 id，或同时提供 name、adapter[\s\S]*要批准/);

  const extra = await fetch(`${t.host.url}/api/members`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ann),
  });
  assert.equal(extra.status, 400);
  assert.match(await extra.text(), /没有 kind 这个参数/);
  await t.close();
});

test('channel, instances and files declare the console routes and member access', async () => {
  const t = await testHost();
  const by = { kind: 'system', id: 'tester' } as const;
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const here = t.topics.create({ title: 'here' });
  const other = t.topics.create({ title: 'other' });
  const local = t.messages.publish({ topicId: here.id, from: by, content: 'here', to: ['owner'] });
  const remote = t.messages.publish({ topicId: other.id, from: by, content: 'other' });
  const notice = t.host.runtime.get('notices').add({ from: by, text: 'notice' });
  const want = {
    'GET /api/topics/{id}/messages': ['channel.messages', true],
    'POST /api/topics/{id}/messages': ['channel.send', null],
    'POST /api/topics/{id}/messages/{messageId}/retry': ['channel.retry_delivery', null],
    'POST /api/topics/{topicId}/relay': ['channel.relay', true],
    'GET /api/topics/{id}/state': ['channel.state', true],
    'GET /api/topics/{id}/participants': ['channel.participants', true],
    'GET /api/topics/{id}/turns': ['channel.turns', true],
    'POST /api/topics/{id}/stop': ['channel.stop', 'approve'],
    'POST /api/topics/{id}/read-now': ['channel.read_now', null],
    'POST /api/topics/{id}/read': ['channel.read', null],
    'POST /api/topics/read': ['channel.clear_unread', null],
    'GET /api/drafts': ['channel.drafts', null],
    'GET /api/topics/{id}/drafts': ['channel.drafts_topic', null],
    'GET /api/topics/{id}/draft': ['channel.draft', null],
    'PUT /api/topics/{id}/draft': ['channel.draft_save', null],
    'DELETE /api/topics/{id}/draft': ['channel.draft_clear', null],
    'GET /api/inbox': ['channel.inbox', true],
    'POST /api/inbox/read': ['channel.inbox_read', null],
    'GET /api/notices': ['channel.notices', true],
    'GET /api/notices/muted': ['channel.notices_muted', true],
    'POST /api/notices/{id}/mute': ['channel.notice_mute', null],
    'DELETE /api/notices/muted/{id}': ['channel.notice_unmute', null],
    'DELETE /api/notices/{id}': ['channel.notice_remove', null],
    'DELETE /api/notices': ['channel.notices_clear', null],
    'GET /api/instances': ['instances.list', true],
    'GET /api/prompts/metrics': ['prompt.metrics', true],
    'POST /api/instances/stop': ['instances.stop', null],
    'GET /api/topics/{id}/sessions': ['instances.sessions_list', null],
    'POST /api/topics/{id}/sessions/find': ['instances.session_find', null],
    'POST /api/topics/{id}/sessions/adopt': ['instances.session_adopt', null],
    'DELETE /api/topics/{id}/sessions/found': ['instances.session_found_clear', null],
    'POST /api/topics/{id}/seal': ['instances.seal', 'approve'],
    'GET /api/jobs': ['instances.jobs', true],
    'GET /api/jobs/{id}': ['instances.job_get', true],
    'POST /api/jobs': ['instances.job_start', true],
    'POST /api/jobs/{id}/stop': ['instances.job_stop', true],
    'POST /api/jobs/{jobId}/check': ['instances.job_check', null],
    'GET /api/fs/dirs': ['files.dirs', null],
    'GET /api/topics/{id}/preview-source': ['files.preview_source', null],
    'GET /api/topics/{id}/roots': ['files.roots', true],
    'GET /api/topics/{id}/locate': ['files.locate', null],
    'GET /api/topics/{id}/files': ['files.list', true],
    'POST /api/topics/{id}/files/mkdir': ['files.mkdir', null],
    'POST /api/topics/{id}/files/rename': ['files.rename', null],
    'DELETE /api/topics/{id}/files': ['files.remove', null],
    'PUT /api/topics/{id}/files/retention': ['files.retain', true],
    'GET /api/topics/{id}/file': ['files.read', true],
    'GET /api/topics/{id}/files/edit': ['files.edit', true],
    'PUT /api/topics/{id}/files/edit': ['files.save', true],
    'POST /api/topics/{id}/reveal': ['files.reveal', null],
    'POST /api/topics/{id}/open': ['files.open', null],
    'POST /api/topics/{id}/files/local-preview': ['files.local_preview', null],
    'GET /api/topics/{id}/files/local-preview/{token}': ['files.local_preview_get', null],
  } as const;
  type Operation = {
    operationId: string;
    'x-agent'?: true | 'approve';
    parameters: { name: string; in: string; required: boolean; schema: { type: string } }[];
  };
  const doc = await (await fetch(`${t.host.url}/api/openapi.json`)).json() as { paths: Record<string, Record<string, Operation>> };
  const routes = Object.entries(doc.paths).flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, op]) => [`${method.toUpperCase()} ${path}`, op] as const));
  const actual = Object.fromEntries(routes
    .filter(([, op]) => /^(channel|instances|prompt|files)\./.test(op.operationId))
    .map(([route, op]) => [route, [op.operationId, op['x-agent'] ?? null]]));
  assert.deepEqual(actual, want);
  assert.equal(doc.paths['/api/topics/{id}/attachments'], undefined);
  assert.equal(doc.paths['/api/topics/{id}/attachments/{name}'], undefined);
  const turnParameters = doc.paths['/api/topics/{id}/turns']!.get!.parameters;
  assert.deepEqual(turnParameters.filter((p) => p.name === 'sessionId' || p.name === 'withoutSession')
    .map((p) => [p.name, p.in, p.required, p.schema.type]), [
    ['sessionId', 'query', false, 'string'], ['withoutSession', 'query', false, 'boolean'],
  ]);

  const tool = await hostlet(t, here.id, ann.id);
  const invoke = (name: string, args: object = {}) => tool('host_invoke', { name, args });
  const read = async (name: string, args: object = {}) => {
    const result = await invoke(name, args);
    assert.equal(result.isError, false, result.text);
    return JSON.parse(result.text);
  };
  assert.deepEqual((await read('channel.messages')).map((message: { id: string }) => message.id), [local.id]);
  assert.deepEqual((await read('channel.messages', { id: other.id })).map((message: { id: string }) => message.id), [remote.id]);
  assert.deepEqual(await read('channel.state', { id: other.id }), { live: [], unread: [], stalled: [], queuedRetries: [] });
  assert.deepEqual(await read('channel.participants'), []);
  assert.deepEqual(await read('channel.turns'), []);
  assert.deepEqual(await read('instances.list'), []);
  t.say(other.id, `${mention('ann')} hello\n!slow 0\n!say ok`);
  await until(() => t.a2a.turns(other.id)[0]?.status === 'completed', 'Ann to answer in the other topic');
  assert.deepEqual((await read('channel.participants', { id: other.id })).map((p: { memberId: string; state: string }) => [p.memberId, p.state]), [['@ann', 'idle']]);
  const turnQuery = { id: other.id, memberId: '@ann', limit: 1 };
  const [completed] = t.a2a.turns(other.id);
  const turns = await read('channel.turns', turnQuery);
  assert.deepEqual(turns.map((turn: { memberId: string }) => turn.memberId), ['@ann']);
  assert.deepEqual(await read('channel.turns', { ...turnQuery, sessionId: completed!.sessionId }), turns);
  assert.deepEqual(await read('channel.turns', { ...turnQuery, withoutSession: true }), []);
  const conflict = await invoke('channel.turns', { ...turnQuery, sessionId: completed!.sessionId, withoutSession: true });
  assert.equal(conflict.isError, true);
  assert.match(conflict.text, /sessionId.*withoutSession/);
  t.host.runtime.get('store').db.prepare('UPDATE a2a_turns SET session_id = NULL WHERE id = ?').run(completed!.id);
  assert.deepEqual(await read('channel.turns', { ...turnQuery, withoutSession: true }), [{ ...turns[0], sessionId: null }]);
  assert.deepEqual((await read('channel.inbox')).map((item: { messageId: string }) => item.messageId), [local.id, completed!.replyId]);
  assert.deepEqual((await read('channel.notices')).map((item: { id: string }) => item.id), [notice.id]);
  for (const name of ['files.dirs', 'files.locate', 'files.reveal', 'files.open', 'files.preview_source', 'channel.send', 'instances.stop']) {
    const refused = await invoke(name);
    assert.equal(refused.isError, true);
    assert.match(refused.text, /不给成员/);
  }
  await t.close();
});

test('works, signals and schedule declare the console routes and member access', async () => {
  const t = await testHost();
  const want = {
    'GET /api/topics/{id}/works': ['works.list', true],
    'POST /api/topics/{id}/works': ['works.add', true],
    'POST /api/topics/{id}/works/write': ['works.write', true],
    'DELETE /api/topics/{id}/works/{work}': ['works.remove', true],
    'POST /api/topics/{id}/works/pin': ['works.pin', true],
    'GET /api/topics/{id}/works/ops': ['works.log', true],
    'POST /api/topics/{id}/works/ops': ['works.act', true],
    'POST /api/topics/{id}/works/events': ['works.observe', true],
    'GET /api/topics/{id}/works/resource': ['works.resource', null],
    'GET /api/topics/{id}/signals': ['signals.book', true],
    'POST /api/topics/{id}/signals/sources': ['signals.source_add', true],
    'DELETE /api/topics/{id}/signals/sources/{source}': ['signals.source_remove', true],
    'POST /api/plugins/signals/refresh': ['signals.refresh', true],
    'POST /api/topics/{id}/signals/items': ['signals.add', true],
    'POST /api/plugins/signals/mark': ['signals.mark', true],
    'POST /api/plugins/signals/dismiss': ['signals.dismiss', true],
    'POST /api/plugins/signals/discuss': ['signals.discuss', true],
    'POST /api/plugins/signals/link': ['signals.link', null],
    'POST /api/plugins/signals/read': ['signals.read', true],
    'POST /api/plugins/signals/archive': ['signals.archive', true],
    'PATCH /api/plugins/signals/sources/{source}': ['signals.source_move', null],
    'POST /api/plugins/signals/direct-discuss': ['signals.direct_discuss', null],
    'POST /api/plugins/signals/summarize': ['signals.summarize', null],
    'POST /api/plugins/signals/set-summary': ['signals.set_summary', true],
    'POST /api/topics/{id}/signals/digest': ['signals.digest', null],
    'GET /api/plugins/signals/inbox': ['signals.inbox', null],
    'GET /api/schedule/tasks': ['schedule.tasks', true],
    'POST /api/schedule/tasks': ['schedule.create', 'approve'],
    'PATCH /api/schedule/tasks/{id}': ['schedule.update', 'approve'],
    'DELETE /api/schedule/tasks/{id}': ['schedule.remove', true],
    'DELETE /api/schedule/topics/{topicId}/pending': ['schedule.clear_pending', true],
    'POST /api/schedule/tasks/{id}/run': ['schedule.run', 'approve'],
    'POST /api/schedule/remind': ['schedule.remind', null],
    'POST /api/schedule/wake': ['schedule.wake_later', true],
    'GET /api/schedule/events': ['schedule.events', true],
    'POST /api/schedule/events': ['schedule.event_create', true],
    'PATCH /api/schedule/events/{id}': ['schedule.event_update', true],
    'DELETE /api/schedule/events/{id}': ['schedule.event_remove', true],
    'GET /api/schedule/day': ['schedule.day', true],
    'GET /api/schedule/days': ['schedule.days', true],
    'DELETE /api/schedule/runs/{id}': ['schedule.run_remove', 'approve'],
  } as const;
  type Operation = { operationId: string; 'x-agent'?: true | 'approve' };
  const doc = await (await fetch(`${t.host.url}/api/openapi.json`)).json() as { paths: Record<string, Record<string, Operation>> };
  const actual = Object.fromEntries(Object.entries(doc.paths).flatMap(([path, methods]) =>
    Object.entries(methods).filter(([, op]) => /^(works|signals|schedule)\./.test(op.operationId))
      .map(([method, op]) => [`${method.toUpperCase()} ${path}`, [op.operationId, op['x-agent'] ?? null]])));
  assert.deepEqual(actual, want);
  assert.equal(doc.paths['/api/topics/{id}/works/content'], undefined);

  const servers = t.host.runtime.get('tools').servers();
  assert.ok(servers.every((group) => group.server !== 'works' && group.server !== 'signals'));
  assert.ok(servers.find((group) => group.server === 'hostlet')?.tools.some((tool) => tool.name === 'wake_later'));
  await t.close();
});

test('direct route registrations serve streams, files, MCP and the OpenAPI document', () => {
  const src = new URL('../src/', import.meta.url);
  const routes = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts')).flatMap((file) =>
    [...readFileSync(new URL(file, src), 'utf8').matchAll(/\broute\(\s*['"]([A-Z]+)['"],\s*['"]([^'"]+)['"]/g)]
      .map(([, method, path]) => `${method} ${path}`));
  assert.deepEqual(routes.sort(), [
    'GET /',
    'GET /api/cards/:id/image/:option',
    'GET /api/console/pdl',
    'GET /api/console/pdl/:plugin',
    'GET /api/console/theme-packs/:id/asset/:path',
    'GET /api/console/theme-packs/:id/export',
    'GET /api/events',
    'GET /api/i18n',
    'GET /api/members/:id/avatar/:file',
    'GET /api/openapi.json',
    'GET /api/owner/avatar/:file',
    'GET /api/plugins/:name/icon',
    'GET /api/topics/:id/attachments/:name',
    'GET /api/topics/:id/files/local-preview/:token/content',
    'GET /api/topics/:id/view/files/:path',
    'GET /api/topics/:id/works/content',
    'GET /assets/:file',
    'GET /index.html',
    'GET /mcp/:server',
    'HEAD /',
    'HEAD /assets/:file',
    'HEAD /index.html',
    'POST /api/console/theme-packs/upload',
    'POST /api/host/stop',
    'POST /api/plugins/install/archive',
    'POST /api/topics/:id/attachments',
    'POST /mcp/:server',
  ]);
});

test('works operations share the viewer history and are bound to the member\'s topic', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const here = t.topics.create({ title: 'here' });
  const other = t.topics.create({ title: 'other' });
  const { invoke, say } = await memberOperations(t, here.id, ann.id);
  const url = `${t.host.url}/api/topics/${here.id}/works`;
  const post = (suffix: string, body: object) => fetch(url + suffix, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const list = async () => await (await fetch(url)).json() as Work[];
  const file = topicResource(here.id, 'report.txt');
  writeFileSync(join(here.dir, 'artifacts', 'report.txt'), '0123456789');
  writeFileSync(join(other.dir, 'artifacts', 'elsewhere.txt'), 'another topic');

  const added = await post('', { title: 'Link', kind: 'url', value: 'https://example.com/report' });
  assert.equal(added.status, 200);
  assert.equal((await added.json() as Work).by, 'owner');
  assert.equal(await say('works.add', { title: 'Conclusion', text: 'Ready to share' }), '已登记「Conclusion」。');
  const listing = await say('works.list');
  assert.match(listing, /report\.txt/);
  assert.match(listing, /Conclusion.*Ready to share.*Ann/);
  assert.doesNotMatch(listing, /elsewhere/);
  const wrongTopic = await invoke('works.list', { id: other.id });
  assert.equal(wrongTopic.isError, true);
  assert.match(wrongTopic.text, /不带 id/);

  await say('works.pin', { work: file, on: true });
  assert.equal((await list()).find((one) => one.id === file)?.pinned, true);
  assert.equal((await post('/pin', { work: file, on: false })).status, 200);
  assert.equal((await list()).find((one) => one.id === file)?.pinned, false);

  const content = await fetch(url + '/content?resource=' + encodeURIComponent(file));
  assert.equal(content.status, 200);
  assert.equal(content.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(await content.text(), '0123456789');
  const selected = await post('/events', { resource: file, event: 'select', locator: { text: 'a selection' } });
  assert.equal(selected.status, 200);
  assert.equal((await selected.json() as WorkOp).by, 'owner');
  assert.match(await say('works.log', { limit: 1 }), /select report\.txt 「a selection」/);
  assert.match(await say('works.act', { resource: file, event: 'goto', locator: { page: 2, time: 3.5 } }), /^好：.*Ann goto report\.txt 第 2 页/);
  const history = await (await fetch(url + '/ops?limit=1')).json() as WorkOp[];
  assert.deepEqual(history.map(({ by, event, locator }) => [by, event, locator]), [[ann.id, 'goto', { page: 2, time: 3.5 }]]);

  await say('works.remove', { work: file });
  assert.equal((await list()).some((one) => one.id === file), false);
  assert.equal(readFileSync(join(here.dir, 'artifacts', 'report.txt'), 'utf8'), '0123456789');
  await t.close();
});

test('resource and workbench observations share a filtered topic log', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const original = t.topics.create({ title: 'Original' });
  const here = t.topics.create({ title: 'Reader', parentId: original.id });
  const other = t.topics.create({ title: 'Another reader', parentId: original.id });
  const { invoke, say } = await memberOperations(t, here.id, ann.id);
  const url = (id = here.id) => `${t.host.url}/api/topics/${id}/works`;
  const post = (suffix: string, body: object) => fetch(url() + suffix, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const log = async (filter: Record<string, string>, id?: string) =>
    await (await fetch(url(id) + '/ops?' + new URLSearchParams(filter))).json() as WorkOp[];
  const target = topicResource(original.id, 'report.md');
  const old = { resource: target, event: 'goto', locator: { page: 2, time: 0, text: 'same words' }, by: ann.id, at: 1 };
  const events = join(here.dir, 'works.jsonl');
  writeFileSync(join(original.dir, 'artifacts', 'report.md'), '# same words');
  appendFileSync(events, JSON.stringify(old) + '\n');
  const commands: unknown[] = [];
  const stop = t.watchPush('works.op', (command) => commands.push(command));
  const open = t.watchPush('console.open', (command) => commands.push(command));
  await say('works.observe', { surface: 'message', target: 'msg_quote', event: 'select', locator: { text: 'a message' } });
  assert.equal((await post('/events', { resource: target, event: 'play', locator: { time: 0 } })).status, 200);
  assert.equal((await post('/events', { resource: target, event: 'open' })).status, 200);
  assert.equal((await post('/ops', { work: target, act: 'open' })).status, 400);
  const disk = readFileSync(events, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line) as WorkOp);
  const play = disk.find((row) => row.resource === target && row.event === 'play');
  assert.deepEqual(play, { resource: target, event: 'play', locator: { time: 0 }, by: 'owner', at: play?.at });
  assert.equal(Object.hasOwn(disk.find((row) => row.surface === 'message')!, 'act'), false);
  assert.equal((await post('/events', { resource: target, event: 'update', payload: { basis: 'write' } })).status, 400);
  assert.equal((await post('/events', { surface: 'message', target: 'msg_quote', event: 'select', by: ann.id })).status, 400);
  assert.equal((await invoke('works.observe', { id: other.id, surface: 'message', target: 'msg_quote', event: 'focus' })).isError, true);
  assert.deepEqual(commands, []);
  assert.deepEqual(await log({ resource: target, event: 'goto', limit: '1' }), [old]);
  assert.match(await say('works.log', { surface: 'message', target: 'msg_quote' }), /Ann select message msg_quote 「a message」/);
  assert.equal((await log({}, other.id)).length, 0);

  const locator = { page: 2, text: 'same words', range: { start: 16, end: 26 } };
  const stored = await post('/events', {
    resource: target, event: 'annotate', locator,
    payload: { body: 'Inspect the second occurrence', annotationId: 'ann_forged', detail: { revision: 1 } },
  });
  assert.equal(stored.status, 200);
  const annotation = await stored.json() as WorkOp;
  const id = annotation.payload?.annotationId as string;
  assert.match(id, /^ann_/);
  assert.notEqual(id, 'ann_forged');
  for (const target of ['first', 'last']) {
    await say('works.observe', { surface: 'plugin:board/tasks', target, event: 'cursor', locator: { jsonPath: '$.title' } });
  }
  assert.deepEqual(await log({ annotationId: id, limit: '1' }), [annotation]);
  assert.deepEqual(await log({ annotationId: 'ann_forged' }), []);
  assert.deepEqual(annotation.locator, locator);
  assert.equal(annotation.by, t.members.people()[0]?.id);
  const workJournal = readFileSync(events, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line) as WorkOp);
  assert.deepEqual(workJournal.find((op) => op.payload?.annotationId === id), annotation);
  const card = () => fetch(`${t.host.url}/api/topics/${here.id}/annotations/${id}`);
  assert.equal((await card()).status, 404);
  await t.host.runtime.disable('annotations');
  assert.deepEqual(await log({ annotationId: id }), [annotation]);
  await t.host.runtime.enable('annotations');
  assert.deepEqual(await log({ annotationId: id }), [annotation]);
  assert.equal((await card()).status, 404);
  assert.equal(existsSync(join(here.dir, 'annotations.json')), false);
  assert.match(await say('works.log', { annotationId: id }), new RegExp(id));
  assert.equal(await (await fetch(url(original.id) + '/content?resource=' + encodeURIComponent(target))).text(), '# same words');
  assert.equal(existsSync(join(original.dir, 'works.jsonl')), false);
  assert.equal(readFileSync(events, 'utf8').split('\n')[0], JSON.stringify(old));
  t.topics.archive(here.id);
  for (const source of [{ resource: target }, { surface: 'message', target: 'msg_quote' }, { surface: 'plugin:board/tasks', target: 'first' }]) {
    const rejected = await post('/events', { ...source, event: 'annotate', payload: { body: 'Should stay unwritten' } });
    assert.equal(rejected.status, 409);
  }
  assert.deepEqual(await log({ event: 'annotate' }), [annotation]);
  assert.equal(await fetch(url() + '/content?resource=' + encodeURIComponent(target)).then((res) => res.text()), '# same words');
  stop();
  open();
  await t.close(true);
  const reopened = await testHost(t.home);
  const reference = await fetch(`${reopened.host.url}/api/topics/${here.id}/works/ops?annotationId=${id}`);
  assert.deepEqual(await reference.json(), [annotation]);
  await reopened.close();
});

test('annotation cards keep one thread across files, the work viewer and member tools', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Review' });
  const member = t.members.save({ name: 'Reviewer', handle: 'reviewer', adapter: 'echo' });
  const tool = await memberOperations(t, topic.id, member.id);
  const path = '/api/topics/' + topic.id + '/annotations';
  const http = async (suffix = '', method = 'GET', body?: object) => {
    const response = await fetch(t.host.url + path + suffix, {
      method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  };
  const file = topicResource(topic.id, 'report.md');
  writeFileSync(join(topic.dir, 'artifacts', 'report.md'), 'Same words.\n\nSame words.');
  const locator = { text: 'Same words', range: { start: 13, end: 23, repeated: true } };
  const fileResponse = await fetch(t.host.url + '/api/topics/' + topic.id + '/file?path=artifacts/report.md').then((res) => res.json());
  assert.equal(fileResponse.resource, file);
  const card = await http('', 'POST', { resource: fileResponse.resource, locator, body: 'Review opinion', kind: 'review' });
  const list = async (filters: Record<string, string>) => {
    const response = await fetch(t.host.url + '/api/annotations?' + new URLSearchParams({ topicId: topic.id, ...filters }));
    assert.equal(response.status, 200);
    return response.json();
  };
  const fromViewer = await list({ resource: file });
  const fromTree = await list({ resource: fileResponse.resource });
  assert.deepEqual(fromViewer, { cards: [card], document: { id: file, label: 'report.md' } });
  assert.deepEqual(fromTree, fromViewer);
  writeFileSync(join(topic.dir, 'artifacts', 'empty.md'), 'No annotations here.');
  const empty = topicResource(topic.id, 'empty.md');
  assert.deepEqual(await list({ resource: empty }), {
    cards: [], document: { id: empty, label: 'empty.md' },
  });
  writeFileSync(join(topic.dir, 'artifacts', 'image.png'), Buffer.from([0]));
  const image = await fetch(t.host.url + path, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ resource: topicResource(topic.id, 'image.png'), locator: { text: 'Image selection' }, body: 'Image has no annotatable viewer' }),
  });
  assert.equal(image.status, 400);
  assert.match((await image.json() as { error: string }).error, /未声明批注能力/);
  for (const [name, renderer, time] of [['clip.webm', 'video', 4.25], ['voice.ogg', 'audio', 0]] as const) {
    writeFileSync(join(topic.dir, 'artifacts', name), Buffer.from([0]));
    const resource = topicResource(topic.id, name);
    const mediaCard = JSON.parse(await tool.say('annotations.create', { resource, locator: { time }, body: 'At this time' }));
    assert.deepEqual(mediaCard.locator, { time });
    const view = await fetch(t.host.url + '/api/topics/' + topic.id + '/works/resource?' + new URLSearchParams({
      resource, locator: JSON.stringify(mediaCard.locator),
    })).then((response) => response.json()) as { open: { renderer: string; initialUrl: string }; capabilities: { annotatable: boolean } };
    assert.equal(view.capabilities.annotatable, true);
    assert.equal(view.open.renderer, renderer);
    assert.equal(new URL(view.open.initialUrl, t.host.url).searchParams.get('locator'), JSON.stringify({ time }));
  }
  const suffix = '/' + card.id;
  const ref = { annotationId: card.id };
  /* An agent reads the same, with everybody by name. */
  const told = (one: any) => JSON.parse(JSON.stringify(one), (key, value) => key === 'by' ? t.members.toldName(value) : value);
  assert.deepEqual(JSON.parse(await tool.say('annotations.read', ref)), told(card));
  assert.equal((await tool.invoke('annotations.read', { ...ref, id: topic.id })).isError, true);
  const sameTime = await Promise.all([
    tool.say('annotations.append', { ...ref, body: 'Member follow-up' }),
    http(suffix + '/entries', 'POST', { body: 'Owner follow-up' }),
    tool.say('annotations.decide', { ...ref, outcome: 'accepted' }),
  ]);
  assert.equal(sameTime.length, 3);
  const updated = await http(suffix);
  assert.equal(updated.kind, 'review');
  assert.deepEqual(updated.decision, { outcome: 'accepted', by: member.id, at: updated.decision.at });
  assert.ok(updated.decision.at >= card.entries[0].at);
  assert.deepEqual(updated.locator, locator);
  assert.deepEqual(updated.entries.slice(1).map((one: { body: string }) => one.body).sort(), ['Member follow-up', 'Owner follow-up']);
  assert.deepEqual(updated.entries.map((one: { role: string }) => one.role).sort(), ['agent', 'person', 'person']);
  assert.deepEqual(JSON.parse(await tool.say('annotations.list', { resource: file })), [told(updated)]);
  assert.deepEqual(await http(suffix, 'PATCH', { outcome: 'accepted' }), updated);
  const patch = (id: string, outcome: string) => fetch(t.host.url + path + '/' + id, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ outcome }),
  });
  assert.equal((await patch(card.id, 'rejected')).status, 409);
  const comment = await http('', 'POST', { resource: file, locator, body: 'A comment' });
  assert.equal(comment.kind, 'comment');
  assert.equal((await patch(comment.id, 'accepted')).status, 400);
  const reply = await http('/' + comment.id + '/entries', 'POST', { body: 'A reply' });
  assert.equal(reply.entries.at(-1).body, 'A reply');
  assert.equal(reply.decision, undefined);
  const declined = await http('', 'POST', { resource: file, locator, body: 'Another opinion', kind: 'review' });
  const verdict = await http('/' + declined.id, 'PATCH', { outcome: 'rejected' });
  assert.equal(verdict.decision.outcome, 'rejected');
  assert.equal(readFileSync(join(topic.dir, 'artifacts', 'report.md'), 'utf8'), 'Same words.\n\nSame words.');
  const note = await http('', 'POST', { resource: file, body: 'Note on the whole document' });
  assert.equal(note.kind, 'comment');
  assert.equal(note.locator, undefined);
  assert.equal(note.excerpt, '');
  assert.equal((await list({ resource: file })).cards.find((one: { id: string }) => one.id === note.id).entries[0].body,
    'Note on the whole document');
  const noteFromMember = JSON.parse(await tool.say('annotations.create', { resource: file, locator: {}, body: 'Another document note' }));
  assert.equal(noteFromMember.locator, undefined);
  const previewLocator = { view: 'preview', text: 'Same words' };
  const previewCard = JSON.parse(await tool.say('annotations.create', { resource: file, locator: previewLocator, body: 'Preview anchor' }));
  assert.deepEqual(previewCard.locator, previewLocator);
  const sourceLocator = { view: 'source', text: 'Same words' };
  const sourceCard = JSON.parse(await tool.say('annotations.create', { resource: file, locator: sourceLocator, body: 'Source anchor' }));
  assert.deepEqual(sourceCard.locator, sourceLocator);
  const badView = await tool.invoke('annotations.create', { resource: file, locator: { view: 'aside', text: 'Same words' }, body: 'Bad anchor' });
  assert.equal(badView.isError, true);
  assert.match(badView.text, /locator\.view/);
  const badReview = await fetch(t.host.url + path, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ resource: file, kind: 'review', body: 'Opinion without a source anchor' }),
  });
  assert.equal(badReview.status, 400);
  const imageNote = await http('', 'POST', { resource: topicResource(topic.id, 'image.png'), body: 'Note on the whole image' });
  assert.equal(imageNote.locator, undefined);
  assert.equal(existsSync(join(topic.dir, 'works.jsonl')), false);
  assert.deepEqual(t.messages.page(topic.id), []);
  await t.close();
});

test('annotation lists use the shared topic scope and present each card in its own topic', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const parent = t.topics.create({ title: 'Parent' });
  const child = t.topics.create({ title: 'Child', parentId: parent.id });
  const other = t.topics.create({ title: 'Other' });
  const trashed = t.topics.create({ title: 'Trashed' });
  const entry = t.host.runtime.get('entry');
  const target = topicResource(parent.id, 'report.md');
  const add = async (topic: typeof child, work = topicResource(topic.id, 'report.md')) => {
    writeFileSync(join(topic.dir, 'artifacts', 'report.md'), 'Same words.');
    return await entry.invoke('annotations.create', {
      id: topic.id, resource: work, locator: { text: 'Same words' }, body: topic.title,
    }) as { id: string; topicId: string; resource: string; readOnly: boolean };
  };
  const parentCard = await add(parent);
  const childCard = await add(child, target);
  const otherCard = await add(other);
  await add(trashed);
  assert.equal(childCard.resource, parentCard.resource);
  assert.notEqual(otherCard.resource, childCard.resource);
  t.topics.archive(parent.id);
  t.topics.remove(trashed.id);

  const list = async (filters: Record<string, string> = {}) => {
    const response = await fetch(t.host.url + '/api/annotations?' + new URLSearchParams({ topicId: child.id, ...filters }));
    assert.equal(response.status, 200);
    return (await response.json() as { cards: typeof parentCard[] }).cards;
  };
  const owners = (cards: typeof parentCard[]) => new Set(cards.map((card) => card.topicId));
  assert.deepEqual(owners(await list()), new Set([child.id]));
  assert.deepEqual(owners(await list({ scope: 'topic' })), new Set([child.id]));
  const lineage = await list({ scope: 'lineage' });
  assert.deepEqual(owners(lineage), new Set([parent.id, child.id]));
  assert.equal(lineage.find((card) => card.id === parentCard.id)?.readOnly, true);
  assert.deepEqual(owners(await list({ scope: 'all' })), new Set([parent.id, child.id, other.id]));
  assert.deepEqual(owners(await list({ scope: 'all', resource: target })), new Set([parent.id, child.id]));
  assert.equal((await fetch(t.host.url + '/api/annotations?' + new URLSearchParams({ topicId: child.id, scope: 'invalid' }))).status, 400);
});

test('removing an annotation erases its stored card and survives plugin reload', async () => {
  const t = await testHost();
  const topic = t.topics.create({ title: 'Review' });
  const entry = t.host.runtime.get('entry');
  writeFileSync(join(topic.dir, 'artifacts', 'report.md'), 'Review this.');
  const locator = { text: 'Review this' };
  const card = await entry.invoke('annotations.create', {
    id: topic.id, resource: topicResource(topic.id, 'report.md'), locator, body: 'An active annotation',
  }) as { id: string };
  const list = () => entry.invoke('annotations.list', { topicId: topic.id });
  const url = t.host.url + '/api/topics/' + topic.id + '/annotations/';
  const remove = (id: string) => fetch(url + id, { method: 'DELETE' });
  t.topics.archive(topic.id);
  assert.equal((await remove(card.id)).status, 409);
  t.topics.unarchive(topic.id);

  assert.equal((await remove(card.id)).status, 200);
  assert.deepEqual(JSON.parse(readFileSync(join(topic.dir, 'annotations.json'), 'utf8')), []);
  assert.equal((await fetch(url + card.id)).status, 404);
  assert.equal((await remove(card.id)).status, 200);
  assert.deepEqual(await list(), { cards: [], document: undefined });
  await t.host.runtime.disable('annotations');
  await t.host.runtime.enable('annotations');
  assert.deepEqual(await list(), { cards: [], document: undefined });
  assert.equal((await fetch(url + card.id)).status, 404);
  assert.equal(readFileSync(join(topic.dir, 'artifacts', 'report.md'), 'utf8'), 'Review this.');
  await t.close();
});

test('people and members can revise any annotation entry and remove the last entry with its card', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const topic = t.topics.create({ title: 'Review' });
  const member = t.members.save({ name: 'Reviewer', handle: 'reviewer', adapter: 'echo' });
  const tool = await memberOperations(t, topic.id, member.id);
  const entry = t.host.runtime.get('entry');
  const run = (name: string, args: object) => entry.invoke('annotations.' + name, { id: topic.id, ...args });
  const resource = topicResource(topic.id, 'report.md');
  const locator = { text: 'term', prefix: 'Second ', suffix: '.' };
  writeFileSync(join(topic.dir, 'artifacts', 'report.md'), 'First term. Second term.');
  const original = await run('create', { resource, locator, body: 'Initial wording' }) as any;
  assert.deepEqual(original.locator, locator);
  const ref = { annotationId: original.id }, item = { ...ref, entryId: original.entries[0].id };
  const changed = JSON.parse(await tool.say('annotations.edit_entry', { ...item, body: 'Member correction' }));
  const owner = t.members.people()[0]!;
  assert.deepEqual(changed.entries[0].history, [{ body: 'Initial wording', by: t.members.toldName(owner.id), role: 'person', at: original.entries[0].at }]);
  assert.equal(changed.entries[0].editedBy, 'Reviewer');
  const same = await run('edit_entry', { ...item, body: 'Member correction' }) as any;
  assert.deepEqual([same.entries[0].history, same.entries[0].editedBy, same.entries[0].editedAt], [[{ body: 'Initial wording', by: owner.id, role: 'person', at: original.entries[0].at }], member.id, changed.entries[0].editedAt]);
  const edited = await run('edit_entry', { ...item, body: 'Owner correction' }) as any;
  assert.deepEqual(edited.entries[0].history.at(-1),
    { body: 'Member correction', by: member.id, role: 'agent', at: changed.entries[0].editedAt });
  const appended = JSON.parse(await tool.say('annotations.append', { ...ref, body: 'Keep this reply' }));
  const reply = { ...ref, entryId: appended.entries[1].id };

  const url = t.host.url + '/api/topics/' + topic.id + '/annotations/' + original.id;
  t.topics.archive(topic.id);
  assert.equal((await fetch(url + '/entries/' + item.entryId, { method: 'DELETE' })).status, 409);
  await assert.rejects(run('edit_entry', { ...item, body: 'Archived' }), /主题已归档/);
  assert.equal((await tool.invoke('annotations.remove_entry', reply)).isError, true);
  assert.equal((await fetch(url + '/ask', { method: 'POST', body: '{}' })).status, 409);
  t.topics.unarchive(topic.id);
  await tool.say('annotations.remove_entry', item);
  const remaining = await run('read', ref) as any;
  assert.deepEqual(remaining.entries, [{ ...appended.entries[1], by: member.id }]);
  await run('remove_entry', reply);
  assert.equal((await fetch(url)).status, 404);
  assert.deepEqual(JSON.parse(readFileSync(join(topic.dir, 'annotations.json'), 'utf8')), []);
  const second = await run('create', { resource, locator, body: 'Whole card' }) as { id: string };
  await tool.say('annotations.remove', { annotationId: second.id });
  assert.deepEqual(JSON.parse(readFileSync(join(topic.dir, 'annotations.json'), 'utf8')), []);
});

/** An agent whose turns stay open until the test ends them, so a writeback can be made from inside one. */
function heldAgents(calls: { input: TurnInput; emit: InstanceContext['emit'] }[]): Plugin {
  return { name: 'held-agents', start(ctx) {
    ctx.implement('adapter', { name: 'held', adapter: { ...echoAdapter, open(c) {
      return { ...echoAdapter.open(c), send(input: TurnInput) { calls.push({ input, emit: c.emit }); } };
    } } });
  } };
}

test('annotation follow-ups are ordinary requests that a writeback naming them settles, with status and retry on the card', async (test) => {
  const calls: { input: TurnInput; emit: InstanceContext['emit'] }[] = [];
  const t = await testHost(undefined, [heldAgents(calls)]);
  test.after(() => t.close());
  const end = (index: number, text = 'NO_REPLY', outcome: 'completed' | 'failed' = 'completed') => {
    const { input, emit } = calls[index]!;
    if (outcome === 'completed') emit({ type: 'text', turn: input.turnId, delta: text });
    emit({ type: 'turn_end', turn: input.turnId, outcome, ...(outcome === 'failed' ? { error: 'boom' } : {}) });
  };
  const author = t.members.save({ name: 'Reviewer', handle: 'reviewer', adapter: 'held' });
  const second = t.members.save({ name: 'Second', handle: 'second', adapter: 'held' });
  const outside = t.members.save({ name: 'Outside', handle: 'outside', adapter: 'held' });
  const topic = t.topics.create({ title: 'Article', routing: { mode: 'fix', target: second.id } });
  t.topics.update(topic.id, { members: [author.id, second.id] });
  const tool = await memberOperations(t, topic.id, author.id);
  const entry = t.host.runtime.get('entry');
  const run = async (name: string, args: object): Promise<any> => entry.invoke('annotations.' + name, { id: topic.id, ...args });
  const onDisk = (id: string) => (JSON.parse(readFileSync(join(topic.dir, 'annotations.json'), 'utf8')) as any[]).find((card) => card.id === id);
  writeFileSync(join(topic.dir, 'artifacts', 'article.md'), 'First term. Second term.');
  const anchor = { resource: topicResource(topic.id, 'article.md'), locator: { text: 'term', prefix: 'Second ' } };
  const card = JSON.parse(await tool.say('annotations.create', { ...anchor, body: 'Author explains the term' }));
  const ref = { annotationId: card.id };
  assert.equal(card.followup.defaultId, author.id);
  assert.deepEqual(card.followup.options, [author.id, second.id]);
  await assert.rejects(run('ask', { ...ref, to: [outside.id] }), /无法追问.*Outside/);
  const saved = await run('append', { ...ref, body: 'Save a reading note' });
  assert.equal(saved.delivery, undefined);
  assert.deepEqual(t.a2a.turns(topic.id), []);
  assert.deepEqual(t.a2a.unread(topic.id), []);

  // 1. The request is a public message that only links back to the card; the card keeps its id, never shows it.
  t.a2a.hold(true);
  const asked = await run('append', { ...ref, ask: true, body: 'Explain the second term' });
  assert.equal(asked.delivery.status, 'pending');
  assert.equal(asked.delivery.targets[0].memberId, author.id);
  assert.equal('asks' in asked, false);
  const [job] = t.a2a.unread(topic.id);
  const input = t.messages.stored(job!.messageId)!;
  assert.deepEqual([input.visibility, input.to], [undefined, [author.id]]);
  for (const word of [card.id, 'annotations.read', 'annotations.edit_entry', `request: ${input.id}`, `#chat-${topic.id}?source=`]) {
    assert(input.content.includes(word), word);
  }
  const link = JSON.parse(decodeURIComponent(/\?source=([^)\s]+)\)/.exec(input.content)![1]!));
  assert.deepEqual(link, { resource: anchor.resource, locator: { annotation: card.id } }, 'the link names the card, not its passage');
  for (const word of ['Explain the second term', 'Author explains the term', 'Second ', 'NO_REPLY']) assert(!decodeURIComponent(input.content).includes(word), word);
  assert.deepEqual(onDisk(card.id).asks, [input.id]);
  t.a2a.hold(false);
  await until(() => calls.length === 1, 'the question starts');
  const running = await run('read', ref);
  assert.equal(running.delivery.status, 'running');
  assert.equal(running.delivery.targets[0].turnId, calls[0]!.input.turnId);
  await run('append', { ...ref, body: 'Owner adds another thought' });
  assert.equal((await run('read', ref)).delivery.status, 'running', 'an ordinary edit settles no follow-up');
  assert.match((await tool.invoke('annotations.append', { ...ref, body: 'Wrong', request: 'msg_nope' })).text, /不属于这张批注/);
  const written = JSON.parse(await tool.say('annotations.append', { ...ref, body: 'Write the explanation here', request: input.id }));
  assert.deepEqual([written.entries.at(-1).request, written.entries.at(-1).turnId], [input.id, calls[0]!.input.turnId]);
  assert.equal(written.delivery, undefined);
  assert.deepEqual(t.a2a.pending({ topicId: topic.id, memberId: author.id }), [], 'exactly that request is settled');
  assert.equal(onDisk(card.id).asks, undefined);
  assert.match((await tool.invoke('annotations.append', { ...ref, body: 'Replay', request: input.id })).text, /不属于这张批注|已结清/);
  assert.equal((await run('read', ref)).entries.length, written.entries.length, 'a replay writes nothing');
  end(0);
  await until(() => !t.a2a.live(topic.id).length, 'the answered turn ends');
  assert.equal((await run('read', ref)).delivery, undefined);

  // 2. A turn that settles the request without a writeback leaves it unwritten; asking again while one waits is refused.
  const withoutAnswer = await run('create', { ...anchor, body: 'Ignored question' });
  const without = { annotationId: withoutAnswer.id };
  await run('ask', { ...without, to: [second.id] });
  await until(() => calls.length === 2, 'the ignored question starts');
  end(1, 'Answered in the channel instead');
  await until(() => t.a2a.turns(topic.id, { memberId: second.id }).some((turn) => turn.status === 'completed'), 'unwritten turn');
  const unwritten = (await run('read', without)).delivery;
  assert.deepEqual([unwritten.status, unwritten.targets[0].memberId, unwritten.targets[0].turnId], ['unwritten', second.id, calls[1]!.input.turnId]);
  t.a2a.hold(true);
  await run('ask', { ...without, to: [second.id] });
  await assert.rejects(run('ask', { ...without, to: [second.id] }), /已有发给该成员的追问/);

  // 3. Its open request survives a reload of the plugin: still pending, still answerable, asked once.
  await t.host.runtime.reload('annotations');
  assert.equal((await run('read', without)).delivery.status, 'pending');
  await assert.rejects(run('ask', { ...without, to: [second.id] }), /已有发给该成员的追问/);
  assert.equal(t.a2a.pending({ topicId: topic.id, memberId: second.id }).length, 1);
  const reopened = onDisk(withoutAnswer.id).asks[0];
  t.a2a.hold(false);
  await until(() => calls.length === 3, 'the second question starts');
  const secondTool = await memberOperations(t, topic.id, second.id);
  await secondTool.say('annotations.append', { ...without, body: 'Now written back', request: reopened });
  end(2);
  await until(() => !t.a2a.live(topic.id).length, 'the written turn ends');
  assert.equal((await run('read', without)).delivery, undefined);

  // 4. A failed attempt reports on the card and retries in place.
  const broken = await run('create', { ...anchor, body: 'Failed question' });
  const failureRef = { annotationId: broken.id };
  await run('ask', { ...failureRef, to: [second.id] });
  await until(() => calls.length === 4, 'the failing question starts');
  end(3, '', 'failed');
  await until(() => t.a2a.turns(topic.id, { memberId: second.id })[0]?.status === 'failed', 'failed turn');
  const failed = await run('read', failureRef);
  assert.equal(failed.delivery.status, 'failed');
  const originalAttempt = t.a2a.turns(topic.id, { memberId: second.id })[0]!;
  const outstanding = () => t.a2a.pending({ topicId: topic.id, memberId: second.id }).map(({ messageId }) => messageId);
  assert.deepEqual(outstanding(), originalAttempt.trace!.delivered);
  const retry = await run('ask', { ...failureRef, to: [second.id] });
  assert.deepEqual(retry.entries, failed.entries);
  await until(() => calls.length === 5, 'the retry starts');
  const replay = t.a2a.turns(topic.id, { memberId: second.id })[0]!;
  assert.equal(replay.replyId, originalAttempt.replyId);
  assert.equal((await run('read', failureRef)).delivery.status, 'running');
  await secondTool.say('annotations.append', { ...failureRef, body: 'Answered on retry', request: originalAttempt.trace!.delivered[0] });
  end(4);
  await until(() => !t.a2a.live(topic.id).length, 'the retry ends');
  assert.deepEqual(outstanding(), []);

  // 5. A request scoped away from a reader is not pointed at for them: not in read, list, nor what the console is pushed.
  const pushed: unknown[] = [];
  t.watchPush('annotations', (change) => pushed.push(change));
  const scoped = await run('create', { ...anchor, body: 'Scoped question' });
  const scopedRef = { annotationId: scoped.id };
  t.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [second.id], visibility: [second.id, author.id], content: 'look at the scoped card' });
  await until(() => calls.length === 6, 'second works in the scoped turn');
  await secondTool.say('annotations.ask', { ...scopedRef, to: [author.id] });
  const request = onDisk(scoped.id).asks[0] as string;
  assert.deepEqual(t.messages.stored(request)!.visibility, [second.id, author.id]);
  await until(() => calls.length === 7, 'author works on the scoped request');
  await tool.say('annotations.append', { ...scopedRef, body: 'Scoped answer', request });
  const forOwner = await run('read', scopedRef);
  assert.equal(forOwner.entries.at(-1).request, undefined);
  assert.equal(forOwner.entries.at(-1).turnId, undefined);
  const forAuthor = JSON.parse(await tool.say('annotations.read', scopedRef));
  assert.equal(forAuthor.entries.at(-1).request, request);
  const listed = await entry.invoke('annotations.list', { topicId: topic.id }) as { cards: unknown[] };
  for (const text of [JSON.stringify(forOwner), JSON.stringify(listed), JSON.stringify(pushed)]) {
    assert(!text.includes(request), 'the scoped request id does not reach the owner');
    assert(!text.includes('"asks"'), 'the saved request ids are never shown');
  }
  end(6);
  end(5);
});

test('annotation subscriptions follow source and topic lifecycle by their original ids', async () => {
  const originalProject = testDirectory('annotation-project-'), otherProject = testDirectory('annotation-other-');
  writeFileSync(join(originalProject, 'spec.txt'), 'review this');
  writeFileSync(join(otherProject, 'spec.txt'), 'another file with the same name');
  const t = await testHost();
  const parent = t.topics.create({ title: 'Source', refs: [{ path: originalProject }] });
  const destination = t.topics.create({ title: 'Destination', refs: [{ path: otherProject }, { path: originalProject }] });
  const topic = t.topics.create({ title: 'Review', parentId: parent.id });
  const oldFile = topicResource(parent.id, 'before.md'), newFile = topicResource(parent.id, 'after.md');
  const refKey = refResource(t.topics.refsOf(parent.id)[0]!.refId, 'spec.txt');
  writeFileSync(join(parent.dir, 'artifacts', 'before.md'), 'same words\n\nsame words');
  const entry = t.host.runtime.get('entry');
  const switchPlugin = (action: string) => entry.invoke('host.plugin_switch', { name: 'annotations', action });
  const run = (op: string, fields: object = {}, id = topic.id) => entry.invoke('annotations.' + op, { id, ...fields });
  const anchor = { resource: oldFile,
    locator: { text: 'same words', range: { start: 12, end: 22 }, page: 2, time: 0 } };
  const original = await run('create', { ...anchor, body: 'A shared artifact annotation' }) as { id: string };
  const ref = { annotationId: original.id };
  const read = async (ref: { annotationId: string }): Promise<any> => run('read', ref);
  const list = async () => (await entry.invoke('annotations.list', { topicId: topic.id }) as { cards: { id: string }[] }).cards;
  const relocated = await run('create', { resource: refKey, locator: { text: 'review this' }, body: 'A project file' }) as { id: string };

  const changes: Array<{ op: string; items?: unknown[]; ids?: string[] }> = [];
  let legacySignals = 0;
  const stop = t.watchPush('annotations', (change) => changes.push(change as { op: string; items?: unknown[]; ids?: string[] }));
  const stopLegacy = t.watchPush('annotations.changed', () => void legacySignals++);
  t.topics.update(topic.id, { parentId: destination.id });
  assert.equal((await read(ref)).available, false);
  assert.equal((await read({ annotationId: relocated.id })).available, false, 'an independent directory reference has a different identity');
  t.topics.update(topic.id, { parentId: parent.id });
  assert.equal((await read(ref)).available, true);
  assert.equal((await read({ annotationId: relocated.id })).resource, refKey);
  unlinkSync(join(originalProject, 'spec.txt'));
  assert.equal((await read({ annotationId: relocated.id })).available, false);
  writeFileSync(join(originalProject, 'spec.txt'), 'review this');
  assert.equal((await read({ annotationId: relocated.id })).available, true);

  const reviewer = t.members.save({ name: 'Reviewer', handle: 'reviewer', adapter: 'echo' });
  const late = await entry.invoke('works.observe', {
    ...anchor, id: topic.id, event: 'annotate', payload: { body: 'Observed before the rename' },
  }) as WorkOp;
  t.config.set('settings', 'a2a.autoAllow', false);
  t.say(parent.id, `${mention('reviewer')} rename while working\n!ask`);
  await until(() => t.a2a.live(parent.id)[0]?.dispatchedAt !== undefined, 'the first artifact snapshot');
  renameSync(join(parent.dir, 'artifacts', 'before.md'), join(parent.dir, 'artifacts', 'after.md'));
  await t.a2a.stop(parent.id, reviewer.id, { force: true });
  await entry.invoke('works.list', { id: parent.id, scope: 'own' });
  assert.equal((await read(ref)).resource, newFile);
  assert.equal((await read(ref)).id, ref.annotationId);
  assert.deepEqual((await read(ref)).locator, anchor.locator);
  assert.deepEqual((await list()).map((card) => card.id).sort(), [original.id, relocated.id].sort());
  const lateId = late.payload!.annotationId as string;
  await assert.rejects(read({ annotationId: lateId }), /这个批注不在了/);
  assert.deepEqual(await entry.invoke('works.log', { id: topic.id, annotationId: lateId, limit: 1 }), [late]);
  await entry.invoke('works.remove', { id: parent.id, work: newFile });
  assert.equal((await read(ref)).available, false);
  assert.equal(readFileSync(join(parent.dir, 'artifacts', 'after.md'), 'utf8'), 'same words\n\nsame words');

  t.topics.archive(topic.id);
  assert.equal((await read(ref)).readOnly, true);
  await assert.rejects(run('append', { ...ref, body: 'Archive guards writes' }), /主题已归档/);
  t.topics.unarchive(topic.id);
  t.topics.remove(topic.id);
  await assert.rejects(read(ref), /没有这个主题/);
  t.topics.restore(topic.id);
  assert.equal((await read(ref)).readOnly, false);
  await run('append', { ...ref, body: 'After restore' });

  await switchPlugin('disable');
  await assert.rejects(read(ref), /没有 annotations.read/);
  t.topics.remove(parent.id);
  t.topics.restore(parent.id);
  await switchPlugin('enable');
  assert.equal((await read(ref)).entries.at(-1).body, 'After restore');
  t.topics.update(topic.id, { parentId: null });
  t.topics.remove(parent.id);
  assert.deepEqual(t.topics.purge(parent.id), [parent.id]);
  assert.equal((await read(ref)).available, false);
  assert.equal((await read(ref)).entries.length, 2);
  t.topics.remove(topic.id);
  assert.deepEqual(t.topics.purge(topic.id), [topic.id]);
  await assert.rejects(read(ref), /没有这个主题/);
  assert.ok(changes.length >= 6);
  assert.equal(legacySignals, 0, 'legacy annotations.changed signal is no longer emitted');
  assert.ok(changes.some((c) => c.op === 'remove' && c.ids?.includes(original.id)), 'purging a topic removes its annotations via push');
  stop();
  stopLegacy();
  await t.close();
});

test('the work log stops at its newest matches and keeps earlier UTF-8 rows in write order', () => {
  const path = join(testDirectory('works-log-'), 'works.jsonl');
  const resource = topicResource('top_example', '报告.md');
  const first = JSON.stringify({ resource, event: 'select', locator: { text: '第一条 💬' }, by: 'owner', at: 1 });
  const last = JSON.stringify({ resource, event: 'select', locator: { text: '最后一条' }, by: 'owner', at: 3 });
  const noise = JSON.stringify({ surface: 'frame', target: 'board', event: 'cursor', locator: { text: '光标 💬'.repeat(21) }, by: 'owner', at: 2 });
  writeFileSync(path, first + '\n' + (noise + '\n').repeat(2000) + last + '\n');
  let checked = 0;
  const tail = recentEvents(path, 1, (op) => { checked++; return op.event === 'select'; });
  assert.equal(checked, 1);
  assert.equal(tail[0]?.locator?.text, '最后一条');
  const selections = recentEvents(path, 4, (op) => op.event === 'select');
  assert.deepEqual(selections.map((op) => [op.at, op.resource, op.locator?.text]), [
    [1, resource, '第一条 💬'], [3, resource, '最后一条'],
  ]);
});

test('workbench actions dispatch only to their exact registered receiver while its plugin is active', async () => {
  const delivered: { topicId: string; op: WorkOp }[] = [];
  const surface = 'plugin:board/tasks';
  const board: Plugin = {
    name: 'test-board',
    start(ctx) {
      ctx.when('works', (works) => works.register({
        surface, target: 'task-17', events: ['goto'],
        receive(topicId, op) { delivered.push({ topicId, op }); },
      }));
    },
  };
  const t = await testHost(undefined, [board]);
  const here = t.topics.create({ title: 'Board' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const { invoke, say } = await memberOperations(t, here.id, ann.id);
  const target = 'task-17', event = 'goto', locator = { jsonPath: '$.title' };
  await say('works.observe', { surface, target, event, locator });
  assert.equal(delivered.length, 0);
  assert.equal((await invoke('works.act', { surface, target: 'task-18', event, locator })).isError, true);
  assert.equal((await invoke('works.act', { surface, target, event: 'play' })).isError, true);
  assert.equal((await invoke('works.act', { surface: 'frame', target, event })).isError, true);
  await say('works.act', { surface, target, event, locator });
  assert.deepEqual(delivered.map(({ topicId, op }) => [topicId, op.by, op.locator]), [[here.id, ann.id, locator]]);
  await t.host.runtime.unload(board.name);
  assert.equal((await invoke('works.act', { surface, target, event, locator })).isError, true);
  const rows = await fetch(`${t.host.url}/api/topics/${here.id}/works/ops`).then((res) => res.json()) as WorkOp[];
  assert.deepEqual(rows.map((op) => [op.target, op.event]), [[target, event], [target, event]]);
  await t.close();
});

test('file authorship follows actual creates and updates on registered and shared resources', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  t.members.setOwner({ name: 'Editor', handle: 'editor' });
  const topic = t.topics.create({ title: 'Deliverables' });
  const child = t.topics.create({ title: 'Reader', parentId: topic.id });
  const first = await memberOperations(t, topic.id, ann.id);
  const second = await memberOperations(t, topic.id, bob.id);
  const project = testDirectory('file-authors-project-');
  const base = (id = topic.id, url = t.host.url) => `${url}/api/topics/${id}`;
  const get = async <T>(path: string, id?: string, url?: string) => await fetch(base(id, url) + path).then((res) => res.json()) as T;
  const post = (path: string, body: object) => fetch(base() + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const local = topicResource(topic.id, 'delivery.md'), old = topicResource(topic.id, 'known-path.md');
  const oldPath = join(topic.dir, 'artifacts', 'known-path.md');
  writeFileSync(oldPath, 'Already in the directory');
  writeFileSync(join(topic.dir, 'works.json'), JSON.stringify({
    items: [{ id: old, kind: 'file', title: 'Registered name', registeredBy: ann.id, by: '', at: 10 }],
    pinned: [old],
  }));
  await first.say('works.write', { path: 'delivery.md', content: 'Created by Ann' });
  await second.say('works.write', { path: 'delivery.md', content: 'Revised by Bob' });
  assert.equal((await post('/works/write', { path: 'delivery.md', content: 'Edited by the owner' })).status, 200);
  await second.say('works.write', { path: 'known-path.md', content: 'Old file revised by Bob' });
  const files = await get<Work[]>('/works?scope=own');
  assert.deepEqual(files.map((w) => w.id).sort(), [local, old].sort());
  const draft = files.find((w) => w.id === local)!;
  assert.deepEqual([draft.by, draft.byBasis, draft.updatedBy, draft.updatedByBasis], [ann.id, 'write', 'owner', 'write']);
  const existing = files.find((w) => w.id === old)!;
  assert.deepEqual([existing.title, existing.pinned, existing.by, existing.updatedBy, existing.registeredBy], ['Registered name', true, '', bob.id, ann.id]);
  const selection = await get<Work[]>('/works?target=' + encodeURIComponent(old));
  assert.deepEqual(selection.map((w) => [w.resource, w.by, w.updatedBy]), [[old, '', bob.id]]);
  assert.equal(await fetch(base() + '/works/content?resource=' + encodeURIComponent(old)).then((res) => res.text()), 'Old file revised by Bob');
  assert.match(await first.say('works.list'), /创建者 Ann · 最近修改者 Editor/);
  const shared = await get<Work[]>('/works?scope=shared', child.id);
  assert.deepEqual(shared.find((w) => w.resource === local)?.updatedBy, 'owner');
  const history = await get<WorkOp[]>('/works/ops?resource=' + encodeURIComponent(local));
  assert.deepEqual(history.map((op) => [op.event, op.by, op.payload?.basis]), [
    ['create', ann.id, 'write'], ['update', bob.id, 'write'], ['update', 'owner', 'write'],
  ]);

  const external = join(project, 'registered.txt');
  writeFileSync(external, 'Already in the project');
  await first.say('works.add', { title: 'Registered', path: external });
  await first.say('works.write', { path: 'new.txt', content: 'Ann created the file' });
  await second.say('works.write', { path: 'new.txt', content: 'Bob edited the new file' });
  const delivered = await get<Work[]>('/works?scope=own');
  const registered = delivered.find((w) => w.path === external)!;
  const created = delivered.find((w) => w.id === topicResource(topic.id, 'new.txt'))!;
  assert.deepEqual([registered.by, registered.registeredBy, registered.updatedBy], ['', ann.id, '']);
  assert.deepEqual([created.by, created.updatedBy], [ann.id, bob.id]);
  assert.equal(delivered.filter((w) => w.id === local).length, 1);

  await t.close(true);
  writeFileSync(external, 'An out-of-turn edit with no known author');
  const rebooted = await testHost(t.home);
  const reloaded = await get<Work[]>('/works?scope=own', topic.id, rebooted.host.url);
  assert.deepEqual(reloaded.find((w) => w.id === local), draft);
  assert.deepEqual(reloaded.find((w) => w.id === registered.id)?.updatedBy, '');
  assert.deepEqual(reloaded.find((w) => w.id === created.id), created);
  await rebooted.close();
});

test('CLI file changes use turn boundaries, keep explicit writes and leave overlapping versions unassigned', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const topic = t.topics.create({ title: 'CLI deliverables' });
  const member = await memberOperations(t, topic.id, ann.id);
  const folder = join(topic.dir, 'artifacts');
  const path = (file: string) => join(folder, file);
  const external = join(testDirectory('cli-external-'), 'elsewhere.txt');
  writeFileSync(path('existing.txt'), 'Before any turn');
  mkdirSync(path('.hidden'));
  writeFileSync(external, 'Outside the topic files directory');
  symlinkSync(external, path('elsewhere.txt'));
  t.config.set('settings', 'a2a.autoAllow', false);
  const open = async (handle: string, id: string) => {
    t.say(topic.id, `${mention(handle)} edit files\n!ask`);
    /* The opening file snapshot is part of the first turn's input assembly: once the turn is actually
       dispatched to its echo instance, the baseline exists and CLI writes belong to the turn. */
    await until(() => t.a2a.live(topic.id).some((turn) => turn.memberId === id && turn.dispatchedAt !== undefined), `${handle}'s turn to start`);
  };
  await open('ann', ann.id);
  writeFileSync(path('cli.txt'), 'Created during Ann’s turn');
  writeFileSync(path('.hidden/skip.txt'), 'Hidden file');
  writeFileSync(external, 'Changed through another path');
  await open('bob', bob.id);
  writeFileSync(path('cli.txt'), 'Ambiguous CLI change during overlapping turns');
  writeFileSync(path('ambiguous.txt'), 'Created while both members were active');
  await member.say('works.write', { path: 'explicit.txt', content: 'Known even during overlapping turns' });
  await t.a2a.stop(topic.id, ann.id, { force: true });

  const url = `${t.host.url}/api/topics/${topic.id}/works`;
  const list = () => fetch(url).then((res) => res.json()) as Promise<Work[]>;
  const first = await list();
  const cli = first.find((w) => w.path === path('cli.txt'))!;
  assert.deepEqual([cli.by, cli.byBasis, cli.updatedBy], [ann.id, 'turn', '']);
  assert.deepEqual(first.find((w) => w.path === path('ambiguous.txt'))?.by, '');
  assert.deepEqual(first.find((w) => w.path === path('existing.txt'))?.by, '');
  assert.equal(first.some((w) => w.path === path('elsewhere.txt')), false);
  writeFileSync(path('cli.txt'), 'Bob’s subsequent unambiguous edit');
  await t.a2a.stop(topic.id, bob.id, { force: true });
  const result = await list();
  const changed = result.find((w) => w.id === cli.id)!;
  assert.deepEqual([changed.by, changed.byBasis, changed.updatedBy, changed.updatedByBasis], [ann.id, 'turn', bob.id, 'turn']);
  assert.match(await member.say('works.list'), /创建者 Ann（回合推定） · 最近修改者 Bob（回合推定）/);
  const history = await fetch(url + '/ops').then((res) => res.json()) as WorkOp[];
  assert.deepEqual(history.filter((op) => op.resource === cli.id).map((op) => [op.event, op.by, op.payload?.basis]), [
    ['create', ann.id, 'turn'], ['update', '', 'unknown'], ['update', bob.id, 'turn'],
  ]);
  assert.deepEqual(history.filter((op) => op.resource === topicResource(topic.id, 'explicit.txt')).map((op) => [op.event, op.by, op.payload?.basis]), [
    ['create', ann.id, 'write'],
  ]);
  assert.ok(!history.some((op) => op.resource && /existing|hidden|elsewhere/.test(op.resource)));
  await t.close();
});

test('resource.changed reports registration, writes, removal, cleanup and a rename observed during a turn', async () => {
  const changes: Events['resource.changed'][] = [];
  const t = await testHost(undefined, [{
    name: 'work-observer',
    start(ctx) { ctx.on('resource.changed', (change) => changes.push(change)); },
  }]);
  const entry = t.host.runtime.get('entry');
  const topic = t.topics.create({ title: 'Deliverables' });
  const remove = async (work: string) => entry.invoke('works.remove', { id: topic.id, work });
  const adding = entry.invoke('works.add', { id: topic.id, title: 'A note', text: 'Contents' });
  assert.equal(changes.length, 0, 'the notification starts in a microtask');
  const note = await adding as Work;
  assert.deepEqual(changes.splice(0), [{ topicId: topic.id, resource: note.resource, kind: 'created' }]);
  const removing = remove(note.id);
  assert.equal(changes.length, 0, 'the work notification starts in a microtask');
  await removing;
  assert.deepEqual(changes.splice(0), [{ topicId: topic.id, resource: note.resource, kind: 'deleted' }]);
  await assert.rejects(remove(note.id), /没有这个产物/);
  assert.equal(changes.length, 0);

  const file = (name: string) => join(topic.dir, 'artifacts', name);
  const resource = (name: string) => topicResource(topic.id, name);
  const write = (name: string, content: string) => entry.invoke('works.write', { id: topic.id, path: name, content });
  await write('before.txt', 'new');
  await write('before.txt', 'revised');
  assert.deepEqual(changes.splice(0), [
    { topicId: topic.id, resource: resource('before.txt'), kind: 'created' },
    { topicId: topic.id, resource: resource('before.txt'), kind: 'updated' },
  ]);
  writeFileSync(file('gone.txt'), 'gone.txt');
  mkdirSync(join(topic.dir, 'attachments'), { recursive: true });
  writeFileSync(join(topic.dir, 'attachments', 'old.txt'), 'old.txt');
  const report = await entry.invoke('host.storage', {}) as { topics: { id: string; categories: { file: { revision: string } } }[] };
  const revision = report.topics.find((row) => row.id === topic.id)!.categories.file.revision;
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  t.config.set('settings', 'a2a.autoAllow', false);
  t.say(topic.id, `${mention('ann')} edit files\n!ask`);
  await until(() => t.a2a.live(topic.id)[0]?.dispatchedAt !== undefined, 'the host to take the opening file snapshot');
  const cleanJob = await entry.invoke('host.storage_clean', { topics: [{ topicId: topic.id, category: 'file', revision }] }) as { id: string };
  let cleanDone = false;
  const offClean = t.watchPush('storage.clean', (event) => {
    const job = (event as { items?: { id: string; status: string }[] }).items?.[0];
    if (job?.id === cleanJob.id && job.status === 'done') cleanDone = true;
  });
  try {
    const current = await entry.invoke('host.storage_clean_status', {}) as { job: { id: string; status: string } | null };
    if (current.job?.id === cleanJob.id && current.job.status === 'done') cleanDone = true;
    await until(() => cleanDone, 'background storage cleanup to finish');
  } finally {
    offClean();
  }
  renameSync(file('before.txt'), file('after.txt'));
  unlinkSync(file('gone.txt'));
  await t.a2a.stop(topic.id, ann.id, { force: true });
  /* The closing capture is asynchronous: listing through the operation waits for the queued boundary. */
  await entry.invoke('works.list', { id: topic.id });
  assert.deepEqual(changes.sort((a, b) => a.resource.localeCompare(b.resource)), [
    { topicId: topic.id, resource: resource('before.txt'), kind: 'moved', nextResource: resource('after.txt') },
    { topicId: topic.id, resource: resource('gone.txt'), kind: 'deleted' },
    { topicId: topic.id, resource: topicPathResource(topic.id, 'attachments/old.txt'), kind: 'deleted', entry: { path: join(realpathSync.native(topic.dir), 'attachments', 'old.txt') } },
  ]);
  assert.deepEqual((await entry.invoke('works.list', { id: topic.id }) as Work[]).map(({ resource }) => resource), [resource('after.txt')]);
  await t.close();
});

test('members manage sources and items through signal operations, and a person can add an item over HTTP', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 'signals' });
  const { invoke, say } = await memberOperations(t, topic.id, ann.id);
  const base = `${t.host.url}/api/topics/${topic.id}/signals`;
  type Book = { sources: { id: string; name: string }[]; items: { id: string; title: string; state: string; source: string }[] };
  const read = async (query = '') => await (await fetch(base + query)).json() as Book;
  t.host.runtime.get('entry').route('GET', '/sample-feed', ({ res }) => {
    res.writeHead(200, { 'content-type': 'application/rss+xml' });
    res.end('<rss version="2.0"><channel><title>Sample feed</title><item><title>Feed item</title><link>https://example.com/feed-item</link></item></channel></rss>');
    return HANDLED;
  });
  assert.equal(await say('signals.source_add', { url: `${t.host.url}/sample-feed` }), '已加上来源「Sample feed」，首轮读到 1 条。');
  const { sources: [source], items: [feedItem] } = await read();
  assert.match(await say('signals.book'), /来源[\s\S]*Sample feed[\s\S]*条目[\s\S]*Feed item/);
  assert.equal(await say('signals.refresh'), '新到 0 条。');
  const added = await say('signals.add', { title: 'Member item', url: 'https://example.com/member', text: 'Summary' });
  const item = /sig_\w+/.exec(added)![0];
  assert.equal((await read()).items.find((one) => one.id === item)?.source, 'Ann');
  const manual = await fetch(base + '/items', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Owner item', url: 'https://example.com/owner' }),
  });
  assert.equal(manual.status, 200);
  assert.equal((await manual.json() as Book['items'][number]).source, t.members.owner().name);

  assert.equal(await say('signals.mark', { item }), '已标记「Member item」。');
  assert.match(await say('signals.book', { state: 'marked' }), /Member item/);
  assert.deepEqual((await read('?state=marked')).items.map((one) => one.id), [item]);
  assert.equal(await say('signals.mark', { item, on: false }), '已取消标记「Member item」。');
  assert.equal(await say('signals.dismiss', { item }), '已划掉「Member item」。');
  assert.doesNotMatch(await say('signals.book'), /Member item/);
  assert.equal((await read()).items.find((one) => one.id === item)?.state, 'dismissed');
  assert.match(await say('signals.discuss', { item: feedItem!.id }), /^子主题 top_\w+。$/);
  assert.equal(t.topics.children(topic.id)[0]?.title, 'Feed item');
  assert.equal(t.topics.log(1)[0]?.by, ann.id);
  assert.equal(await say('signals.source_remove', { source: source!.id }), '已去掉（已经到的条目还在）。');
  const book = await read();
  assert.deepEqual(book.sources, []);
  assert.equal(book.items.length, 3);
  const digest = await invoke('signals.digest');
  assert.equal(digest.isError, true);
  assert.match(digest.text, /不给成员/);
  await t.close();
});

test('members see their enabled tasks here, can read the calendar, and can cancel tasks they made', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const here = t.topics.create({ title: 'here' });
  const other = t.topics.create({ title: 'other' });
  const { invoke, say } = await memberOperations(t, here.id, ann.id);
  const url = `${t.host.url}/api/schedule/tasks`;
  const date = new Date();
  date.setDate(date.getDate() + 1);
  const dateText = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const add = async (memberId: string, topicId: string, text: string) => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topicId, op: 'channel.send', args: { id: topicId, targets: [memberId], content: text }, when: { kind: 'daily', time: '09:00', days: [date.getDay()] } }) });
    assert.equal(res.status, 200);
    return await res.json() as Task;
  };
  const local = await add(ann.id, here.id, 'weekly check');
  await add(ann.id, other.id, 'another topic');
  await add(pat.id, here.id, 'for Pat');
  const disabled = await add(ann.id, here.id, 'disabled');
  const update = await fetch(`${url}/${disabled.id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }),
  });
  assert.equal(update.status, 200);
  assert.deepEqual(JSON.parse(await say('schedule.tasks')), []);
  assert.deepEqual(JSON.parse(await say('schedule.tasks', { q: 'disabled' })), []);
  const wrongTopic = await invoke('schedule.tasks', { topic: other.id });
  assert.equal(wrongTopic.isError, true);
  assert.match(wrongTopic.text, /不带 topic/);

  const day = JSON.parse(await say('schedule.day', { date: dateText, q: 'weekly' }));
  assert.deepEqual(day.due, []);
  assert.deepEqual(JSON.parse(await say('schedule.days', { from: dateText, to: dateText, q: 'weekly' })), [{ date: dateText, tasks: 0 }]);
  const remindRefused = await invoke('schedule.remind', { id: here.id, content: 'direct' });
  assert.equal(remindRefused.isError, true);
  assert.match(remindRefused.text, /不给成员/);
  const noWhy = await invoke('schedule.create', {
    when: { kind: 'daily', time: '05:00' }, op: 'schedule.remind', args: { id: here.id, content: '打卡' },
  });
  assert.equal(noWhy.isError, true);
  assert.match(noWhy.text, /要带 why/);
  const refused = await invoke('schedule.remove', { id: local.id });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /不是你约的/);
  await assert.rejects(t.host.runtime.get('entry').invoke('schedule.remove', { id: local.id }, { member: ann, topicId: here.id }), { status: 403 });

  const schedule = await hostlet(t, here.id, ann.id, 'hostlet');
  const wake = await schedule('wake_later', { minutes: 60, note: 'my own task' });
  assert.equal(wake.isError, false, wake.text);
  const own = /task_\w+/.exec(wake.text)![0];
  assert.deepEqual(JSON.parse(await say('schedule.tasks', { q: 'my own task' })).map((task: Task) => [task.id, task.args?.targets]), [[own, ['@ann']]]);
  assert.equal(await say('schedule.remove', { id: own }), '已取消。');
  assert.deepEqual(JSON.parse(await say('schedule.tasks', { q: 'my own task' })), []);
  await t.close();
});

test('members list and stop jobs in their own topic, and a person can stop jobs in any topic', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const here = t.topics.create({ title: 'here' });
  const other = t.topics.create({ title: 'other' });
  const servers = t.host.runtime.get('tools').servers();
  assert.ok(servers.find((group) => group.server === 'hostlet')!.tools.some((tool) => tool.name === 'job_start'));
  const start = async (topicId: string) => {
    const background = await hostlet(t, topicId, ann.id, 'hostlet');
    const result = await background('job_start', { command: `"${process.execPath}" -e "setTimeout(() => {}, 30000)"` });
    assert.equal(result.isError, false, result.text);
    return /job_\w+/.exec(result.text)![0];
  };
  const local = await start(here.id);
  const remote = await start(other.id);
  const tool = await hostlet(t, here.id, ann.id);
  const jobs = await tool('host_invoke', { name: 'instances.jobs' });
  assert.equal(jobs.isError, false, jobs.text);
  assert.deepEqual(JSON.parse(jobs.text).map((job: { id: string; memberId: string }) => [job.id, job.memberId]), [[local, '@ann']]);
  const all = await (await fetch(`${t.host.url}/api/jobs`)).json() as { id: string; memberId: string; topicId: string }[];
  assert.deepEqual(all.map((job) => [job.id, job.memberId, job.topicId]), [[local, ann.id, here.id], [remote, ann.id, other.id]]);

  const stop = (id: string) => tool('host_invoke', { name: 'instances.job_stop', args: { id } });
  const refused = await stop(remote);
  assert.equal(refused.isError, true);
  assert.match(refused.text, /超出你的直接操作范围.*why/);
  await assert.rejects(t.host.runtime.get('entry').invoke('instances.job_stop', { id: remote }, { member: ann, topicId: here.id }), { status: 403 });
  assert.deepEqual(await stop(local), { text: '已停止。', isError: false });
  const stopped = await fetch(`${t.host.url}/api/jobs/${remote}/stop`, { method: 'POST' });
  assert.equal(stopped.status, 200);
  assert.deepEqual(await stopped.json(), { ok: true });
  for (const id of [here.id, other.id]) {
    await until(() => t.history(id).length === 2 && t.a2a.live(id).length === 0, 'the job result and the echo reply');
    assert.match(t.history(id)[0]!, /^background: @ann 触发了后台命令\n\n后台任务被停止/);
  }
  await t.close();
});

test('plan_note is generated from the declaration, with the topic filled in centrally', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const here = t.topics.create({ title: 'here' });
  const servers = await runSessionMcp(t.host.runtime, { topicId: here.id, member: ann });
  const { url, headers } = servers.find((server) => server.name === 'plans')!;
  const listed = await fetch(url!, { method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  const { result } = await listed.json() as { result: { tools: { name: string; inputSchema: { properties: object; required: string[] } }[] } };
  assert.deepEqual(result.tools.map((one) => [one.name, Object.keys(one.inputSchema.properties), one.inputSchema.required]), [
    ['plan_note', ['description', 'trigger', 'when', 'dependencies', 'prerequisites', 'dispatch', 'state', 'at', 'title', 'message', 'doc', 'acceptance', 'statement'], ['title']],
    ['plan_list', ['topic', 'state', 'closed', 'summary'], []],
    ['plan_set', ['id', 'description', 'trigger', 'when', 'dependencies', 'prerequisites', 'dispatch', 'waiting', 'acceptance', 'check', 'statement', 'message', 'doc', 'state', 'at', 'member', 'why', 'where', 'title', 'pinned', 'topic'], ['id']],
    ['plan_start', ['id', 'topic', 'title', 'member', 'parent'], ['id']],
  ]);
  const plans = await hostlet(t, here.id, ann.id, 'plans');
  const args = { title: 'Later work', doc: { resource: `res:topic/${here.id}/artifacts/rfc.md`, section: 'Next steps' } };
  const noted = await plans('plan_note', args);
  assert.equal(noted.isError, false);
  assert.match(noted.text, /^记下了：「Later work」，编号 plan_\w+，在主题「here」里。$/);
  const planId = /plan_\w+/.exec(noted.text)![0];
  assert.match((await plans('plan_list', { topic: here.id })).text, new RegExp(planId));
  assert.equal((await plans('plan_start', { id: planId, topic: here.id })).isError, false);
  assert.match((await plans('plan_set', { id: planId, state: 'done' })).text, /做完/);
  const tool = await hostlet(t, here.id, ann.id);
  const refused = await tool('host_invoke', { name: 'plans.note', args: { ...args, topic: here.id } });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /^plans\.note 做的是你所在的主题，不带 topic/);
  await t.close();
});

async function approvalHost() {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = t.topics.create({ title: 't' });
  const tool = await hostlet(t, topic.id, ann.id);
  const cards = t.host.runtime.get('cards');
  const card = (id: string) => cards.get(id)!.parts[0] as Card;
  const pending = () => cards.pending({ topicId: topic.id });
  const post = (path: string, body?: object) => fetch(`${t.host.url}${path}`, {
    method: 'POST', ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const answer = (id: string, approved: boolean, { rev = card(id).rev, text, picked }: { rev?: number; text?: string; picked?: string[] } = {}) =>
    post(`/api/cards/${id}/answer`, { rev, approved, text, picked });
  const invoke = (name: string, args: object, why?: string) => tool('host_invoke', { name, args, why });
  const receive = async (id: string) => {
    const reply = () => t.messages.page(topic.id).find((one) => one.replyTo === id && one.status === 'completed');
    await until(() => !!reply(), 'the requester to receive the answered card');
    const message = reply()!;
    assert.deepEqual([message.from.id, message.read], [card(id).by, [id]]);
    return t.a2a.turns(topic.id).find((turn) => turn.replyId === message.id)!;
  };
  return { ...t, ann, topic, tool, card, pending, post, answer, invoke, receive };
}

test('removing a topic already in Trash keeps its original batch, undo and notices', async (test) => {
  const t = await approvalHost();
  test.after(() => t.close());
  const { topics } = t;
  const root = topics.create({ title: '旧主题', parentId: t.topic.id });
  const child = topics.create({ title: '同批子题', parentId: root.id });
  const earlier = topics.create({ title: '另批子题', parentId: root.id });
  const outside = topics.create({ title: '另一支' });
  topics.remove(earlier.id);
  const earlierDeletedAt = earlier.deletedAt;

  const entry = t.host.runtime.get('entry');
  const caller = { member: t.ann, topicId: t.topic.id };
  const notices = t.host.runtime.get('notices');
  const updates: string[] = [], tidies: string[] = [];
  let noticeWrites = 0;
  t.host.runtime._listen('topic.updated', (event) => { updates.push((event as Events['topic.updated']).topic.id); });
  t.host.runtime._listen('topic.tidied', (event) => { tidies.push((event as Events['topic.tidied']).change.id); });
  t.watchPush('notices', () => { noticeWrites++; });

  const firstResult = { id: root.id, title: root.title, under: 1 };
  assert.deepEqual(await entry.invoke('topics.remove', { id: root.id }, caller), firstResult);
  const changes = topics.log();
  const first = changes[0]!;
  assert.deepEqual(first.affected, [root.id, child.id]);
  const trash = topics.trash();
  const notice = notices.list().find((one) => one.key === `tree:${root.id}`)!;
  assert.ok(notice.text.includes(first.id));

  const remove = (id: string) => fetch(`${t.host.url}/api/topics/${id}`, { method: 'DELETE' });
  for (const topic of [root, child]) {
    const response = await remove(topic.id);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { id: topic.id, title: topic.title, under: 0, alreadyTrashed: true });
    assert.deepEqual(await t.invoke('topics.remove', { id: topic.id }), { text: `「${topic.title}」已在垃圾桶。`, isError: false });
    assert.equal((await fetch(`${t.host.url}/api/topics/${topic.id}`)).status, 404);
    assert.equal(topics.list().some((live) => live.id === topic.id), false);
  }
  await assert.rejects(entry.invoke('topics.remove', { id: child.id }, { ...caller, topicId: outside.id }), { status: 403 });
  assert.deepEqual(topics.trash(), trash);
  assert.deepEqual(topics.log(), changes);
  assert.deepEqual(updates, [root.id, child.id]);
  assert.deepEqual(tidies, [first.id]);
  assert.equal(noticeWrites, 1);
  assert.deepEqual(notices.list().find((one) => one.key === notice.key), notice);

  assert.deepEqual(await t.invoke('topics.undo', { id: first.id }), { text: '已撤销。', isError: false });
  assert.deepEqual([root.deletedAt, child.deletedAt, earlier.deletedAt], [null, null, earlierDeletedAt]);
  assert.deepEqual(await entry.invoke('topics.remove', { id: root.id }, caller), firstResult);
  const next = topics.log(1)[0]!;
  assert.notEqual(next.id, first.id);
  assert.deepEqual(next.affected, first.affected);

  const purged = await fetch(`${t.host.url}/api/trash/${earlier.id}`, { method: 'DELETE' });
  assert.equal(purged.status, 200);
  for (const id of ['top_never_existed', earlier.id]) {
    const response = await remove(id);
    assert.equal(response.status, 404);
    assert.match((await response.json()).error, /没有这个主题/);
  }
});

test('two approved cleanup cards both install their plugin when the first already trashed the topic', async (test) => {
  const t = await approvalHost();
  test.after(() => t.close());
  t.a2a.hold(true);
  const old = t.topics.create({ title: '待清理的旧主题' });
  const pluginId = 'repeat-cleanup-fixture';
  const submit = async (id: string, version: string, replace: boolean) => {
    const path = testDirectory('repeat-cleanup-plugin-');
    writeFileSync(join(path, 'plugin.yaml'), `pluginId: ${pluginId}\nversion: ${version}\nruntime: { entrypoint: index.mjs }\n`);
    writeFileSync(join(path, 'index.mjs'), `export default { name: '${pluginId}', start() {} };\n`);
    const asked = await t.tool('host_invoke', { title: `安装 ${version}`, why: '清理旧主题后安装样例', options: [{
      label: '清理并安装', steps: [
        { name: 'topics.remove', args: { id } },
        { name: 'host.plugin_install', args: { source: { kind: 'local-directory', path }, replace } },
      ],
    }] });
    assert.equal(asked.isError, false, asked.text);
    return t.pending().find((one) => asked.text.includes(one.id))!.id;
  };
  const answer = async (id: string) => {
    const choice = { rev: t.card(id).rev, picked: ['1'] };
    assert.equal((await t.answer(id, true, choice)).status, 200);
    await until(() => !!t.card(id).outcome, 'cleanup and install approval results');
    assert.equal((await t.answer(id, true, choice)).status, 409);
    return t.card(id);
  };
  const installedVersion = async () => {
    const response = await fetch(`${t.host.url}/api/plugins/${pluginId}`);
    const { state, version } = await response.json();
    assert.equal(state, 'started');
    return version;
  };

  const first = await submit(old.id, '1.0.0', false);
  const second = await submit(old.id, '2.0.0', true);
  assert.notEqual(first, second);
  assert.equal(t.pending().length, 2);
  assert.equal(old.deletedAt, null);

  const approved = await answer(first);
  assert.deepEqual(approved.items!.map((item) => item.result), [{ ok: true }, { ok: true }]);
  assert.equal(await installedVersion(), '1.0.0');
  const changes = t.topics.log();
  assert.equal(changes[0]!.topicId, old.id);
  assert.notEqual(old.deletedAt, null);

  const repeated = await answer(second);
  assert.deepEqual(repeated.items!.map((item) => item.result), [{ ok: true }, { ok: true }]);
  assert.equal(repeated.outcome!.ok, true);
  assert.equal(await installedVersion(), '2.0.0');

  const missing = await submit('top_never_existed', '3.0.0', true);
  const failed = await answer(missing);
  assert.deepEqual(failed.items!.map((item) => item.result), [{ ok: false, text: '没有这个主题：top_never_existed' }, undefined]);
  assert.equal(failed.outcome!.ok, false);
  assert.match(t.messages.get(missing)!.content, /未执行/);
  assert.equal(await installedVersion(), '2.0.0');
  assert.deepEqual(t.topics.log(), changes);
});

function routeOptions(source: string, target: string, recipient = '@ann') {
  return [
    { label: '归档并转过去', open: `#chat-${target}`, steps: [
      { name: 'channel.relay', args: { topicId: target, outsideSource: true, content: '交接未尽事项', summary: '继续处理', targets: [recipient] } },
      { name: 'topics.ref_add', args: { id: target, topicId: source } },
      { name: 'topics.archive', args: { id: source } },
    ] },
    { label: '保留，挂到目标下面', steps: [{ name: 'topics.update', args: { id: source, parentId: target } }] },
    { label: '保留原样', steps: [] },
  ];
}

test('one approved route option relays as the member, adds the target reference, then archives the exact live subtree', async () => {
  const t = await approvalHost();
  t.a2a.hold(true);
  const { topic: source, topics } = t;
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const target = topics.create({ title: '已有主题', routing: { mode: 'fix', target: bob.id } });
  const active = topics.create({ title: '活跃后代', parentId: source.id });
  const earlier = topics.create({ title: '已单独归档', parentId: source.id });
  topics.archive(earlier.id);
  const before = earlier.archivedAt;
  const file = join(source.dir, 'artifacts', 'record.md');
  const log = join(source.dir, 'tmp', 'check.log');
  const repo = join(source.dir, 'tmp', 'pending-worktree');
  writeFileSync(file, '原件');
  writeFileSync(log, '验收日志');
  mkdirSync(repo);
  writeFileSync(join(repo, '.git'), 'gitdir: /worktree-fixture');
  utimesSync(log, 1, 1);
  utimesSync(repo, 1, 1);
  topics.setSummary(source.id, '复核见 tmp/check.log');
  const treeCount = topics.log().length;
  const options = routeOptions(source.id, target.id, '@bob');
  const direct = await t.invoke('topics.ref_add', options[0]!.steps[1]!.args);
  assert.equal(direct.isError, true);
  assert.match(direct.text, /超出你的直接操作范围/);
  const hidden = await t.tool('host_invoke', { title: '复用接口', why: '试填', options: [
    { label: '投递', steps: [{ name: 'channel.send', args: { id: target.id, content: '只给人的入口' } }] },
  ] });
  assert.equal(hidden.isError, true);
  assert.match(hidden.text, /不给成员/);
  assert.deepEqual(t.pending(), []);
  const proposal = await t.tool('host_invoke', { title: '处理重合主题', why: '已有主题承接同一件事', options });
  assert.equal(proposal.isError, false, proposal.text);
  const id = t.pending()[0]!.id;
  const draft = t.card(id);
  assert.deepEqual(draft.options!.map((option) => option.label), options.map((option) => option.label));
  assert.equal(draft.options![0]!.open, `#chat-${target.id}`);
  const impact = draft.items!.find((item) => item.title === '归档主题')!.fields!.find((field) => field.label === '影响')!.value;
  assert.match(impact, /活跃后代/);
  assert.ok(impact.includes(active.id));
  assert.doesNotMatch(impact, /已单独归档/);
  assert.deepEqual([target.refs, t.messages.page(target.id), source.archivedAt, topics.log().length], [[], [], null, treeCount]);
  assert.equal((await t.answer(id, true)).status, 400, 'operation cannot proceed without choosing a plan');
  const chosen = { rev: draft.rev, picked: ['1'] };
  assert.equal((await t.answer(id, true, chosen)).status, 200);
  assert.equal((await t.answer(id, true, chosen)).status, 409);
  await until(() => !!t.card(id).outcome, 'approved steps to complete');
  assert.deepEqual(t.card(id).outcome, { ok: true, text: '已完成全部 3 步' });
  assert.deepEqual(t.card(id).items!.map((item) => item.result?.ok), [true, true, true, undefined]);
  const [relay] = t.messages.page(target.id);
  assert.equal(t.messages.page(target.id).length, 1);
  assert.deepEqual([relay!.from, relay!.to, relay!.content], [{ kind: 'member', id: t.ann.id }, [bob.id], '交接未尽事项']);
  const receipt = t.messages.page(source.id).find((message) => message.parts.some((part) =>
    part.type === 'reference' && part.dir === 'out' && part.address === `chat-${target.id}/${relay!.id}`));
  assert.ok(receipt);
  assert.deepEqual(relay!.parts, [{ type: 'reference', dir: 'in', address: `chat-${source.id}/${receipt.id}`, title: source.title }]);
  assert.deepEqual(target.refs, [{ topicId: source.id }]);
  assert.equal(active.archivedAt, source.archivedAt);
  assert.notEqual(source.archivedAt, null);
  assert.equal(earlier.archivedAt, before);
  const changes = topics.log().slice(0, 2);
  assert.deepEqual(changes.map(({ topicId, by }) => [topicId, by]), [[source.id, t.ann.id], [target.id, t.ann.id]]);
  assert.deepEqual(changes[0]!.affected, [source.id, active.id]);
  t.host.home.storage.maintain('tmp');
  assert.deepEqual([readFileSync(file, 'utf8'), readFileSync(log, 'utf8'), existsSync(join(repo, '.git'))], ['原件', '验收日志', true]);
  topics.undo(changes[0]!.id);
  assert.deepEqual([source.archivedAt, active.archivedAt, earlier.archivedAt], [null, null, before]);
  assert.equal(t.messages.page(target.id).length, 1, 'undoing the archive keeps its delivered handover');
  await t.close();
});

test('an approved handover stops at archive when a child joins the reviewed scope', async () => {
  const t = await approvalHost();
  t.a2a.hold(true);
  const { topic: source, topics } = t;
  const target = topics.create({ title: '接手题' });
  const original = topics.create({ title: '列入审批的子题', parentId: source.id });
  const offered = await t.tool('host_invoke', {
    title: '合并主题', why: '已有主题继续处理', options: routeOptions(source.id, target.id),
  });
  assert.equal(offered.isError, false, offered.text);
  const id = t.pending()[0]!.id;
  const { rev, items } = t.card(id);
  const impact = items!.find((item) => item.title === '归档主题')!.fields!.find((field) => field.label === '影响')!.value;
  assert.ok(impact.includes(original.id));
  const added = topics.create({ title: '卡片发出后新加入的子题', parentId: source.id });
  assert.ok(!impact.includes(added.id));
  assert.deepEqual(t.card(id).rev, rev);

  const answer = { rev, picked: ['1'] };
  assert.equal((await t.answer(id, true, answer)).status, 200);
  await until(() => !!t.card(id).outcome, 'the archive scope to be checked');
  assert.equal((await t.answer(id, true, answer)).status, 409);
  const decided = t.card(id);
  assert.equal(decided.outcome!.ok, false);
  assert.match(decided.outcome!.text!, /第 3 步.*受影响的主题名单已变化/);
  assert.deepEqual(decided.items!.map((item) => item.result?.ok), [true, true, false, undefined]);
  assert.deepEqual([source.archivedAt, original.archivedAt, added.archivedAt], [null, null, null]);
  assert.equal(topics.log().some((change) => change.topicId === source.id && 'archivedAt' in change.after), false);
  assert.deepEqual(target.refs, [{ topicId: source.id }]);
  const relayed = t.messages.page(target.id);
  assert.equal(relayed.length, 1);
  const receipts = t.messages.page(source.id).flatMap((message) => message.parts)
    .filter((part) => part.type === 'reference').filter((part) => part.dir === 'out');
  assert.deepEqual(receipts.map((part) => part.address), [`chat-${target.id}/${relayed[0]!.id}`]);
  await t.close();
});

for (const action of ['reject', 'keep', 'move', 'ref-fails', 'target-moved'] as const) {
  test(`a route proposal applies only the selected and successful steps (${action})`, async () => {
    const t = await approvalHost();
    t.a2a.hold(true);
    const { topic: source, topics } = t;
    const target = topics.create({ title: '目标', ...(action === 'ref-fails' ? { refs: [{ topicId: source.id }] } : {}) });
    const options = routeOptions(source.id, target.id);
    const proposal = await t.tool('host_invoke', { title: '处理重合主题', why: '合在一处', options });
    assert.equal(proposal.isError, false, proposal.text);
    const id = t.pending()[0]!.id;
    if (action === 'target-moved') topics.update(target.id, { parentId: source.id });
    const selected = action === 'keep' ? '3' : action === 'move' ? '2' : '1';
    assert.equal((await t.answer(id, action !== 'reject', { picked: action === 'reject' ? undefined : [selected] })).status, 200);
    if (action !== 'reject') await until(() => !!t.card(id).outcome, 'the option outcome');
    assert.deepEqual([source.parentId, source.archivedAt, target.archivedAt], [action === 'move' ? target.id : null, null, null]);
    assert.equal(target.refs.length, action === 'ref-fails' ? 1 : 0);
    assert.equal(t.messages.page(target.id).length, action === 'ref-fails' ? 1 : 0);
    const decided = t.card(id);
    if (action === 'ref-fails') {
      assert.match(decided.outcome!.text!, /第 2 步.*已经引用/);
      assert.deepEqual(decided.items!.map((item) => item.result?.ok), [true, false, undefined, undefined]);
      assert.match(t.messages.get(id)!.content, /归档主题 → 未执行/);
    } else if (action === 'target-moved') {
      assert.equal(decided.outcome!.ok, false);
      assert.match(decided.outcome!.text!, /子树内/);
    } else if (action === 'reject') {
      assert.equal(decided.outcome, undefined);
      assert.ok(decided.items!.every((item) => item.result === undefined));
    } else {
      assert.equal(decided.outcome!.ok, true);
      assert.equal(decided.items!.filter((item) => item.result?.ok).length, action === 'move' ? 1 : 0);
    }
    await t.close();
  });
}

test('member Skill installs require an explicit scope and use the existing approval and topic source operations', async () => {
  const t = await approvalHost();
  const name = 'member-guide';
  const filename = 'guide.md';
  const source = { kind: 'upload', filename, content: `---\nname: ${name}\ndescription: A local guide\n---\n\nReview the topic.\n` };
  const why = 'Install the guide we chose for this topic';
  const noScope = await t.invoke('skills.install', { source }, why);
  assert.equal(noScope.isError, true);
  assert.match(noScope.text, /先问用户装到全局，还是装到当前主题及子主题/);
  assert.deepEqual(t.pending(), []);

  const requested = await t.invoke('skills.install', { source, scope: 'topic' }, why);
  assert.equal(requested.isError, false, requested.text);
  const [approval] = t.pending();
  assert.ok(approval);
  assert.deepEqual(t.card(approval.id).data, {
    steps: [{ op: 'skills.install', args: { source, scope: 'topic', topicId: t.topic.id } }],
    standing: { label: '所有 skills.install 调用' },
  });
  const file = join(t.topic.dir, 'skills', name, 'SKILL.md');
  assert.equal(existsSync(file), false);
  assert.equal((await t.answer(approval.id, true)).status, 200);
  await t.receive(approval.id);
  assert.equal(t.card(approval.id).outcome?.ok, true);
  assert.equal(readFileSync(file, 'utf8'), source.content);
  assert.equal(existsSync(join(t.home, 'skills', name)), false);

  const list = async () => {
    const listed = await t.invoke('skills.list', {});
    assert.equal(listed.isError, false, listed.text);
    return (JSON.parse(listed.text) as { skills: { name: string; layer: string }[] }).skills.find((skill) => skill.name === name)?.layer;
  };
  assert.equal(await list(), 'topic');
  assert.equal((await t.post('/api/skills/install', { source })).status, 200);
  const followed = await t.invoke('skills.conflict', { place: 'skills', name, choice: 'use-upstream' });
  assert.equal(followed.isError, false, followed.text);
  assert.equal(await list(), 'global');
  await t.close();
});

test('successive host requests get separate approval cards that can be answered independently', async () => {
  const t = await approvalHost();
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  const persona = { edit: 'persona', member: '@pat', text: 'A new persona' };
  const skill = { name: 'host-ops', action: 'disable' };
  const noReason = await t.invoke('skills.switch', skill);
  assert.equal(noReason.isError, true);
  assert.match(noReason.text, /要带 why/);
  const wrong = await t.invoke('skills.switch', { ...skill, action: 'unknown' }, 'Change the default');
  assert.equal(wrong.isError, true);
  assert.match(wrong.text, /action 只能是/);
  assert.deepEqual(t.pending(), []);

  const first = await t.invoke('members.prompt_set', persona, 'Set a persona');
  assert.equal(first.isError, false);
  const requested = t.pending()[0]!;
  const firstId = requested.id;
  const initial = t.card(firstId);
  assert.ok(first.text.startsWith(`已提请审批（消息 ${firstId}）。`));
  assert.match(first.text, /无论批准还是不批准，都会把审批卡结果交回给你/);
  assert.deepEqual([requested.to, initial.by, initial.rev, initial.title], [['owner'], t.ann.id, 0, '替换成员人设']);
  assert.equal(initial.items!.length, 1);
  assert.equal(initial.items![0]!.title, undefined);
  assert.deepEqual(initial.items![0]!.fields, [{ label: '理由', value: 'Set a persona' }, { label: '目标', value: '@pat' }]);
  assert.deepEqual(initial.items![0]!.code, { label: '操作参数（JSON）', text: JSON.stringify(persona, null, 2) });
  assert.deepEqual(initial.data, {
    steps: [{ op: 'members.prompt_set', args: { ...persona, member: pat.id } }],
    standing: { label: '所有 members.prompt_set 调用' },
  });

  const second = await t.invoke('skills.switch', skill, 'Turn it off');
  assert.equal(second.isError, false);
  assert.equal(t.pending().length, 2);
  const secondId = t.pending().find((one) => one.id !== firstId)!.id;
  const other = t.card(secondId);
  assert.ok(second.text.startsWith(`已提请审批（消息 ${secondId}）。`));
  assert.deepEqual([other.by, other.rev, other.title], [t.ann.id, 0, '默认停用 Skill']);
  assert.equal(other.items!.length, 1);
  assert.equal(other.items![0]!.title, undefined);
  assert.deepEqual(other.items![0]!.fields, [{ label: '理由', value: 'Turn it off' }, { label: '目标', value: 'host-ops' }]);
  assert.deepEqual(other.items![0]!.code, { label: '操作参数（JSON）', text: JSON.stringify(skill, null, 2) });
  assert.deepEqual(other.data, {
    steps: [{ op: 'skills.switch', args: skill }],
    standing: { label: '所有 skills.switch 调用' },
  });
  assert.deepEqual(t.card(firstId), initial);
  assert.equal(existsSync(join(t.home, 'prompts', 'pat.md')), false);

  t.members.save({ ...pat, handle: 'renamed' });
  assert.equal((await t.answer(firstId, true, { rev: initial.rev, text: 'Proceed with the persona change.' })).status, 200);
  const approved = await t.receive(firstId);
  assert.equal(t.card(firstId).answer!.by, 'owner');
  assert.deepEqual(t.card(firstId).outcome, { ok: true, text: '已执行' });
  assert.deepEqual(t.card(firstId).items!.map((item) => item.result), [{ ok: true }]);
  assert.match(t.turnInput(approved), /- 目标：@pat[\s\S]*操作参数（JSON）[\s\S]*"member": "@pat"[\s\S]*已同意。Proceed with the persona change\.\n执行：已完成：已执行/);
  assert.doesNotMatch(t.turnInput(approved), /→ 已完成/);
  assert.equal(t.members.get(pat.id)?.prompt, persona.text);
  assert.equal(existsSync(join(t.home, 'prompts', 'pat.md')), false);
  assert.equal(existsSync(join(t.home, 'prompts', 'renamed.md')), false);
  assert.deepEqual(t.pending().map((one) => one.id), [secondId]);
  assert.deepEqual(t.card(secondId), other);
  assert.deepEqual(readPluginSettings(t.home, 'skills').disabled ?? [], []);

  const note = '先保留现有的默认设置';
  assert.equal((await t.answer(secondId, false, { text: note })).status, 200);
  const rejected = await t.receive(secondId);
  assert.equal(t.card(secondId).answer!.approved, false);
  assert.equal(t.card(secondId).answer!.text, note);
  assert.equal(t.card(secondId).outcome, undefined);
  assert.equal(t.card(secondId).items![0]!.result, undefined);
  assert.match(t.turnInput(rejected), /已拒绝。先保留现有的默认设置/);
  assert.deepEqual(readPluginSettings(t.home, 'skills').disabled ?? [], []);
  assert.deepEqual(t.card(firstId).outcome, { ok: true, text: '已执行' });
  assert.deepEqual(t.pending(), []);
  assert.deepEqual(t.messages.page(t.topic.id).map((one) => one.id), [firstId, secondId, approved.replyId, rejected.replyId]);
  assert.deepEqual(t.a2a.turns(t.topic.id).map((turn) => turn.memberId), [t.ann.id, t.ann.id]);
  assert.deepEqual(t.a2a.unread(t.topic.id), []);
  assert.match(readFileSync(join(t.home, 'logs', 'host.log'), 'utf8'), /\[op\] skills\.switch by @ann in .*: asked/);
  const events = await (await fetch(`${t.host.url}/api/host/events`)).json() as { type: string; summary: string }[];
  assert.deepEqual(events.filter((event) => event.type === 'approval').map((event) => event.summary), [
    `Ann 提请的 members.prompt_set 经批准执行了（审批卡 ${firstId}）`,
  ]);
  await t.close();
});

test('plugin approval cards show the relevant effects and flag overwrite and secret removal when requested', async (test) => {
  const t = await approvalHost();
  test.after(() => t.close());
  const source = { kind: 'local-directory', path: join(t.home, 'sample plugin') };
  const name = 'sample-plugin';
  for (const [op, args, target, labels, warning] of [
    ['host.plugin_install', { source }, source.path, ['理由', '目标', '影响'], undefined],
    ['host.plugin_install', { source, replace: true }, source.path, ['理由', '目标', '影响', '风险'], /替换其代码/],
    ['host.plugin_uninstall', { name }, name, ['理由', '目标', '影响'], undefined],
    ['host.plugin_uninstall', { name, purgeData: true }, name, ['理由', '目标', '影响', '风险'], /删除后不能恢复/],
  ] as const) {
    const asked = await t.invoke(op, args, 'Prepare the change');
    assert.equal(asked.isError, false);
    const message = t.pending().find((pending) => asked.text.includes(pending.id))!;
    const item = t.card(message.id).items![0]!;
    assert.deepEqual(item.fields!.map((field) => field.label), labels);
    assert.equal(item.fields![1]!.value, target);
    if (warning) {
      const risk = item.fields!.at(-1)!;
      assert.equal(risk.tone, 'warn');
      assert.match(risk.value, warning);
    }
    assert.equal(item.detail, undefined);
    assert.deepEqual(item.code, { label: '操作参数（JSON）', text: JSON.stringify(args, null, 2) });
  }
  const response = await fetch(`${t.host.url}/api/topics/${t.topic.id}/messages`);
  assert.equal(response.status, 200);
  const history = await response.json() as unknown[];
  assert.equal(history.length, 4);
  const { output } = t.host.runtime.get('entry').ops().ops.find((op) => op.name === 'channel.messages')!;
  assert.equal(check(output!, history), undefined);
});

test('a failed approved operation reports its reason and hands the card to the member', async () => {
  const t = await approvalHost();
  assert.equal((await t.invoke('mcp.save', { name: 'missing', toggle: false }, 'Switch off a service')).isError, false);
  const id = t.pending()[0]!.id;

  assert.equal((await t.answer(id, true)).status, 200);
  const received = await t.receive(id);
  const card = t.card(id);
  const failure = { ok: false, text: '没有这个服务' };
  assert.deepEqual(card.items!.map((item) => item.result), [failure]);
  assert.deepEqual(card.outcome, failure);
  assert.match(t.turnInput(received), /已同意\n执行：失败：没有这个服务/);
  assert.equal(t.turnInput(received).match(/没有这个服务/g)?.length, 1);
  await t.close();
});

test('disabling the approval consumer keeps its pending source but withdraws the ability to answer it', async () => {
  const t = await approvalHost();
  const target = t.topics.create({ title: '审批之前' });
  assert.equal((await t.invoke('topics.update', { id: target.id, title: '审批之后' }, '测试审批消费方')).isError, false);
  const [proposal] = t.pending();
  await t.host.runtime.disable('host-api');
  assert.equal((await t.answer(proposal!.id, true)).status, 409);
  assert.equal(t.topics.get(target.id)?.title, '审批之前');
  assert.deepEqual(t.messages.get(proposal!.id), proposal);
  await t.host.runtime.enable('host-api');
  assert.equal((await t.answer(proposal!.id, true)).status, 200);
  await t.receive(proposal!.id);
  assert.equal(t.topics.get(target.id)?.title, '审批之后');
  await t.close();
});

test('an approved operation keeps its authority and audit entry when it switches off tools', async () => {
  const t = await approvalHost();
  assert.equal((await t.invoke('host.plugin_switch', { name: 'tools', action: 'disable' }, 'Stop serving tools')).isError, false);
  const id = t.pending()[0]!.id;
  assert.equal((await t.answer(id, true)).status, 200);
  await t.receive(id);
  assert.deepEqual(t.card(id).outcome, { ok: true, text: '已执行' });
  assert.deepEqual(t.config.get('settings', 'plugins.disabled'), ['tools']);
  const entry = t.host.runtime.get('entry');
  const asked = await entry.invoke('host.plugin_switch', { name: 'tools', action: 'enable' }, { member: t.ann, topicId: t.topic.id, why: 'Ask again' });
  assert.match(String(asked), /已提请审批/);
  assert.equal(t.host.runtime.has('tools'), false, 'approval is still required with the tool server down');
  assert.equal((await t.post('/api/plugins/tools/switch', { action: 'enable' })).status, 200);
  const events = await (await fetch(`${t.host.url}/api/host/events`)).json() as { type: string; summary: string }[];
  assert.deepEqual(events.filter((event) => event.type === 'approval').map((event) => event.summary), [
    `Ann 提请的 host.plugin_switch 经批准执行了（审批卡 ${id}）`,
  ]);
  await t.close();
});

for (const [state, approved, outcome, disabledSkills] of [
  ['disabled', false, undefined, []],
  ['disabled', true, { ok: true, text: '已执行' }, ['host-ops']],
  ['removed', false, undefined, []],
  ['removed', true, { ok: false, text: '提请的成员已经被移除' }, []],
] as const) {
  test(`${approved ? 'approval' : 'rejection'} stays in the channel for a ${state} requester`, async () => {
    const t = await approvalHost();
    await t.invoke('skills.switch', { name: 'host-ops', action: 'disable' }, 'Change the default');
    const id = t.pending()[0]!.id;
    const rev = t.card(id).rev;
    if (state === 'disabled') t.members.save({ ...t.ann, enabled: false });
    else t.members.remove(t.ann.id);

    assert.equal((await t.answer(id, approved)).status, 200);
    if (approved) await until(() => !!t.card(id).outcome, 'the approval outcome to be recorded');
    assert.equal(t.card(id).answer!.approved, approved);
    assert.equal(t.card(id).rev, rev + (approved ? 2 : 1));
    assert.deepEqual(t.card(id).outcome, outcome);
    assert.deepEqual(readPluginSettings(t.home, 'skills').disabled ?? [], disabledSkills);
    assert.deepEqual(t.messages.page(t.topic.id).map((one) => one.id), [id]);
    assert.deepEqual(t.a2a.turns(t.topic.id), []);
    assert.deepEqual(t.a2a.unread(t.topic.id), []);
    await t.close();
  });
}

test('a member cannot submit a secret to an approval, and the console can write it directly', async () => {
  const t = await approvalHost();
  const info = await t.tool('host_api_info', { name: 'mcp.save' });
  assert.equal(info.isError, false);
  assert.match(info.text, /要批准.*why/);
  assert.doesNotMatch(info.text, /"env"/);
  const args = { name: 'docs', target: 'https://example.test/mcp', env: 'DOCS_TOKEN=secret-value' };
  const refused = await t.invoke('mcp.save', args, 'Add the service');
  assert.equal(refused.isError, true);
  assert.match(refused.text, /env 是密钥.*控制台/);
  assert.doesNotMatch(refused.text, /secret-value/);
  assert.deepEqual(t.pending(), []);

  assert.equal((await t.post('/api/mcp', args)).status, 200);
  const servers = await runSessionMcp(t.host.runtime, { topicId: t.topic.id, member: t.ann });
  assert.deepEqual(servers.find((server) => server.name === 'docs')?.headers, { DOCS_TOKEN: 'secret-value' });
  assert.equal((await t.post('/api/skills/host-ops/disable')).status, 200);
  assert.deepEqual(readPluginSettings(t.home, 'skills').disabled ?? [], ['host-ops']);
  assert.deepEqual(t.pending(), []);
  await t.close();
});

test('owner inputs belong to one approved step, preserve its caller and cannot replace reviewed arguments', async (test) => {
  const t = await approvalHost();
  test.after(() => t.close());
  const calls: unknown[] = [];
  const entry = t.host.runtime.get('entry');
  const undo = entry.op({
    name: 'host.fill_test', about: 'Accept two texts', http: ['POST', '/api/fill-test'], agent: true,
    input: object({ name: { type: 'string' }, note: object({ text: { type: 'string', title: '说明' } }, ['text']) }, ['name', 'note']),
    run: (args, caller) => { calls.push([args, caller.member?.id, caller.topicId, caller.approved, caller.approvalCard]); },
  });
  test.after(undo);
  const fill = [{ path: '/note/text' }];
  const step = (name: string) => ({ name: 'host.fill_test', args: { name }, fill });
  const ask = async (request: object) => {
    const response = await t.tool('host_invoke', { ...request, why: 'Have the owner supply the missing text' });
    assert.equal(response.isError, false, response.text);
    return t.pending().find((m) => response.text.includes(m.id))!.id;
  };
  const submit = (id: string, body: object) => t.post('/api/cards/' + id + '/answer', { approved: true, rev: 0, ...body });
  const id = await ask({ title: 'Pick a procedure', options: [{ label: 'A', steps: [step('a')] }, { label: 'B', steps: [step('b1'), step('b2')] }] });
  const [a, b1, b2] = t.card(id).items!;
  assert.deepEqual(b1!.inputs, [{ path: '/note/text', label: '说明', required: true, secret: false }]);
  const picked = ['2'];
  const values = { [b1!.id]: { '/note/text': 'first' }, [b2!.id]: { '/note/text': 'second' } };
  for (const inputs of [{}, { ...values, [a!.id]: { '/note/text': 'elsewhere' } }, { ...values, [b1!.id]: { '/note/text': 'first', '/name': 'override' } }]) {
    assert.equal((await submit(id, { picked, inputs })).status, 400);
    assert.deepEqual([t.card(id).state, t.card(id).rev, calls.length], ['pending', 0, 0]);
  }
  assert.equal((await submit(id, { picked, inputs: values, rev: 1 })).status, 409);
  const simultaneous = await Promise.all([submit(id, { picked, inputs: values }), submit(id, { picked, inputs: values })]);
  assert.deepEqual(simultaneous.map((r) => r.status).sort(), [200, 409]);
  await t.receive(id);
  assert.deepEqual(calls, ['b1', 'b2'].map((name, i) => [{ name, note: { text: ['first', 'second'][i] } }, t.ann.id, t.topic.id, 'owner', id]));
  assert.deepEqual(t.card(id).answer?.filled, { [b1!.id]: ['/note/text'], [b2!.id]: ['/note/text'] });
  const rejected = await ask(step('reject'));
  assert.equal((await t.answer(rejected, false)).status, 200);
  await t.receive(rejected);
  const withdrawn = await ask(step('withdraw'));
  assert.equal((await t.invoke('cards.withdraw', { id: withdrawn })).isError, false);
  assert.equal((await submit(withdrawn, { inputs: {} })).status, 409);
  assert.equal(calls.length, 2);
  const invalid = await t.tool('host_invoke', { ...step('reviewed'), fill: [{ path: '/name' }], why: 'fill' });
  assert.equal(invalid.isError, true);
  assert.deepEqual(t.pending(), []);
  const direct = { name: 'direct', note: { text: 'no approval' } };
  assert.equal((await t.invoke('host.fill_test', direct)).isError, false);
  assert.deepEqual(calls.at(-1), [direct, t.ann.id, t.topic.id, undefined, undefined]);
});

test('owner inputs reach their target once and stay out of card revisions, events, traces, logs and receipts on success and failure', async (test) => {
  const t = await approvalHost();
  test.after(() => t.close());
  await t.config.patch('plugin:ops', { trace: true }, { owner: 'ops' });
  const events: string[] = [], received: string[] = [];
  await t.host.runtime.load({ name: 'input-observer', start(ctx) {
    for (const key of ['card.answering', 'card.answered', 'approval.requested', 'approval.settled'] as const) {
      ctx.on(key, (event) => { events.push(JSON.stringify(event)); });
    }
    ctx.on('card.answering', ({ acceptInputs }) => {
      acceptInputs?.(ctx, () => { throw Error('unrelated observer obtained input'); });
    });
    ctx.effect(ctx.get('entry').op({
      name: 'host.fill_secret', about: 'Test a private input', http: ['POST', '/api/fill-secret'], agent: 'approve',
      input: object({ secret: { type: 'string', secret: true }, fail: { type: 'boolean' } }, ['secret']),
      run({ secret, fail }) {
        received.push(secret);
        if (fail) throw Error('bad credential ' + secret);
        return { sensitiveResponse: secret };
      },
    }));
  } });
  for (const name of ['message', 'message.changed', 'turn.stream']) t.watchPush(name, (p) => events.push(JSON.stringify(p)));
  const markers = ['approval-private-success-318', 'approval-private-failure-941'];
  for (const [i, marker] of markers.entries()) {
    const request = await t.tool('host_invoke', { name: 'host.fill_secret', args: { fail: i > 0 }, why: 'Private credential test', fill: [{ path: '/secret' }] });
    assert.equal(request.isError, false, request.text);
    const id = t.pending()[0]!.id, item = t.card(id).items![0]!;
    assert.equal(item.inputs![0]!.secret, true);
    const payload = { rev: 0, approved: true, inputs: { [item.id]: { '/secret': marker } } };
    const member = await t.invoke('cards.answer', { id, ...payload });
    assert.equal(member.isError, true);
    assert.equal(t.card(id).state, 'pending');
    const response = await t.post('/api/cards/' + id + '/answer', payload);
    assert.equal(response.status, 200);
    events.push(await response.text(), JSON.stringify(await t.receive(id)), member.text);
    assert.equal(t.card(id).outcome?.ok, i === 0);
    assert.deepEqual(t.card(id).answer?.filled, { [item.id]: ['/secret'] });
    const direct = await t.invoke('host.fill_secret', { secret: marker }, 'forbidden');
    assert.equal(direct.isError, true);
    events.push(direct.text);
  }
  assert.deepEqual(received, markers);
  await (await fetch(t.host.url + '/api/ops/traces')).text();
  const spans = readFileSync(join(t.home, 'data', 'ops', 'spans.jsonl'), 'utf8');
  assert.match(spans, /host\.fill_secret/);
  events.push(spans);
  events.push(readFileSync(join(t.topic.dir, 'channel.jsonl'), 'utf8'), readFileSync(join(t.home, 'logs', 'host.log'), 'utf8'), JSON.stringify(t.a2a.turns(t.topic.id)));
  for (const marker of markers) assert.ok(!events.some((one) => one.includes(marker)), 'no private value in public records');
});

test('owner inputs use the MCP credential store and optional edits keep the original value', async (test) => {
  const t = await approvalHost();
  test.after(() => t.close());
  const list = async () => runSessionMcp(t.host.runtime, { topicId: t.topic.id, member: t.ann });
  for (const [operation, name] of [['mcp.save', 'global-form'], ['mcp.topic_save', 'topic-form']] as const) {
    const marker = 'fixture-only-' + name;
    for (const required of [true, false]) {
      const args = { name, target: 'https://example.test/' + name, description: required ? 'first' : 'edited' };
      const requested = await t.tool('host_invoke', { name: operation, args, fill: [{ path: '/env', required }], why: 'Configure this test service' });
      assert.equal(requested.isError, false, requested.text);
      const id = t.pending()[0]!.id, item = t.card(id).items![0]!;
      assert.deepEqual([item.inputs?.[0]?.format, item.inputs?.[0]?.secret], ['key-value-lines', true]);
      if (required) {
        const bad = await t.post('/api/cards/' + id + '/answer', { rev: 0, approved: true, inputs: { [item.id]: { '/env': 'invalid-' + marker } } });
        assert.equal(bad.status, 400);
        assert.ok(!(await bad.text()).includes(marker));
        assert.equal(t.card(id).state, 'pending');
      }
      const input = required ? { inputs: { [item.id]: { '/env': 'Authorization=Bearer ' + marker } } } : {};
      const res = await t.post('/api/cards/' + id + '/answer', { approved: true, rev: 0, ...input });
      assert.equal(res.status, 200);
      await t.receive(id);
      assert.equal(t.card(id).outcome?.ok, true);
      assert.deepEqual((await list()).find((s) => s.name === name)?.headers, { Authorization: 'Bearer ' + marker });
      const view = await (await fetch(t.host.url + (operation === 'mcp.save' ? '/api/mcp' : '/api/topics/' + t.topic.id + '/mcp/sources'))).text();
      assert.ok(view.includes('Authorization') && !view.includes(marker));
      assert.ok(!readFileSync(join(t.topic.dir, 'channel.jsonl'), 'utf8').includes(marker));
    }
  }
});

test('members can reload a running plugin directly, and core or stopped plugins are refused', async (ctx) => {
  const t = await approvalHost();
  ctx.after(() => t.close());
  const runtime = t.host.runtime;
  const missing = await t.invoke('host.plugin_reload', {});
  assert.equal(missing.isError, true);
  assert.match(missing.text, /缺少 name/);
  assert.match(missing.text, /插件的名字（host\.plugins 里列的）/);
  assert.match(missing.text, /\/api\/plugins\/:name\/reload/);
  assert.ok(missing.text.indexOf('参数（JSON Schema）') < missing.text.indexOf('核心提交：'), missing.text);
  const reach = new HttpError(403, 'outside', {
    kind: 'topic_reach', op: 'host.plugin_reload', target: { id: 'top_other', title: 'Other' }, needsApproval: true,
  });
  const guided = operationErrorText(new OperationReceiptError(reach, '核心状态'));
  assert.match(guided, /why/);
  assert.match(guided, /post_to_topic/);
  assert.ok(guided.endsWith('\n核心状态'), guided);
  let reads = 0;
  let starts = 0;
  let failure: Error | undefined;
  const plugin: Plugin = {
    name: 'reload-demo',
    start(ctx) {
      starts++;
      ctx.effect(ctx.get('entry').route('GET', '/api/reload-demo', () => ({ starts })));
    },
  };
  await runtime.load(plugin, { source: async () => { reads++; if (failure) throw failure; return plugin; } });
  const args = { name: plugin.name };
  t.host.home.codeCommitClean = false;
  const reloaded = await t.invoke('host.plugin_reload', args);
  assert.equal(reloaded.isError, false);
  const [pluginState, coreState] = reloaded.text.split('\n');
  assert.deepEqual((JSON.parse(pluginState!) as { name: string; state: string }[]).map((one) => [one.name, one.state]), [[plugin.name, 'started']], 'what comes back is that plugin as it is now');
  assert.match(coreState!, new RegExp(`^核心提交：运行中 ${t.host.home.codeCommit}\\+changes；磁盘 [^；]+。$`));
  assert.deepEqual([reads, starts], [1, 2]);
  assert.deepEqual(t.config.get('settings', 'plugins.disabled'), []);
  const undo = runtime.get('entry').route('GET', '/api/keep-during-reload', () => ({ ok: true }));
  const reload = () => t.post('/api/plugins/reload-demo/reload');
  const responses = await Promise.all([reload(), reload()]);
  assert.deepEqual(responses.map((response) => response.status), [200, 200]);
  assert.equal((await fetch(`${t.host.url}/api/keep-during-reload`)).status, 200);
  undo();
  assert.deepEqual([reads, starts], [3, 4]);
  const shared = new DOMException('shared reload failure', 'AbortError');
  Object.freeze(shared);
  failure = shared;
  const failed = await t.invoke('host.plugin_reload', args);
  assert.equal(failed.isError, true);
  assert.match(failed.text, /核心提交：运行中 [^；]+；磁盘 [^；]+。$/);
  assert.equal(shared.message, 'shared reload failure');
  const httpFailure = await reload();
  assert.equal(httpFailure.status, 500);
  const httpText = (await httpFailure.json()).error as string;
  assert.match(httpText, /shared reload failure/);
  assert.match(httpText, /核心提交：运行中/);
  assert.doesNotMatch(httpText, /only a getter/);
  await assert.rejects(runtime.get('entry').invoke('host.plugin_reload', args), (error) => error === shared);
  const frozen = Object.freeze(new Error('frozen plain plugin failure'));
  failure = frozen;
  const frozenHttp = await reload();
  assert.equal(frozenHttp.status, 500);
  assert.match((await frozenHttp.json()).error, /frozen plain plugin failure/);
  await assert.rejects(runtime.get('entry').invoke('host.plugin_reload', args), (error) => error === frozen);
  const core = await t.invoke('host.plugin_reload', { name: 'entry' });
  assert.equal(core.isError, true);
  assert.match(core.text, /core plugin/);
  assert.equal((await t.post('/api/plugins/reload-demo/switch', { action: 'disable' })).status, 200);
  assert.equal((await t.invoke('host.plugin_reload', args)).isError, true);
  assert.deepEqual(t.config.get('settings', 'plugins.disabled'), [plugin.name]);
  assert.deepEqual([reads, starts], [8, 4]);
  assert.deepEqual(t.pending(), []);
});

test('the archive routes require a named topic and use the member’s subtree scope', async () => {
  const t = await approvalHost();
  const child = t.topics.create({ title: '子主题', parentId: t.topic.id });
  const peer = t.topics.create({ title: '平级主题' });
  const entry = t.host.runtime.get('entry');
  const doc = await (await fetch(`${t.host.url}/api/openapi.json`)).json() as {
    paths: Record<string, { post: { operationId: string; 'x-agent': boolean } }>;
  };
  for (const action of ['archive', 'unarchive'] as const) {
    const name = `topics.${action}`;
    const route = doc.paths[`/api/topics/{id}/${action}`]!.post;
    assert.deepEqual([route.operationId, route['x-agent']], [name, true]);
    assert.match((await t.invoke(name, {})).text, /缺少 id/);
    assert.match((await t.invoke(name, { id: peer.id })).text, /超出你的直接操作范围/);
    assert.equal((await t.invoke(name, { id: child.id })).isError, false);
    assert.equal(t.topics.isArchived(child.id), action === 'archive');
    const change = t.topics.log(1)[0]!;
    const notice = t.host.runtime.get('notices').list().find((n) => n.key === `tree:${child.id}`)!;
    assert.ok(notice.text.includes(change.id));
    await assert.rejects(entry.invoke('topics.undo', { id: change.id }, { member: t.ann, topicId: peer.id }), { status: 403 });
  }
  assert.deepEqual(t.pending(), []);
  await t.close();
});

test('trash routes expose listing to members and require approval to restore', async () => {
  const t = await approvalHost();
  const topic = t.topics.create({ parentId: t.topic.id });
  t.topics.remove(topic.id);
  const doc = await (await fetch(`${t.host.url}/api/openapi.json`)).json() as {
    paths: Record<string, Record<string, { operationId: string; 'x-agent'?: true | 'approve' }>>;
  };
  const routes = [
    ['get', '/api/trash', 'trash', true],
    ['get', '/api/trash/{id}/preview', 'trash_preview', undefined],
    ['post', '/api/trash/{id}/restore', 'restore', 'approve'],
    ['delete', '/api/trash/{id}', 'purge', undefined],
    ['post', '/api/trash/empty', 'empty_trash', undefined],
  ] as const;
  for (const [method, path, name, agent] of routes) {
    const op = doc.paths[path]![method]!;
    assert.deepEqual([op.operationId, op['x-agent']], [`topics.${name}`, agent]);
  }
  const rows = await t.invoke('topics.trash', {});
  assert.equal(rows.isError, false);
  assert.equal(JSON.parse(rows.text)[0].id, topic.id);
  for (const name of ['topics.trash_preview', 'topics.purge', 'topics.empty_trash']) {
    const rejected = await t.invoke(name, { id: topic.id });
    assert.equal(rejected.isError, true);
    assert.match(rejected.text, /不给成员/);
  }
  assert.equal((await t.invoke('topics.restore', { id: topic.id })).isError, true);
  assert.equal((await t.invoke('topics.restore', { id: topic.id }, '恢复误删的主题')).isError, false);
  const card = t.pending()[0]!;
  assert.notEqual(topic.deletedAt, null);
  assert.equal((await t.answer(card.id, true)).status, 200);
  await t.receive(card.id);
  assert.equal(t.card(card.id).outcome!.ok, true);
  assert.equal(topic.deletedAt, null);
  await t.close();
});

test('undo uses subtree approval for every change and accounts for deleted and moved descendants', async () => {
  const t = await approvalHost();
  const entry = t.host.runtime.get('entry');
  const caller = { member: t.ann, topicId: t.topic.id };
  const peer = t.topics.create({ title: '别处的主题' });
  const renamed = t.topics.updateWithChange(peer.id, { title: '改名后的主题' }).change!;
  const away = t.topics.create({ parentId: t.topic.id });
  const moved = t.topics.updateWithChange(away.id, { parentId: peer.id }).change!;
  const removed = t.topics.remove(peer.id);
  const archiveRoot = t.topics.create({});
  const archived = t.topics.archive(archiveRoot.id)!;
  const unarchiveRoot = t.topics.create({ parentId: t.topic.id });
  const changedDescendant = t.topics.create({ parentId: unarchiveRoot.id, title: '移到别处的后代' });
  t.topics.archive(unarchiveRoot.id);
  const unarchived = t.topics.unarchive(unarchiveRoot.id)!;
  t.topics.update(changedDescendant.id, { parentId: null });

  for (const change of [renamed, moved, removed, archived, unarchived]) {
    await assert.rejects(entry.invoke('topics.undo', { id: change.id }, caller), { status: 403 });
  }
  assert.equal(t.pending().length, 0);

  const mine = t.topics.create({ parentId: t.topic.id });
  const grandchild = t.topics.create({ parentId: mine.id });
  const inside = t.topics.remove(mine.id);
  assert.equal((await t.invoke('topics.undo', { id: inside.id })).text, '已撤销。');
  assert.equal(grandchild.deletedAt, null);

  assert.equal((await t.invoke('topics.undo', { id: removed.id }, '恢复另一支')).isError, false);
  const card = t.pending()[0]!;
  const undoFields = t.card(card.id).items![0]!.fields!;
  assert.deepEqual(undoFields[1], { label: '目标', value: removed.id });
  assert.match(undoFields.find((field) => field.tone === 'warn')!.value, /改名后的主题.*超出/);
  assert.notEqual(peer.deletedAt, null);
  assert.equal((await t.answer(card.id, true)).status, 200);
  await t.receive(card.id);
  assert.equal(t.card(card.id).outcome!.ok, true);
  assert.equal(peer.deletedAt, null);
  assert.equal(away.deletedAt, null);
  await t.close();
});

test('the inbox subscribes once to member tree changes independently of topic-tools', async () => {
  const t = await approvalHost();
  const child = t.topics.create({ title: 'Draft', parentId: t.topic.id });
  const notices = t.host.runtime.get('notices');
  const notice = () => notices.list().find((item) => item.key === `tree:${child.id}`)!;
  const language = t.host.runtime.get('i18n');
  let writes = 0;
  t.watchPush('notices', () => { writes++; });

  assert.equal((await t.post('/api/plugins/topic-tools/switch', { action: 'disable' })).status, 200);
  assert.equal((await t.invoke('topics.archive', { id: child.id })).isError, false);
  const first = notice();
  assert.deepEqual(first.from, { kind: 'member', id: t.ann.id });
  assert.equal(first.open, `chat-${child.id}`);
  assert.match(first.text, /Ann 归档了主题「t › Draft」/);
  assert.match(language.render(first.i18n, first.text, 'en'), /Ann archived topic "t › Draft"/);
  assert.equal(writes, 1);

  assert.equal((await t.post('/api/plugins/inbox/switch', { action: 'disable' })).status, 200);
  assert.equal((await t.post('/api/plugins/topic-tools/switch', { action: 'enable' })).status, 200);
  assert.equal((await t.invoke('topics.unarchive', { id: child.id })).isError, false);
  assert.equal(t.topics.get(child.id)!.archivedAt, null);
  assert.equal(t.topics.log(1)[0]!.after.archivedAt, null);
  assert.equal((await t.post('/api/plugins/inbox/switch', { action: 'enable' })).status, 200);
  assert.equal((await t.post('/api/plugins/inbox/reload')).status, 200);
  assert.equal(writes, 1);
  assert.deepEqual(notice(), first);

  assert.equal((await t.invoke('topics.remove', { id: child.id })).isError, false);
  assert.equal(writes, 2, 'one write even though keyed replacement could conceal a duplicate subscriber');
  assert.deepEqual([notice().id, notice().open], [first.id, 'trash']);
  assert.ok(notice().text.includes(t.topics.log(1)[0]!.id));
  await t.close();
});

async function pauseMovedCaps(t: T, movedId: string, parentId: string) {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const events: Events['topic.tidied'][] = [];
  await t.host.runtime.load({
    name: 'move-notice-race',
    start(ctx) {
      ctx.on('topic.tidied', (event) => { events.push(event); });
      ctx.use({
        phase: Phase.TOPIC_CAPS,
        async handle({ topicId }) {
          if (topicId === movedId && t.topics.get(movedId)!.parentId === parentId) {
            entered.resolve();
            await resume.promise;
          }
        },
        get: () => ({ title: 'test move notice race' }),
      });
    },
  });
  return { entered: entered.promise, resume: resume.resolve, events };
}

test('tree notices use the operation’s own change number even when a move waits for capability details', async () => {
  const t = await approvalHost();
  const parent = t.topics.create({ title: '目的地', parentId: t.topic.id });
  const moved = t.topics.create({ parentId: t.topic.id });
  const pause = await pauseMovedCaps(t, moved.id, parent.id);
  const moving = t.tool('topic_update', { id: moved.id, parentId: parent.id });
  await pause.entered;
  const move = t.topics.log(1)[0]!;
  const unrelated = t.topics.create({ parentId: t.topic.id });
  assert.equal((await t.invoke('topics.remove', { id: unrelated.id })).isError, false);
  const removal = t.topics.log(1)[0]!;
  pause.resume();
  assert.equal((await moving).isError, false);
  assert.deepEqual(pause.events.map(({ change, ...details }) => ({ id: change.id, ...details })), [
    { id: removal.id }, { id: move.id, gained: [], lost: [] },
  ]);
  const notices = t.host.runtime.get('notices');
  const notice = notices.list().find((one) => one.key === `tree:${moved.id}`)!;
  const undoId = notice.text.match(/chg_\w+/)![0];
  assert.equal(notice.open, `chat-${moved.id}`);
  assert.equal(undoId, move.id);
  assert.equal((await t.invoke('topics.undo', { id: undoId })).isError, false);
  assert.equal(t.topics.get(moved.id)!.parentId, t.topic.id);
  assert.equal(unrelated.deletedAt, removal.after.deletedAt);

  const gone = notices.list().find((one) => one.key === `tree:${unrelated.id}`)!;
  assert.ok(gone.text.includes(removal.id));
  assert.equal(gone.open, 'trash');
  await t.close();
});

test('a delayed move only leaves its tree record when a later deletion of the same topic has published', async () => {
  const t = await approvalHost();
  const parent = t.topics.create({ parentId: t.topic.id });
  const moved = t.topics.create({ parentId: t.topic.id });
  const pause = await pauseMovedCaps(t, moved.id, parent.id);
  const moving = t.tool('topic_update', { id: moved.id, parentId: parent.id });
  await pause.entered;
  const move = t.topics.log(1)[0]!;
  assert.equal((await t.invoke('topics.remove', { id: moved.id })).isError, false);
  const removal = t.topics.log(1)[0]!;
  const notice = () => t.host.runtime.get('notices').list().find((one) => one.key === `tree:${moved.id}`)!;
  const deletionNotice = notice();
  assert.equal(deletionNotice.open, 'trash');
  assert.ok(deletionNotice.text.includes(removal.id));
  pause.resume();
  assert.equal((await moving).isError, false);
  assert.deepEqual(pause.events.map(({ change }) => change.id), [removal.id]);
  assert.deepEqual(t.topics.log(2).map(({ id }) => id), [removal.id, move.id]);
  assert.deepEqual(notice(), deletionNotice);
  const undoId = notice().text.match(/chg_\w+/)![0];
  assert.equal((await t.invoke('topics.undo', { id: undoId })).isError, false);
  assert.deepEqual([moved.deletedAt, moved.parentId], [null, parent.id]);
  assert.equal((await t.invoke('topics.undo', { id: move.id })).isError, false);
  assert.equal(moved.parentId, t.topic.id);
  await t.close();
});

test('changing and removing topics outside the member’s reach require approval', async () => {
  const t = await approvalHost();
  const peer = t.topics.create({ title: '平级主题' });
  const other = t.topics.create({ title: '待删除主题' });
  const descendant = t.topics.create({ title: '待删除子主题', parentId: other.id });
  const child = t.topics.create({ title: '子主题', parentId: t.topic.id });
  const args = { id: peer.id, title: '移动后', parentId: t.topic.id };
  const entry = t.host.runtime.get('entry');
  const caller = { member: t.ann, topicId: t.topic.id };
  const forbidden = await t.invoke('topics.update', args);
  assert.equal(forbidden.isError, true);
  assert.ok(forbidden.text.includes(`「平级主题」（${peer.id}）`));
  assert.match(forbidden.text, /topics\.update.*host_invoke.*why.*post_to_topic/);
  const reachError = {
    status: 403,
    message: `「平级主题」（${peer.id}）超出你的直接操作范围。对它执行 topics.update 要人批准`,
    detail: { kind: 'topic_reach', op: 'topics.update', target: { id: peer.id, title: peer.title }, needsApproval: true },
  };
  await assert.rejects(entry.invoke('topics.update', args, caller), reachError);
  await assert.rejects(entry.invoke('topics.update', args, { ...caller, why: '   ' }), reachError);
  const topicTool = await hostlet(t, t.topic.id, t.ann.id, 'hostlet');
  assert.deepEqual(await topicTool('topic_update', args), forbidden);
  assert.deepEqual(t.pending(), []);

  assert.equal((await topicTool('topic_update', { title: '当前主题' })).isError, false);
  assert.equal(t.topics.get(t.topic.id)!.title, '当前主题');
  assert.equal((await t.invoke('topics.remove', { id: child.id }, 'Remove the child')).isError, false);
  assert.ok(t.topics.get(child.id)!.deletedAt);
  assert.deepEqual(t.pending(), []);

  const move = await t.invoke('topics.update', args, 'Move related work under this topic');
  const [pending] = t.pending();
  const cardId = pending!.id;
  assert.equal(move.isError, false);
  assert.ok(move.text.includes(cardId));
  const moveFields = t.card(cardId).items![0]!.fields!;
  assert.deepEqual(moveFields.slice(0, 2), [
    { label: '理由', value: 'Move related work under this topic' },
    { label: '目标', value: `「平级主题」（${peer.id}）` },
  ]);
  assert.match(moveFields.find((field) => field.tone === 'warn')!.value, /平级主题.*超出/);
  assert.deepEqual([t.topics.get(peer.id)!.title, t.topics.get(peer.id)!.parentId], ['平级主题', null]);
  const notices = t.host.runtime.get('notices');
  assert.ok(!notices.list().some((notice) => notice.key === `tree:${peer.id}`));
  assert.equal((await t.answer(cardId, true)).status, 200);
  await t.receive(cardId);
  assert.equal(t.card(cardId).outcome!.ok, true);
  assert.deepEqual([t.topics.get(peer.id)!.title, t.topics.get(peer.id)!.parentId], ['移动后', t.topic.id]);
  const notice = notices.list().find((one) => one.key === `tree:${peer.id}`)!;
  assert.deepEqual(notice.from, { kind: 'member', id: t.ann.id });
  assert.match(notice.text, /Ann 把主题「移动后」从「顶层」挪到了「当前主题」/);

  const removed = await t.invoke('topics.remove', { id: other.id }, 'Remove the old topic');
  assert.equal(removed.isError, false);
  const removeCard = t.pending()[0]!.id;
  const removeFields = t.card(removeCard).items![0]!.fields!;
  assert.deepEqual(removeFields.map((field) => field.label), ['理由', '目标', '影响', '风险']);
  assert.equal(removeFields[1]!.value, `「待删除主题」（${other.id}）`);
  assert.match(removeFields[2]!.value, /移入垃圾桶.*恢复/);
  assert.equal(removeFields[3]!.tone, 'warn');
  assert.match(removeFields[3]!.value, /子主题[\s\S]*超出/);
  assert.equal(t.topics.get(other.id)!.deletedAt, null);
  assert.equal((await t.answer(removeCard, true)).status, 200);
  await t.receive(removeCard);
  assert.equal(t.card(removeCard).outcome!.ok, true);
  assert.ok(t.topics.get(other.id)!.deletedAt);
  assert.ok(t.topics.get(descendant.id)!.deletedAt);
  assert.match(notices.list().find((one) => one.key === `tree:${other.id}`)!.text, /Ann 删掉了主题「待删除主题」/);

  const outside = t.topics.create({ title: '另一主题' });
  await t.host.runtime.disable('host-api');
  const refused = { id: outside.id, title: 'Still waiting' };
  await assert.rejects(entry.invoke('topics.update', refused, { ...caller, why: 'Rename it' }), {
    status: 403,
    message: `「另一主题」（${outside.id}）不是你所在的主题，也不在它下面，topics.update 你只能对这个范围里的主题做：请人在控制台里做`,
    detail: { kind: 'topic_reach', op: 'topics.update', target: { id: outside.id, title: outside.title }, needsApproval: false },
  });
  assert.match((await topicTool('topic_update', refused)).text, /请人在控制台里做，或用 post_to_topic/);
  assert.equal(t.topics.get(outside.id)!.title, '另一主题');
  assert.deepEqual(t.pending(), []);
  await t.close();
});

test('what is done to a topic a member does to the one it is in: the declaration says which argument that is and how far a member may point it', async () => {
  const t = await testHost(undefined, [demo]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const [top, other] = [t.topics.create({ title: 'top' }), t.topics.create({ title: 'other' })];
  const mine = t.topics.create({ title: 'mine', parentId: top.id });
  const sub = t.topics.create({ title: 'sub', parentId: mine.id });
  const tool = await hostlet(t, mine.id, ann.id);
  const invoke = async (name: string, args: object = {}) => { const said = await tool('host_invoke', { name: `demo.${name}`, args }); return said.isError || !said.text.startsWith('{') ? said.text : (JSON.parse(said.text) as { id: string }).id; };

  // As a member is shown them: the topic is not an argument, or it is one that says how far it goes.
  const input = object({ id: { type: 'string', description: '主题编号' }, note: { type: 'string' } }, ['id']);
  assert.deepEqual(memberInput(input, {}), input);
  assert.deepEqual(memberInput(input, { topic: 'id' }), object({ note: { type: 'string' } }));
  const below = '可直接操作你所在的主题和它下面的主题。范围之外要人批准，用 host_invoke 带 why 提请';
  assert.deepEqual(memberInput(input, { topic: 'id', reach: 'below' }), object({ id: { type: 'string', description: `主题编号；不填就是你所在的主题；${below}` }, note: { type: 'string' } }));
  assert.deepEqual(memberInput(input, { topic: 'id', reach: 'below', named: true }), object({ id: { type: 'string', description: `主题编号；${below}` }, note: { type: 'string' } }, ['id']));
  assert.deepEqual(memberInput(input, { topic: 'id', reach: 'any' }).properties!.id, { type: 'string', description: '主题编号；不填就是你所在的主题' });
  assert.match((await tool('host_api_info', { name: 'demo.here' })).text, /参数（JSON Schema）：\{"type":"object","properties":\{"note":\{"type":"string"\}\},"required":\[\],"additionalProperties":false\}\n控制台调的是：POST \/api\/demo\/topics\/:id\/here\n它也是工具：demo 组的 demo_here，直接调那个就行。$/);

  // Its own topic, and no other: naming one is refused, its own included.
  assert.equal(await invoke('here', { note: 'x' }), `做在 ${mine.id}`);
  for (const id of [other.id, sub.id, mine.id]) assert.match(await invoke('here', { id }), /^demo\.here 做的是你所在的主题，不带 id。.*post_to_topic.*\ndemo\.here — /);
  await assert.rejects(t.host.runtime.get('entry').invoke('demo.here', { id: other.id }, { member: ann, topicId: mine.id }), {
    status: 400, message: 'demo.here 做的是你所在的主题，不带 id',
    detail: { kind: 'topic_own', op: 'demo.here', field: 'id' },
  });
  // Its own or one under it.
  assert.deepEqual([await invoke('below'), await invoke('below', { id: sub.id }), await invoke('below', { id: mine.id })], [mine.id, sub.id, mine.id]);
  for (const [id, title] of [[top.id, 'top'], [other.id, 'other']]) assert.match(await invoke('below', { id }), new RegExp(`「${title}」（${id}）.*host_invoke.*why`));
  assert.equal(await invoke('below', { id: 'top_nope' }), 'top_nope', 'whether there is such a topic is for the operation to say');
  assert.match(await invoke('gone'), /^缺少 id\n/);
  assert.equal(await invoke('gone', { id: sub.id }), sub.id);
  assert.match(await invoke('gone', { id: other.id }), /超出你的直接操作范围/);
  const proposal = await tool('host_invoke', { name: 'demo.below', args: { id: other.id }, why: 'Work in the other topic' });
  assert.equal(proposal.isError, false);
  const [proposed] = t.host.runtime.get('cards').pending({ topicId: mine.id });
  const approval = proposed!.parts[0] as Card;
  assert.equal(approval.title, '执行 demo.below');
  assert.equal(approval.items![0]!.title, undefined);
  assert.deepEqual(approval.items![0]!.fields, [
    { label: '理由', value: 'Work in the other topic' },
    { label: '目标', value: `对象是「other」（${other.id}），超出 Ann 所在主题的直接操作范围` },
  ]);
  // Any, its own when it names none.
  assert.deepEqual([await invoke('any'), await invoke('any', { id: other.id })], [mine.id, other.id]);

  // A person names the topic, in the address; nothing is filled in or held back.
  const post = async (path: string) => { const res = await fetch(`${t.host.url}/api/demo/topics/${path}`, { method: 'POST' }); return [res.status, ((await res.json()) as { id?: string; by?: string })] as const; };
  assert.deepEqual(await post(`${other.id}/here`), [200, { id: other.id, by: 'person' }]);
  assert.deepEqual(await post(`${other.id}/below`), [200, { id: other.id, by: 'person' }]);

  // The one declared as a tool too is a tool of that group: the same name there, arguments as a member is shown them, the same way in.
  const servers = await runSessionMcp(t.host.runtime, { topicId: mine.id, member: ann });
  const { url, headers } = servers.find((s) => s.name === 'demo')!;
  const rpc = async (method: string, params: unknown = {}) => ((await (await fetch(url!, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as { result: any }).result;
  assert.deepEqual((await rpc('tools/list')).tools, [{ name: 'demo_here', description: '对一个主题做的。', inputSchema: object({ note: { type: 'string' } }) }]);
  assert.deepEqual((await rpc('tools/call', { name: 'demo_here', arguments: { note: 'x' } })).content, [{ type: 'text', text: `做在 ${mine.id}` }]);
  const refused = await rpc('tools/call', { name: 'demo_here', arguments: { id: other.id } });
  assert.deepEqual([refused.isError, /不带 id/.test(refused.content[0].text)], [true, true]);
  assert.ok(((await (await fetch(`${t.host.url}/api/tools`)).json()) as { server: string }[]).some((one) => one.server === 'demo'));
  assert.match(readFileSync(join(t.home, 'logs', 'host.log'), 'utf8'), new RegExp(`\\[op\\] demo\\.here by @ann in ${mine.id}: ok`), 'called as a tool, it is counted as the operation it is');
  await t.host.runtime.disable('demo');
  assert.ok(!(await runSessionMcp(t.host.runtime, { topicId: mine.id, member: ann })).some((s) => s.name === 'demo'), 'and it goes with the plugin that declared it');
  await t.close();
});

test('topic creation validates custom ids and publishes the first delivery settings atomically', async (suite) => {
  const t = await testHost();
  suite.after(() => t.close());
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  t.config.set('settings', 'a2a.defaultMember', bob.id);
  const id = 'top_dmann';
  const updates: { members?: string[]; routing?: Topic['routing'] }[] = [];
  t.host.runtime._listen('topic.updated', (payload) => {
    const { topic } = payload as Events['topic.updated'];
    if (topic.id === id) updates.push({ members: topic.members, routing: topic.routing });
  });
  const post = (path: string, input: object) => fetch(`${t.host.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  });
  const create = (input: object) => post('/api/topics', input);
  for (const invalid of ['', 'topic_a', 'top_a_b', 'top_a/../b', 'top_A', 'top_a\n', `top_${'a'.repeat(125)}`]) {
    assert.equal((await create({ id: invalid })).status, 400, JSON.stringify(invalid));
  }
  for (const routing of [{ mode: 'fix' }, { mode: 'fix', target: '@missing' }, { mode: 'other' }, null]) {
    assert.equal((await create({ id, routing })).status, 400);
    assert.equal(t.topics.get(id), undefined);
    assert.equal(existsSync(join(t.home, 'topics', id)), false);
  }
  const generated = await create({ members: [], routing: { mode: 'recent' } });
  assert.equal(generated.status, 200);
  const automatic = await generated.json() as Topic;
  assert.match(automatic.id, /^top_[0-9a-z]+$/);
  assert.equal(automatic.members, undefined);
  assert.equal(automatic.routing, undefined);

  const input = { id, title: 'Chat with Ann', members: ['@ann', ann.id], routing: { mode: 'fix', target: '@ann' } };
  const creation = await Promise.all([create(input), create(input)]);
  assert.deepEqual(creation.map((res) => res.status).sort(), [200, 409]);
  const topic = await creation.find((res) => res.ok)!.json() as Topic;
  const policy = { members: [ann.id], routing: { mode: 'fix', target: ann.id } };
  assert.equal(topic.id, id);
  assert.deepEqual(updates, [policy]);
  const saved = JSON.parse(readFileSync(join(topic.dir, 'topic.json'), 'utf8')) as Topic;
  assert.deepEqual({ members: saved.members, routing: saved.routing }, policy);
  const say = async (content: string) => {
    const response = await post(`/api/topics/${id}/messages`, { content });
    assert.equal(response.status, 200);
    return (await response.json() as { message: Message }).message;
  };
  const sent = await say('!say hello');
  assert.deepEqual(sent.to, [ann.id]);
  const outside = await say(`${mention('bob')} hello`);
  assert.deepEqual(outside.to, []);
  assert.match(outside.note ?? '', /Bob 不在这个主题的成员名单里/);
  await until(() => t.a2a.turns(id).some((turn) => turn.memberId === ann.id && turn.status === 'completed'), 'Ann to answer');
  assert.equal(t.a2a.turns(id).some((turn) => turn.memberId === bob.id), false);

  t.topics.archive(id);
  assert.equal((await create(input)).status, 409);
  t.topics.remove(id);
  const trashed = await create(input);
  assert.equal(trashed.status, 409);
  assert.match((await trashed.json() as { error: string }).error, /已在垃圾桶/);
});

test('the tree of topics is the same operations for the console and for members; a member changes its own topic and those under it, and may put a topic anywhere', async () => {
  const firstSummaries = new Map<string, string>();
  const t = await testHost(undefined, [{
    name: 'first-topic-summary',
    start(ctx) {
      const topics = ctx.get('topics');
      ctx.on('topic.updated', ({ topic }) => {
        if (!firstSummaries.has(topic.id)) firstSummaries.set(topic.id, topics.summary(topic.id));
      });
    },
  }]);
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const json = async (method: string, path: string, body?: unknown) => { const res = await fetch(`${t.host.url}${path}`, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) }); return { status: res.status, body: (await res.json()) as any }; };

  // The console opens a top-level topic from a sentence, and can also create a child of a named topic.
  const initialTree = await t.host.runtime.get('entry').say('topics.list', {}, {});
  const top = (await json('POST', '/api/topics', {})).body;
  assert.deepEqual([top.title, top.parentId], ['新主题', null]);
  assert.equal(readFileSync(join(top.dir, 'summary.md'), 'utf8').trim(), '');
  for (const sub of ['artifacts', 'tmp']) assert.ok(lstatSync(join(top.dir, sub)).isDirectory());
  const a = (await json('POST', '/api/topics', { title: 'a' })).body;
  const b = (await json('POST', '/api/topics', { title: 'b', parentId: a.id, summary: '先做这个' })).body;
  assert.deepEqual([b.parentId, t.topics.summary(b.id)], [a.id, '先做这个']);
  assert.equal(firstSummaries.get(b.id), '先做这个', 'the first notification has the summary supplied by the console');
  assert.equal((await json('POST', '/api/topics', { title: 'x', parentId: 'top_nope' })).status, 400);
  assert.equal((await json('POST', '/api/topics', { title: 'x', color: 'red' })).status, 400, 'what the declaration does not name is refused');
  assert.equal((await json('PATCH', `/api/topics/${b.id}`, { parentId: 'root', tags: ['t'], members: [ann.id], routing: { mode: 'fix', target: ann.id } })).body.parentId, null);
  assert.equal((await json('PATCH', `/api/topics/${b.id}`, { parentId: a.id })).body.parentId, a.id);
  assert.equal((await json('PATCH', `/api/topics/${a.id}`, { parentId: b.id })).body.error, '不能把一个主题放到它自己的下面');
  assert.equal((await json('PATCH', '/api/topics/top_nope', { title: 'x' })).status, 404);
  assert.equal((await json('PUT', `/api/topics/${b.id}/caps`, { id: 'tools:schedule', on: false })).body.caps['tools:schedule'], false);
  assert.deepEqual((await json('PUT', `/api/topics/${b.id}/caps`, { id: 'tools:schedule', on: null })).body.caps, {});
  assert.equal((await json('PUT', `/api/topics/${b.id}/caps`, { id: 'tools:schedule', on: 'no' })).status, 400);
  assert.equal((await json('PUT', `/api/topics/${b.id}/summary`, { text: '' })).status, 200, 'an empty summary is a summary');
  assert.deepEqual((await json('GET', '/api/tree/log?limit=1')).body.map((c: { topicId: string; by: string }) => [c.topicId, c.by]), [[b.id, 'owner']]);

  // A member, in b. Its tools are the same operations: the topic is its own, and a new one goes under it.
  const servers = await runSessionMcp(t.host.runtime, { topicId: b.id, member: ann });
  const call = (server: string) => async (name: string, args: unknown = {}) => {
    const { url, headers } = servers.find((s) => s.name === server)!;
    const { result } = (await (await fetch(url!, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: name === 'tools/list' ? name : 'tools/call', params: { name, arguments: args } }) })).json()) as { result: any };
    return name === 'tools/list' ? result.tools : (result.content[0].text as string);
  };
  const [topicTool, hostTool] = [call('hostlet'), call('hostlet')];
  const invoke = (name: string, args: object = {}) => hostTool('host_invoke', { name: `topics.${name}`, args });
  const listed = (await topicTool('tools/list')) as { name: string; inputSchema: { properties: object; required: string[] } }[];
  const topicTools = listed.filter((one) => one.name.startsWith('topic_') && one.name !== 'topic_read');
  assert.deepEqual(topicTools.map((one) => [one.name, Object.keys(one.inputSchema.properties).join(' '), one.inputSchema.required.join(' ')]), [
    ['topic_tree', 'rootId depth includeArchived', ''], ['topic_create', 'id title parentId refs topicRefs tags summary members routing', ''], ['topic_update', 'id title parentId beforeId afterId tags refs topicRefs members options optionVersions routing visibility view', ''],
    ['topic_about', 'id', ''], ['topic_summary', 'text expectedVersion', 'text'],
  ]);
  assert.equal(await topicTool('topic_tree'), `${initialTree}\n- 新主题（${top.id}）\n- a（${a.id}）\n  - b（${b.id}） #t`);
  assert.match(await topicTool('topic_create', { title: 'c', summary: '第一份摘要' }), /^已开主题「a › b › c」，编号 top_/);
  const c = t.topics.children(b.id)[0]!;
  assert.deepEqual([t.topics.summary(c.id), c.routing, t.topics.log(1)[0]!.by], ['第一份摘要', undefined, ann.id]);
  assert.equal(firstSummaries.get(c.id), '第一份摘要', 'the first notification has the summary supplied by the member');
  assert.match(await topicTool('topic_create', {}), /要给新主题一个标题/);
  assert.equal(await topicTool('topic_create', { title: 'top one', id: 'top_toolone', parentId: 'root', members: ['@ann', ann.id], routing: { mode: 'fix', target: 'topic' } }), '已开主题「top one」，编号 top_toolone。');
  const toolTopic = t.topics.get('top_toolone')!;
  assert.deepEqual([toolTopic.members, toolTopic.routing], [[ann.id], { mode: 'fix', target: 'topic' }]);
  assert.match(await topicTool('topic_create', { title: 'invalid id', id: 'top_bad_id' }), /自定义主题编号/);
  const openapi = await (await fetch(`${t.host.url}/api/openapi.json`)).json() as any;
  const createInput = openapi.paths['/api/topics'].post.requestBody.content['application/json'].schema;
  const toolInput = listed.find(({ name }) => name === 'topic_create')!.inputSchema;
  assert.deepEqual(Object.keys(toolInput.properties), Object.keys(createInput.properties));
  assert.deepEqual(createInput.required, []);
  assert.deepEqual(createInput.properties.id, (toolInput.properties as { id: Schema }).id);
  assert.deepEqual(createInput.properties.routing, (toolInput.properties as { routing: Schema }).routing);
  const bAboutText = await topicTool('topic_about');
  assert.match(bAboutText, new RegExp(`^主题：「a › b」（编号 ${b.id}）`));
  assert.match(bAboutText, new RegExp(`摘要版本：${t.topics.summaryVersion(b.id)}`));
  assert.match(await topicTool('topic_about', { id: a.id }), new RegExp(`^主题：「a」（编号 ${a.id}）`), 'any topic can be read');
  // b's empty summary was explicitly saved by owner above, so ann must pass expectedVersion; omitting returns 409 text with version.
  const missingVer = await topicTool('topic_summary', { text: '做到一半' });
  assert.match(missingVer, new RegExp(`expectedVersion.*${t.topics.summaryVersion(b.id)}`));
  assert.equal(await topicTool('topic_summary', { text: '做到一半', expectedVersion: t.topics.summaryVersion(b.id) }), '摘要已更新。');
  assert.match(await topicTool('topic_summary', { text: '写到别处', id: a.id }), /不带 id/);
  assert.deepEqual([t.topics.summary(b.id), t.topics.summary(a.id)], ['做到一半', '']);

  // Owner overwriting ann's summary without expectedVersion gets 409 with latest text and summaryVersion.
  const softText = '摘'.repeat(1501);
  const conflictRes = await json('PUT', `/api/topics/${b.id}/summary`, { text: softText });
  assert.equal(conflictRes.status, 409);
  assert.equal(conflictRes.body.summary, '做到一半');
  assert.equal(conflictRes.body.summaryVersion, t.topics.summaryVersion(b.id));
  assert.equal(conflictRes.body.i18n?.key, 'host.err.summaryConflict');

  // Soft warning over 1500 chars still saves intact when expectedVersion matches; hard limit rejects with 400 without modifying disk.
  const softRes = await json('PUT', `/api/topics/${b.id}/summary`, { text: softText, expectedVersion: conflictRes.body.summaryVersion });
  assert.equal(softRes.status, 200);
  assert.equal(softRes.body.ok, true);
  assert.equal(softRes.body.summaryVersion, t.topics.summaryVersion(b.id));
  assert.match(softRes.body.warning, /摘要过长.*1501.*1500/);
  assert.equal(t.topics.summary(b.id), softText);
  assert.match(await topicTool('topic_summary', { text: softText, expectedVersion: softRes.body.summaryVersion }), /^摘要已更新。提示：摘要过长/);

  const hardText = '长'.repeat(3001);
  const hardRes = await json('PUT', `/api/topics/${b.id}/summary`, { text: hardText, expectedVersion: t.topics.summaryVersion(b.id) });
  assert.equal(hardRes.status, 400);
  assert.match(hardRes.body.error, /摘要过长.*3001.*3000.*RFC/);
  assert.equal(hardRes.body.i18n?.key, 'host.err.summaryTooLong');
  assert.equal(t.topics.summary(b.id), softText, 'rejected summary leaves existing summary untouched');
  assert.match(await topicTool('topic_summary', { text: hardText }), /摘要过长.*3001.*3000/);

  // Hard limit is configurable via topics.summaryMaxChars and trims surrounding whitespace before counting.
  t.config.set('settings', 'topics.summaryMaxChars', 1000);
  assert.equal((await json('PUT', `/api/topics/${b.id}/summary`, { text: `  ${'稳'.repeat(1000)}  `, expectedVersion: t.topics.summaryVersion(b.id) })).status, 200);
  assert.equal((await json('PUT', `/api/topics/${b.id}/summary`, { text: '稳'.repeat(1001) })).status, 400);
  assert.equal(t.topics.summary(b.id), '稳'.repeat(1000));
  t.config.set('settings', 'topics.summaryMaxChars', 3000);
  assert.equal(await topicTool('topic_summary', { text: '做到一半', expectedVersion: t.topics.summaryVersion(b.id) }), '摘要已更新。');

  // Changing and removing: its own topic and what is under it. Where a topic is put is not limited.
  assert.match(await topicTool('topic_update', { id: a.id, title: 'mine now' }), /「a」（top_\w+）超出你的直接操作范围/);
  assert.match(await topicTool('topic_update', { id: top.id, title: 'renamed by ann', parentId: b.id }), /超出你的直接操作范围/);
  assert.equal(t.topics.get(a.id)!.title, 'a');
  assert.equal(await topicTool('topic_update', { id: c.id, parentId: top.id }), '已改：「新主题 › c」。');
  assert.equal(await topicTool('topic_update', { parentId: 'root' }), '已改：「b」。');
  assert.match(await invoke('remove', { id: c.id }), /超出你的直接操作范围/, 'what it moved out from under itself needs approval');
  // The directories: one that stays keeps what was noted about it.
  assert.equal((await json('POST', `/api/topics/${b.id}/refs`, { path: t.home, note: '数据' })).status, 200);
  const repo = join(t.home, 'repo-x');
  mkdirSync(repo);
  await topicTool('topic_update', { refs: [t.home, repo] });
  assert.deepEqual(t.topics.refsOf(b.id).map(({ path, note }) => [path, note]), [[t.home, '数据'], [repo, undefined]]);
  assert.match(await invoke('ref_remove', { path: repo }), /"refs": \[\s+\{\s+"refId": /);
  assert.match(await invoke('ref_add', { path: 'relative' }), /^要写目录的完整路径$/);
  assert.match(await invoke('cap_set', { id: 'tools:schedule', on: false }), /"tools:schedule": false/);
  assert.match(await invoke('cap_set', { topic: a.id, id: 'tools:schedule', on: false }), /不带 topic/);
  assert.match(await invoke('log', { limit: 1 }), /^chg_\w+ .* Ann 改了「b」：/);
  const made = (await json('POST', '/api/topics', { title: 'under b', parentId: b.id })).body;
  assert.equal(await invoke('remove', { id: made.id }), '已删掉「under b」。');
  assert.equal(await invoke('undo', { id: t.topics.log(1)[0]!.id }), '已撤销。');
  assert.ok(t.topics.list().some((one) => one.id === made.id));
  await t.close();
});

test('member argument aliases resolve to ids through member tools and HTTP', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  t.members.setOwner({ name: 'Lang', handle: 'lang' });
  const topic = t.topics.create({ title: 't' });
  const tool = await hostlet(t, topic.id, ann.id);
  const update = (args: object) => tool('host_invoke', { name: 'topics.update', args });

  const info = (await tool('host_api_info', { name: 'topics.update' })).text;
  assert.match(info, /"items":\{"type":"string","description":"成员 ID 或句柄，例如 @kimi"\}/);
  assert.match(info, /"routing":\{"oneOf":/);
  assert.doesNotMatch(info, /"member":/);
  const fixed = (target: string) => ({ mode: 'fix', target });
  assert.deepEqual(await update({ members: ['@ann', 'pat'], routing: fixed('@lang') }), { text: '已改：「t」。', isError: false });
  assert.deepEqual(t.topics.get(topic.id)!.members, [ann.id, pat.id]);
  assert.deepEqual(t.topics.get(topic.id)!.routing, fixed('owner'));

  const missing = await update({ members: ['@missing'] });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /没有 @missing 这个 @ 名。可以用 @ann、@pat、@lang/);
  assert.deepEqual(t.topics.get(topic.id)!.routing, fixed('owner'));
  assert.match((await tool('host_invoke', { name: 'topics.log', args: { limit: 1 } })).text, /"members":\["@ann","@pat"\],"routing":\{"mode":"fix","target":"@lang"\}\}$/, 'the log of the tree says them by @ name too');
  assert.equal((await update({ members: [ann.id, '@PAT'], routing: fixed(pat.id) })).isError, false);
  assert.deepEqual(t.topics.get(topic.id)!.members, [ann.id, pat.id]);
  assert.deepEqual(t.topics.get(topic.id)!.routing, fixed(pat.id));
  assert.equal((await update({ routing: fixed('topic') })).isError, false);
  assert.deepEqual(t.topics.get(topic.id)!.routing, fixed('topic'), 'the channel itself is not a member reference');

  const res = await fetch(`${t.host.url}/api/topics/${topic.id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ members: ['@pat'], routing: fixed('@pat') }),
  });
  assert.equal(res.status, 200);
  const updated = await res.json() as { members: string[]; routing: unknown };
  assert.deepEqual([updated.members, updated.routing], [[pat.id], fixed(pat.id)]);
  await t.close();
});

test('member JSON spells known ids as @ handles, including the owner, and keeps deleted ids', async () => {
  const t = await testHost();
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const removed = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'echo' });
  t.members.setOwner({ name: 'Lang', handle: 'lang' });
  const topic = t.topics.create({ title: `With ${ann.id}`, routing: { mode: 'fix', target: ann.id } });
  t.topics.update(topic.id, { members: [ann.id, 'owner', removed.id] });
  t.members.remove(removed.id);
  t.say(topic.id, `${mention('ann')} hello`);
  await until(() => t.instances.list().some((one) => one.memberId === ann.id) && t.a2a.live(topic.id).length === 0, 'the echo instance to finish its turn');

  const tool = await hostlet(t, topic.id, ann.id);
  const invoke = async (name: string) => JSON.parse((await tool('host_invoke', { name })).text);
  const get = async (path: string) => (await fetch(`${t.host.url}${path}`)).json();
  const personTopic = await get(`/api/topics/${topic.id}`) as { members: string[]; routing: unknown; summaryVersion: string };
  assert.deepEqual([personTopic.members, personTopic.routing], [[ann.id, 'owner', removed.id], { mode: 'fix', target: ann.id }]);
  assert.equal(personTopic.summaryVersion, t.topics.summaryVersion(topic.id));
  const memberTopic = { ...personTopic, members: ['@ann', '@lang', removed.id], routing: { mode: 'fix', target: '@ann' } };
  assert.deepEqual(await invoke('topics.get'), memberTopic);

  const status = await invoke('host.status');
  assert.equal(status.you.instance.memberId, '@ann');
  const { summaryVersion: _sv, ...memberTopicRow } = memberTopic;
  assert.deepEqual(status.topic, memberTopicRow);
  assert.deepEqual(await get('/api/host/status'), { paths: status.paths, retention: status.retention });
  const instances = await get('/api/instances') as { memberId: string }[];
  assert.deepEqual(instances.map((one) => one.memberId), [ann.id]);
  await t.close();
});

test('skills that ship with the host come with the plugin they explain, are there for every topic, and give way to one of the same name in the data directory', async () => {
  const t = await testHost();
  const pat = t.members.save({ name: 'Pat', handle: 'pat', adapter: 'plain' });
  const topic = t.topics.create({ title: 't' });
  const listed = async () => ((await (await fetch(`${t.host.url}/api/skills`)).json()) as { skills: { name: string; file: string; plugin?: string; hides?: string; enabled: boolean }[] }).skills;
  const at = (name: string) => join(topic.dir, '.plain', 'skills', name);
  const prepare = () => runSessionPrepare(t.host.runtime, { topicId: topic.id, member: pat });

  assert.deepEqual((await listed()).map((s) => [s.name, s.plugin, s.enabled]), [
    ['fts-tree', 'fts-tree', true],
    ['host-ops', 'host-api', true], ['host-self-sense', 'host-api', true], ['hostlet-plugin-dev', 'host-api', true],
    ['model-profile', 'model-profiles', true], ['recovery', 'recovery', true], ['signal-sources', 'signals', true],
    ['skill-ops', 'skills', true], ['topic-tidy', 'topic-tools', true], ['works-ops', 'works', true],
  ]);
  await prepare();
  assert.ok(lstatSync(at('host-ops')).isSymbolicLink() && existsSync(join(at('topic-tidy'), 'SKILL.md')), 'linked into the topic\'s folder like any other');
  assert.ok(lstatSync(at('host-self-sense')).isSymbolicLink());
  assert.ok(lstatSync(at('hostlet-plugin-dev')).isSymbolicLink());
  assert.ok(lstatSync(at('skill-ops')).isSymbolicLink());
  assert.ok(lstatSync(at('works-ops')).isSymbolicLink());

  // This machine's own version of one that ships: the same name in the data directory.
  mkdirSync(join(t.home, 'skills', 'topic-tidy'), { recursive: true });
  writeFileSync(join(t.home, 'skills', 'topic-tidy', 'SKILL.md'), '---\nname: topic-tidy\ndescription: 这台机器自己的\n---\n\n自己的做法\n');
  const mine = (await listed()).find((s) => s.name === 'topic-tidy')!;
  assert.deepEqual([mine.file, mine.plugin, mine.hides], [join(t.home, 'skills', 'topic-tidy', 'SKILL.md'), undefined, '插件「主题工具」自带的']);
  await prepare();
  assert.match(readFileSync(join(at('topic-tidy'), 'SKILL.md'), 'utf8'), /自己的做法/, 'the link now points to the nearer one');

  // The skill that explains a plugin's tools is not there without the plugin.
  await t.host.runtime.disable('host-api');
  assert.deepEqual((await listed()).map((s) => s.name), ['fts-tree', 'model-profile', 'recovery', 'signal-sources', 'skill-ops', 'topic-tidy', 'works-ops']);
  await prepare();
  assert.ok(!lstatSync(at('host-ops'), { throwIfNoEntry: false }), 'and its link is taken away');
  assert.ok(!lstatSync(at('host-self-sense'), { throwIfNoEntry: false }), 'and the self-sense skill link is taken away');
  assert.ok(!lstatSync(at('hostlet-plugin-dev'), { throwIfNoEntry: false }), 'and the plugin dev skill link is taken away');
  writePluginSettings(t.home, 'skills', { disabled: ['topic-tidy'] });
  assert.equal((await listed()).find((s) => s.name === 'topic-tidy')?.enabled, false, 'switched off like any other');
  await t.close();
});
