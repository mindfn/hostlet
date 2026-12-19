import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Plugin } from '../src/runtime/runtime.ts';
import { echoAdapter } from './fixtures/echo-adapter.ts';
import { testHost } from './helpers.ts';

type T = Awaited<ReturnType<typeof testHost>>;

const quotaCalls = { count: 0 };
const quotaAdapter = {
  ...echoAdapter,
  title: '带额度的回声',
  command: 'quota-echo --serve',
  quota: async () => {
    quotaCalls.count++;
    return [{ label: '5 小时', usedPercent: 95 }, { label: '7 天', usedPercent: 20 }];
  },
};
const quotaAdapterPlugin: Plugin = {
  name: 'adapter-quota-echo',
  start(ctx) { ctx.implement('adapter', { name: 'quota-echo', adapter: quotaAdapter }); },
};

async function hostletTool(t: T, topicId: string, memberId: string) {
  const member = t.members.get(memberId)!;
  const servers = (await t.host.runtime.serial('session.mcp', { topicId, member })).flat();
  const { url, headers } = servers.find((server) => server.name === 'hostlet')!;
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

const get = async (t: T, path: string) => {
  const res = await fetch(`${t.host.url}${path}`);
  return { status: res.status, body: (await res.json()) as any };
};

test('read-only queries take light filters: topic tree, config and tools', async (t) => {
  const host = await testHost();
  t.after(() => host.close());

  const root = host.topics.create({ title: 'root' });
  const child = host.topics.create({ title: 'child', parentId: root.id });
  const grand = host.topics.create({ title: 'grand', parentId: child.id });
  host.topics.create({ title: 'sibling' });
  const archived = host.topics.create({ title: 'archived child', parentId: root.id });
  host.topics.archive(archived.id);

  const ids = async (query: string) =>
    (await get(host, `/api/topics${query}`)).body.map((topic: { id: string }) => topic.id).sort();
  assert.deepEqual(await ids(`?rootId=${root.id}`), [root.id, child.id, grand.id, archived.id].sort());
  assert.deepEqual(await ids(`?rootId=${root.id}&depth=0`), [root.id]);
  assert.deepEqual(await ids(`?rootId=${root.id}&depth=1`), [root.id, child.id, archived.id].sort());
  assert.deepEqual(await ids(`?rootId=${root.id}&includeArchived=false`), [root.id, child.id, grand.id].sort());
  assert.equal((await get(host, '/api/topics?rootId=top_missing')).status, 404);

  const config = async (query: string) => (await get(host, `/api/config${query}`)).body.groups;
  const oneKey = await config('?scope=settings&key=owner.name');
  assert.deepEqual(oneKey.flatMap((group: { fields: { key: string }[] }) => group.fields.map((field) => field.key)), ['owner.name']);
  const prefix = await config('?scope=settings&prefix=owner.');
  assert.deepEqual(prefix.flatMap((group: { fields: { key: string }[] }) => group.fields.map((field) => field.key)).sort(), ['owner.handle', 'owner.name']);
  assert.deepEqual(await config('?scope=settings&key=missing.key'), []);

  const tools = await get(host, '/api/tools?server=hostlet');
  assert.equal(tools.status, 200);
  assert.deepEqual(tools.body.map((group: { server: string }) => group.server), ['hostlet']);
  assert.equal((await get(host, '/api/tools?server=missing')).status, 404);

  const ann = host.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const workspace = host.topics.create({ title: 'workspace' });
  const tool = await hostletTool(host, workspace.id, ann.id);
  const subtree = await tool('topic_tree', { rootId: root.id });
  assert.match(subtree.text, new RegExp(`^- root（${root.id}）$`, 'm'), 'the anchor topic itself is in the text');
  assert.match(subtree.text, new RegExp(`^  - child（${child.id}）$`, 'm'));
  assert.match(subtree.text, new RegExp(`^    - grand（${grand.id}）$`, 'm'));
  assert.match(subtree.text, new RegExp(`^- root › archived child（${archived.id}）$`, 'm'));
  const shallow = await tool('topic_tree', { rootId: root.id, depth: 0 });
  assert.match(shallow.text, new RegExp(`^- root（${root.id}）$`, 'm'), 'depth 0 lists the anchor itself');
  assert.doesNotMatch(shallow.text, /child|grand/);
  const withoutArchived = await tool('topic_tree', { rootId: root.id, includeArchived: false });
  assert.doesNotMatch(withoutArchived.text, /archived child/);
});

test('host_apis annotates required fields and host_invoke replays the schema on bad arguments', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  const ann = host.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const topic = host.topics.create({ title: 'Ann works here' });
  const tool = await hostletTool(host, topic.id, ann.id);

  const members = await tool('host_apis', { group: 'members' });
  assert.match(members.text, /members\.save（要批准）.*必填：id 或 \[name、adapter\]/);

  const bad = await tool('host_invoke', { name: 'members.save', args: { name: 'NoAdapter' }, why: '试一下缺适配器' });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /缺少 id，或同时提供 name、adapter/);
  assert.match(bad.text, /参数（JSON Schema）：/);

  assert.deepEqual(host.host.runtime.get('cards').pending({ topicId: topic.id }), [], 'a card is only sent after the arguments pass the same check the run does');
});

test('topic_read can read another topic read-only and refuses a floor from a different topic', async (t) => {
  const host = await testHost();
  t.after(() => host.close());
  const ann = host.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const here = host.topics.create({ title: 'here' });
  const elsewhere = host.topics.create({ title: 'elsewhere' });
  const sent = host.say(elsewhere.id, '内容来自另一个主题');
  const tool = await hostletTool(host, here.id, ann.id);

  const read = await tool('topic_read', { topicId: elsewhere.id });
  assert.equal(read.isError, false, read.text);
  assert.match(read.text, /内容来自另一个主题/);

  const wrongFloor = await tool('topic_read', { thread: sent.message.id });
  assert.equal(wrongFloor.isError, true);
  assert.match(wrongFloor.text, /这个主题里没有 .* 这一楼/);

  const ownFloor = await tool('topic_read', { topicId: elsewhere.id, thread: sent.message.id });
  assert.equal(ownFloor.isError, false, ownFloor.text);
  assert.match(ownFloor.text, /内容来自另一个主题/);
});

test('members.list(includeQuota) returns enabled and the cached quota snapshot without a global busy flag', async (t) => {
  const host = await testHost(undefined, [quotaAdapterPlugin]);
  t.after(() => host.close());

  // Two members on one local client login share one account; both must see its quota.
  const a = host.members.save({ name: 'Quota A', handle: 'quota-a', adapter: 'quota-echo' });
  host.members.save({ name: 'Quota B', handle: 'quota-b', adapter: 'quota-echo' });
  host.members.save({ name: 'Off', handle: 'off', adapter: 'echo', enabled: false });

  await host.host.runtime.get('entry').invoke('members.adapter_quota', { name: 'quota-echo', member: a.id });
  const afterProbe = quotaCalls.count;
  assert.ok(afterProbe > 0, 'the direct query populated the snapshot');

  const listed = await get(host, '/api/members?includeQuota=true');
  assert.equal(listed.status, 200);
  for (const handle of ['quota-a', 'quota-b']) {
    const member = listed.body.find((one: { handle: string }) => one.handle === handle);
    assert.equal(member.enabled, true, handle);
    assert.equal('busy' in member, false, handle);
    assert.equal(member.quota.status, 'low', handle);
    assert.equal(member.quota.windows.find((window: { label: string }) => window.label === '5 小时').usedPercent, 95, handle);
    assert.ok(member.quota.windows.every((window: { observedAt: number | null }) => typeof window.observedAt === 'number'), handle);
  }
  const off = listed.body.find((member: { handle: string }) => member.handle === 'off');
  assert.equal(off.enabled, false);
  assert.equal('busy' in off, false);
  assert.equal(off.quota.status, 'unknown');
  assert.equal(quotaCalls.count, afterProbe, 'reading the summary never pulls the adapters again');

  const topic = host.topics.create({ title: 'Quota summary' });
  const tool = await hostletTool(host, topic.id, a.id);
  const said = await tool('host_invoke', { name: 'members.list', args: { includeQuota: true } });
  assert.equal(said.isError, false, said.text);
  assert.match(said.text, /@quota-a（Quota A）· quota-echo · 5 小时 95%/);
  assert.doesNotMatch(said.text, / · [忙闲](?:$| ·)/);

  const plain = await get(host, '/api/members');
  const plainA = plain.body.find((member: { handle: string }) => member.handle === 'quota-a');
  assert.equal(plainA.quota, undefined);
  assert.equal('busy' in plainA, false);

  const disabled = await fetch(`${host.host.url}/api/plugins/keys/switch`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'disable' }),
  });
  assert.equal(disabled.status, 200, await disabled.clone().text());
  const fallback = await get(host, '/api/members?includeQuota=true');
  assert.equal(fallback.body.find((member: { handle: string }) => member.handle === 'quota-a').quota.status, 'unknown', 'no quota provider falls back cleanly');
});
