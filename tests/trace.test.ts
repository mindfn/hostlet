import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { Runtime } from '../src/runtime/runtime.ts';
import { collector, type RecordedSpan } from '../src/plugins/ops/collector.ts';
import { journal } from '../src/plugins/ops/journal.ts';
import { testDirectory, testHost, until } from './helpers.ts';

const json = (body: object) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const traceId = '00000000000000000000000000000012', parent = '0000000000000003';
const header = '00-' + traceId + '-' + parent + '-01';

test('a missing span provider passes through results, promises and errors; concurrent sampled contexts stay separate', async () => {
  const runtime = new Runtime();
  const promise = Promise.resolve(4);
  assert.equal(runtime.span('test', {}, () => promise), promise);
  const error = new Error('failed');
  assert.throws(() => runtime.span('test', {}, () => { throw error; }), e => e === error);
  const recorded: RecordedSpan[] = [];
  const provider = collector(s => recorded.push(s)).span;
  await runtime.load({ name: 'probe', start(ctx) { ctx.provide('spans', provider); } });
  const gate = Promise.withResolvers<void>();
  const first = runtime.span('first', {}, async () => {
    await gate.promise;
    assert.throws(() => runtime.span('failed', {}, () => { throw error; }), e => e === error);
    return runtime.span('one', {}, () => 7);
  }, header);
  const second = runtime.span('second', {}, async () => {
    await Promise.resolve();
    return runtime.span('two', {}, () => 8);
  }, '00-' + 'c'.repeat(32) + '-' + parent + '-01');
  assert.equal(await second, 8);
  gate.resolve();
  assert.equal(await first, 7);
  const get = (name: string) => recorded.find(s => s.name === name)!;
  assert.equal(get('first').parentSpanId, parent);
  assert.equal(get('failed').failed, true);
  for (const [child, root] of [['one', 'first'], ['two', 'second'], ['failed', 'first']]) {
    assert.equal(get(child!).parentSpanId, get(root!).spanId);
    assert.equal(get(child!).traceId, get(root!).traceId);
  }
  runtime.span('unsampled', {}, () => runtime.span('child', {}, () => 1), header.slice(0, -2) + '00');
  assert.ok(!recorded.some(s => ['unsampled', 'child'].includes(s.name)));
  runtime.span('invalid', {}, () => 1, '00-' + '0'.repeat(32) + '-' + parent + '-01');
  assert.ok(!get('invalid').parentSpanId && get('invalid').traceId !== '0'.repeat(32));
  await runtime.disable('probe');
  assert.equal(runtime.span('after', {}, () => promise), promise);
});

test('async dispatch spans record only their synchronous segment and rejections keep it', async () => {
  const recorded: RecordedSpan[] = [];
  const { span } = collector((s) => recorded.push(s));
  const gate = Promise.withResolvers<void>();
  const asyncAttributes = Object.freeze({ event: 'probe', plugin: 'probe', listener: 'async' });
  const syncAttributes = Object.freeze({ event: 'probe', plugin: 'probe', listener: 'sync' });
  const pending = span('root', {}, () => {
    const dispatched = span('event.dispatch', asyncAttributes, () => gate.promise);
    span('event.dispatch', syncAttributes, () => undefined);
    gate.resolve();
    return dispatched;
  });
  await pending;
  const event = recorded.find((s) => s.name === 'event.dispatch' && s.attributes.listener === 'async')!;
  const sibling = recorded.find((s) => s.name === 'event.dispatch' && s.attributes.listener === 'sync')!;
  const syncMs = event.attributes.syncMs;
  assert.equal(typeof syncMs, 'number');
  assert.ok(syncMs as number <= sibling.start - event.start);
  assert.ok(event.duration >= sibling.start - event.start);
  assert.deepEqual(asyncAttributes, { event: 'probe', plugin: 'probe', listener: 'async' });
  assert.deepEqual(syncAttributes, { event: 'probe', plugin: 'probe', listener: 'sync' });
  assert.equal('syncMs' in sibling.attributes, false);

  const hookAttributes = Object.freeze({ hook: 'probe', plugin: 'probe' });
  const rejection = Promise.withResolvers<never>();
  const error = new Error('hook failed');
  const hook = span('hook.dispatch', hookAttributes, () => rejection.promise);
  const failed = assert.rejects(hook, (thrown) => thrown === error);
  rejection.reject(error);
  await failed;
  const hookSpan = recorded.find((s) => s.name === 'hook.dispatch')!;
  assert.equal(hookSpan.failed, true);
  assert.equal(typeof hookSpan.attributes.syncMs, 'number');
  assert.deepEqual(hookAttributes, { hook: 'probe', plugin: 'probe' });
});

test('ops tracing starts without a plugin reload, joins host and browser spans, and persists its switch', async () => {
  const home = testDirectory('trace-home-');
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ 'plugins.disabled': ['plans'] }));
  const host = await testHost(home);
  const { url, runtime } = host.host;
  const invoke = runtime.get('entry').invoke;
  assert.equal(host.config.get('plugin:ops', 'trace'), false);
  assert.equal((await fetch(url + '/api/ops/traces')).status, 200, 'the retained-history reader is present while collection is off');
  const beforeId = '00000000000000000000000000000099';
  assert.equal((await fetch(url + '/api/members', { headers: { traceparent: '00-' + beforeId + '-' + parent + '-01' } })).status, 200);
  await invoke('host.config_set', { scope: 'plugin:ops', updates: { trace: true } });
  const member = host.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = host.topics.create({ title: 'trace test', routing: { mode: 'fix', target: member.id } });
  const route = '/api/topics/' + topic.id + '/messages';
  const body = json({ content: 'turn test content' });
  assert.equal((await fetch(url + route, { ...body, headers: { ...body.headers, traceparent: header } })).status, 200);
  await until(() => !!host.messages.page(topic.id).find(m => m.from.id === member.id && m.status === 'completed'), 'echo turn to finish');
  const browser = { traceId, spanId: parent, name: 'http.client', attributes: { method: 'POST' }, start: Date.now(), duration: 3 };
  assert.equal((await fetch(url + '/api/ops/traces', json({ spans: [browser] }))).status, 200);
  assert.equal((await fetch(url + '/api/ops/traces', json({ spans: [browser, { ...browser, spanId: 'invalid' }] }))).status, 400);
  const spans = await (await fetch(url + '/api/ops/traces/' + traceId)).json() as RecordedSpan[];
  const server = spans.find(s => s.name === 'http.server' && s.parentSpanId === parent)!;
  assert.equal(server.attributes.route, '/api/topics/:id/messages');
  const op = spans.find(s => s.attributes.operation === 'channel.send')!;
  assert.equal(op.parentSpanId, server.spanId);
  assert.ok(spans.some(s => s.name === 'sqlite.transaction' && s.parentSpanId === op.spanId));
  assert.equal(spans.filter(s => s.source === 'browser').length, 1);
  assert.ok(!JSON.stringify(spans).includes('turn test content'));
  assert.equal((await fetch(url + '/api/ops/traces/' + beforeId)).status, 200);
  assert.deepEqual(await (await fetch(url + '/api/ops/traces/' + beforeId)).json(), [], 'a request before enabling is not traced');
  const siblingId = '0000000000000004';
  await fetch(url + route + '?view=floors', { headers: { traceparent: '00-' + traceId + '-' + siblingId + '-01' } });
  const requests = await invoke('ops.traces', { kind: 'request' }) as { traceId: string; root: string }[];
  assert.equal(requests.filter(r => r.traceId === traceId).length, 2);
  const request = await invoke('ops.trace', { id: traceId, root: parent }) as RecordedSpan[];
  assert.ok(request.some(s => s.spanId === server.spanId));
  assert.equal(request.filter(s => s.name === 'http.server').length, 1, 'selecting a request excludes its siblings in the same trace');
  const other = requests.find(r => r.traceId === traceId && r.root !== parent)!;
  const page = await invoke('ops.trace', { id: traceId, root: other.root }) as RecordedSpan[];
  assert.ok(page.some(s => s.name === 'sqlite.read' && s.attributes.query === 'messages.page'));
  assert.ok(!page.some(s => s.spanId === server.spanId));
  const records = (await invoke('ops.traces', { kind: 'all' })) as { traceId: string }[];
  const all = (await Promise.all(records.map(async ({ traceId }) => await invoke('ops.trace', { id: traceId }) as RecordedSpan[]))).flat();
  const run = all.find(s => s.name === 'turn.run' && s.attributes.topicId === topic.id)!;
  assert.equal(run.attributes.outcome, 'completed');
  assert.equal(all.filter(s => s.name === 'turn.first_text' && s.parentSpanId === run.spanId).length, 1);
  assert.ok(!all.some(s => String(s.attributes.route).startsWith('/api/ops/traces') || String(s.attributes.operation).startsWith('ops.trace')));
  await host.close(true);

  const again = await testHost(home);
  assert.equal(again.config.get('plugin:ops', 'trace'), true, 'the setting survives restart');
  assert.equal((await fetch(again.host.url + '/api/ops/traces/' + traceId)).status, 200);
  await again.host.runtime.get('entry').invoke('host.config_set', { scope: 'plugin:ops', updates: { trace: false } });
  const offId = '00000000000000000000000000000098';
  assert.equal((await fetch(again.host.url + '/api/members', { headers: { traceparent: '00-' + offId + '-' + parent + '-01' } })).status, 200);
  assert.deepEqual(await (await fetch(again.host.url + '/api/ops/traces/' + offId)).json(), [], 'disabling stops new spans without deleting history');
  assert.ok((await fetch(again.host.url + '/api/ops/traces/' + traceId)).ok);
  await again.close(true);
  const off = await testHost(home);
  assert.equal(off.config.get('plugin:ops', 'trace'), false);
  assert.deepEqual(off.config.get('settings', 'plugins.disabled'), ['plans']);
  await off.close();
});

test('request traces include global routes, keep the recent limit and retain individual details', async (test) => {
  const t = await testHost();
  test.after(() => t.close());
  const { url, runtime } = t.host;
  const invoke = runtime.get('entry').invoke;
  await invoke('host.config_set', { scope: 'plugin:ops', updates: { trace: true } });
  const topic = t.topics.create({ title: 'Current' });
  const paths = ['/api/topics/' + topic.id + '/state', '/api/members'];
  for (const path of paths) {
    const response = await fetch(url + path, { headers: { traceparent: header } });
    assert.equal(response.status, 200);
    await response.json();
  }
  const requestList = async () => {
    const response = await fetch(url + '/api/ops/traces?kind=request');
    assert.equal(response.status, 200);
    return response.json() as Promise<{ traceId: string; root: string; attributes: { route: string } }[]>;
  };
  const records = (await requestList()).filter(record => record.traceId === traceId);
  assert.deepEqual(new Set(records.map(record => record.attributes.route)), new Set(['/api/topics/:id/state', '/api/members']));
  const state = records.find(record => record.attributes.route === '/api/topics/:id/state')!;
  const detail = await invoke('ops.trace', { id: traceId, root: state.root }) as RecordedSpan[];
  const operation = detail.find(span => span.name === 'entry.invoke');
  assert.deepEqual(operation?.attributes, { operation: 'channel.state' });
  assert.equal(operation?.parentSpanId, state.root);

  for (let i = 0; i < 101; i++) await (await fetch(url + '/api/members')).json();
  const recent = await requestList();
  assert.equal(recent.length, 100);
  assert.ok(recent.every(record => record.traceId !== traceId));
});

test('JSONL rotation bounds storage, repairs a partial tail, and OTLP/HTTP receives nanoseconds and typed attributes', async () => {
  const dir = testDirectory('trace-journal-');
  const span: RecordedSpan = { name: 'http.server', source: 'host', traceId, spanId: parent, attributes: { method: 'GET', status: 200 }, start: 1770000000000.5, duration: 0.75 };
  const local = journal(dir);
  for (let i = 0; i < 13000; i++) local.record({ ...span, attributes: { index: i, label: 's'.repeat(100) } });
  await local.close();
  for (const file of ['spans.jsonl', 'spans.1.jsonl']) assert.ok(statSync(join(dir, file)).size <= 1024 * 1024);
  appendFileSync(join(dir, 'spans.jsonl'), '{"partial');
  const received = Promise.withResolvers<any>();
  const receiver = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/traces');
    assert.equal(req.headers['content-type'], 'application/json');
    const chunks: Buffer[] = [];
    for await (const b of req) chunks.push(b);
    received.resolve(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200).end('{}');
  });
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
  try {
    const port = (receiver.address() as { port: number }).port;
    let endpoint: string | undefined;
    const reopened = journal(dir, () => endpoint);
    const rows = reopened.read();
    assert.ok(rows.length < 13000 && Number(rows[0]!.attributes.index) > 0);
    assert.equal(rows.at(-1)!.attributes.index, 12999);
    endpoint = 'http://127.0.0.1:' + port + '/v1/traces';
    reopened.record(span);
    await reopened.close();
    const resource = (await received.promise).resourceSpans[0];
    assert.equal(resource.resource.attributes[0].value.stringValue, 'hostlet.host');
    const wire = resource.scopeSpans[0].spans[0];
    assert.equal(wire.traceId, traceId);
    assert.deepEqual([wire.startTimeUnixNano, wire.endTimeUnixNano], ['1770000000000500000', '1770000000001250000']);
    assert.deepEqual(wire.attributes[1], { key: 'status', value: { doubleValue: 200 } });
    assert.ok(!readFileSync(join(dir, 'spans.jsonl'), 'utf8').includes('partial'));
  } finally { receiver.close(); }
});
