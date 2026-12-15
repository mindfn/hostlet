import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { sampleStore } from '../src/plugins/ops/samples.ts';
import { testDirectory, testHost } from './helpers.ts';

test('observation windows split ties by id and use preceding successful observations of the same series', () => {
  const dir = testDirectory('metrics-window-'), now = Date.now(), day = 86_400_000;
  const store = sampleStore(dir);
  try {
    for (let i = 1; i <= 110; i++) store.add({ kind: 'http', key: 'GET /items', workload: 'local', at: now, ms: i, status: 200 });
    for (let i = 1; i <= 30; i++) store.add({ kind: 'http', key: 'GET /items', workload: 'local', at: now - 3 * day, ms: i, status: i > 20 ? 500 : 200 });
    store.add({ kind: 'http', key: 'GET /remote', workload: 'external', at: now - 1.5 * day, ms: 1400, status: 200 });
    store.add({ kind: 'container', key: 'chat / nav', workload: 'browser', at: now, ms: 1, redrawn: true });
    const last = store.summary('http','100',now);
    assert.equal(last.count,100);
    assert.equal(last.groups[0]!.p95,105);
    assert.equal(last.groups[0]!.p99,109);
    assert.equal(last.groups[0]!.reference.count,10);
    assert.equal(last.groups[0]!.reference.high,null);
    assert.deepEqual(last.groups[0]!.slow.map(s=>s.ms),[110,109,108,107,106]);
    assert.equal(store.summary('http','1000',now).count,141);
    assert.equal(store.summary('http','1h',now).count,110);
    const two = store.summary('http','2d',now);
    assert.deepEqual(two.groups.map(g=>g.key),['GET /remote','GET /items']);
    assert.deepEqual(two.groups[1]!.reference,{ count:20, low:10, high:19 });
    assert.equal(store.summary('container','100',now).groups[0]!.redraws,1);
  } finally { store.close(); }
  const reopened = sampleStore(dir);
  try { assert.equal(reopened.summary('http','2d',now).count,111); } finally { reopened.close(); }
});

test('metrics are off by default, start without reloading, and retain history when collection stops', async t => {
  const h = await testHost();
  t.after(() => h.close());
  const { url, runtime } = h.host, invoke = runtime.get('entry').invoke;
  const post = (data: unknown) => ({method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});
  const settings = async (updates: object) => {
    const response = await fetch(url + '/api/config', { ...post({ scope: 'plugin:ops', updates }), method: 'PUT' });
    return { status: response.status, body: await response.json() };
  };
  const readSettings = async () => {
    const projected = await invoke('host.config', { scope: 'plugin:ops' }) as { groups: { fields: { key: string; value: unknown }[] }[] };
    return Object.fromEntries(projected.groups[0]!.fields
      .filter(({ key }) => ['metrics', 'trace', 'otlpEndpoint'].includes(key))
      .map((field) => [field.key, field.value]));
  };
  const summary = async () => (await fetch(url + '/api/ops/metrics?kind=http&window=100')).json();
  assert.deepEqual(await readSettings(), { metrics: false, trace: false, otlpEndpoint: null });
  assert.deepEqual((await invoke('host.plugins', {}) as { name: string }[]).filter(p => ['metrics','trace','usage'].includes(p.name)), []);
  assert.equal((await summary()).collecting,false);
  assert.equal(existsSync(join(h.home, 'data/ops/observations.sqlite')),false);
  const member = h.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = h.topics.create({title:'metrics'});
  const asked = await invoke('host.config_set', { scope: 'plugin:ops', updates: { metrics: true } }, { member, topicId: topic.id, why: 'Measure a slow page' });
  assert.match(String(asked), /已提请审批/);
  assert.deepEqual(await readSettings(), { metrics: false, trace: false, otlpEndpoint: null }, 'a member cannot change collection settings before approval');
  assert.equal((await settings({ metrics: false, trace: false })).status, 200, 'the owner console can write settings');
  assert.equal((await settings({ metrics: true, trace: true, otlpEndpoint: 'not a url' })).status, 400);
  assert.deepEqual(await readSettings(), { metrics: false, trace: false, otlpEndpoint: null }, 'a rejected update leaves memory unchanged');
  assert.deepEqual(JSON.parse(readFileSync(join(h.home, 'plugins/ops/settings.json'), 'utf8')), { metrics: false, trace: false }, 'a rejected update leaves disk unchanged');
  assert.equal((await settings({ otlpEndpoint: 'not a url' })).status, 400);
  const samples = url + '/api/ops/metrics';
  const route = url + '/api/topics/' + topic.id + '/messages';
  assert.equal((await fetch(route)).status,200);
  assert.equal((await summary()).count,0,'a request before enabling is not measured');
  assert.equal((await fetch(samples,post({samples:[{kind:'page',key:'chat',at:Date.now(),ms:12,redrawn:true}]}))).status,200,'dropped input is accepted');
  assert.equal((await summary()).count,0);

  const enabled = await settings({ metrics: true });
  assert.equal(enabled.status,200);
  assert.equal((await readSettings()).metrics,true);
  assert.equal((await fetch(route)).status,200);
  assert.equal((await fetch(samples,post({samples:[{kind:'http',key:'made up',at:Date.now(),ms:20,redrawn:false}]}))).status,400);
  assert.equal((await fetch(samples,post({samples:[{kind:'page',key:'chat',at:Date.now(),ms:12,redrawn:true}],dropped:2}))).status,200);
  const topicSummary = () => fetch(url + '/api/ops/metrics?kind=topic&window=100').then(response => response.json());
  const topicSample = { kind: 'topic', key: 'topic.open', at: Date.now(), ms: 375, redrawn: false };
  assert.equal((await fetch(samples, post({ samples: [topicSample] }))).status, 200);
  const topicMetrics = await topicSummary();
  assert.equal(topicMetrics.count, 1);
  const [opening] = topicMetrics.groups;
  assert.deepEqual([opening.key, opening.workload, opening.count, opening.p95, opening.p99, opening.slow[0].ms],
    ['topic.open', 'browser', 1, 375, 375, 375]);
  const active = await summary();
  assert.equal(active.groups.find((g: any)=>g.key==='GET /api/topics/:id/messages').workload,'local');
  assert.equal(active.groups.some((g: any)=>g.key.includes('/api/ops/metrics')),false);
  assert.equal(active.dropped,2);
  assert.equal(active.count,1,'only requests made after enabling are measured');

  await invoke('host.config_set', { scope: 'plugin:ops', updates: { trace: true } });
  const traceId='abcdef0123456789abcdef0123456789', root='abab010101010101';
  await fetch(route,{headers:{traceparent:'00-'+traceId+'-'+root+'-01'}});
  assert.ok((await summary()).groups.flatMap((g:any)=>g.slow).some((s:any)=>s.trace===traceId+'/'+root));
  await invoke('host.config_set', { scope: 'plugin:ops', updates: { metrics: false } });
  const off=await summary();
  assert.equal(off.collecting,false);
  await fetch(route);
  assert.equal((await summary()).count,off.count,'disabling stops new observations but keeps saved samples readable');
  assert.equal((await fetch(samples,post({samples:[topicSample]}))).status,200);
  assert.equal((await topicSummary()).count, 1);
  assert.ok((await fetch(url + '/api/ops/traces/'+traceId)).ok);
});
