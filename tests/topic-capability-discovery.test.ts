import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { object, Phase } from 'hostlet/sdk';
import { runSessionMcp, testDirectory, testHost, topicContext } from './helpers.ts';

type Cap = {
  id: string;
  title: string;
  default: boolean;
  on: boolean;
  own: boolean | null;
  labels?: string[];
  installed?: boolean;
  blockedByPlugin?: boolean;
  enable?: { op: string; args: Record<string, unknown> };
};

test('topic capability declarations drive default-off discovery, inheritance and enable hints', async (t) => {
  const lab = await testHost();
  t.after(() => lab.close());
  await lab.host.runtime.unload('turn-budget');
  lab.config.set('settings', 'plugins.registries', []);
  const member = lab.members.save({ name: 'Ann', handle: 'ann', adapter: 'plain' });
  const parent = lab.topics.create({ title: 'Travel parent' });
  const child = lab.topics.create({ title: 'Travel child', parentId: parent.id });
  const skillDir = testDirectory('topic-capability-travel-');
  mkdirSync(join(skillDir, 'travel-guide'));
  writeFileSync(join(skillDir, 'travel-guide', 'SKILL.md'), '---\nname: travel-guide\ndescription: Plan a trip\nlabels: [行程, 天气]\n---\n\nGuide body\n');
  await lab.host.runtime.load({
    name: 'travel', title: '旅行与地图规划', about: '真实地图与气象行程规划',
    topicSwitch: { default: false, labels: ['行程', '地图', '天气'] },
    start(ctx) {
      ctx.when('tools', (tools) => tools.register('travel', {
        name: 'travel_plan', description: 'Plan a trip', input: object(), run: () => 'ok',
      }));
      ctx.when('skills', (skills) => skills.registerDir(skillDir));
      ctx.effect(ctx.get('entry').op({
        name: 'travel.plan', about: 'Plan a trip', http: ['GET', '/api/travel/plan'], agent: true, run: () => 'ok',
      }));
    },
  });
  const caller = { topicId: child.id, member };
  const entry = lab.host.runtime.get('entry');
  const caps = async (query?: string) => await entry.invoke('topics.caps', { id: child.id, ...(query ? { query } : {}) }, caller) as Cap[];
  const opening = async () => (await topicContext(lab.host.runtime, { topicId: child.id, member, opening: true })).join('\n');
  const servers = async () => (await runSessionMcp(lab.host.runtime, caller)).map((server) => server.name);
  const callSkill = async () => {
    const hostlet = (await runSessionMcp(lab.host.runtime, caller)).find((server) => server.name === 'hostlet')!;
    const response = await fetch(hostlet.url!, {
      method: 'POST', headers: { 'content-type': 'application/json', ...hostlet.headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'skill_read', arguments: { name: 'travel-guide' } } }),
    });
    return await response.json() as { result: { content: { text: string }[] } };
  };

  assert.equal(lab.topics.pluginEnabled(child.id, 'travel'), false);
  const pluginCap = (await caps()).find((cap) => cap.id === 'plugin:travel')!;
  assert.deepEqual([pluginCap.default, pluginCap.on, pluginCap.own, pluginCap.labels, pluginCap.installed, pluginCap.enable], [false, false, null, undefined, undefined, undefined]);
  assert.ok(!(await servers()).includes('travel'));
  const found = await caps('行程');
  const discovered = found.find((cap) => cap.id === 'plugin:travel')!;
  assert.deepEqual(discovered.labels, ['行程', '地图', '天气']);
  assert.equal(discovered.installed, true);
  assert.deepEqual(discovered.enable, { op: 'topics.cap_set', args: { id: 'plugin:travel', on: true } });
  const skillCap = found.find((cap) => cap.id === 'skill:travel-guide')!;
  assert.deepEqual([skillCap.on, skillCap.blockedByPlugin, skillCap.labels], [false, true, ['行程', '天气']]);
  assert.deepEqual(skillCap.enable, { op: 'topics.cap_set', args: { id: 'plugin:travel', on: true } });
  const toolCap = (await caps('travel_plan')).find((cap) => cap.id === 'tools:travel')!;
  assert.deepEqual(toolCap.enable, { op: 'topics.cap_set', args: { id: 'plugin:travel', on: true } });

  const line = (await opening()).split('\n').find((text) => text.startsWith('已装未启用：'))!;
  assert.ok(line);
  assert.ok([...line].length <= 360);
  assert.match(line, /旅行与地图规划\(行程\/地图\/天气\)/);
  assert.match(line, /topics\.caps\(\{query:/);
  assert.match(line, /topics\.cap_set\(\{"id":"plugin:travel","on":true\}\)/);
  assert.doesNotMatch(line, /travel-guide|tools:travel/);
  await assert.rejects(entry.invoke('travel.plan', {}, caller), /已安装但本主题未启用.*plugin:travel/);
  assert.match((await callSkill()).result.content[0]!.text, /Skill travel-guide 已安装但本主题未启用.*plugin:travel/);

  lab.topics.update(parent.id, { caps: { 'plugin:travel': true } });
  assert.equal(lab.topics.pluginEnabled(child.id, 'travel'), true);
  assert.ok((await servers()).includes('travel'));
  assert.doesNotMatch(await opening(), /已装未启用：/);
  const enabledSkills = await entry.invoke('skills.list', {}, caller) as { skills: { name: string }[] };
  assert.ok(enabledSkills.skills.some((skill) => skill.name === 'travel-guide'));

  lab.topics.update(parent.id, { caps: { 'plugin:travel': true, 'skill:travel-guide': false } });
  assert.match((await callSkill()).result.content[0]!.text, /Skill travel-guide 已安装但本主题未启用.*skill:travel-guide/);
  lab.topics.update(parent.id, { caps: {} });
  assert.equal(lab.topics.pluginEnabled(child.id, 'travel'), false);
});

test('opening capability index stays on one bounded line and folds the remainder', async (t) => {
  const lab = await testHost();
  t.after(() => lab.close());
  const member = lab.members.save({ name: 'Ann', handle: 'ann', adapter: 'plain' });
  const topic = lab.topics.create({ title: 'Capability index' });
  await lab.host.runtime.load({
    name: 'many-capabilities',
    start(ctx) {
      ctx.use({
        phase: Phase.TOPIC_CAPS,
        handle(capsCtx) {
          capsCtx.addCaps(Array.from({ length: 40 }, (_, index) => ({
            id: `skill:vertical-${index}`, title: `垂类${index}`, labels: ['行程规划', '地图天气'], group: 'Skill', default: false,
          })));
        },
        get: () => ({ title: 'test many capabilities' }),
      });
    },
  });
  const context = await topicContext(lab.host.runtime, { topicId: topic.id, member, opening: true });
  const line = context.join('\n').split('\n').find((text) => text.startsWith('已装未启用：'))!;
  assert.ok(line);
  assert.equal(line.includes('\n'), false);
  assert.ok([...line].length <= 360);
  assert.match(line, /^已装未启用：垂类0\(行程规划\/地图天气\)/);
  assert.match(line, /另有 \d+ 项/);
  assert.match(line, /topics\.caps\(\{query:/);
  assert.match(line, /topics\.cap_set\(/);
});

test('opening capability index bounds long titles and their lookup example', async (t) => {
  const lab = await testHost();
  t.after(() => lab.close());
  const topic = lab.topics.create({ title: 'Opening index' });
  const member = lab.members.save({ name: 'Ann', handle: 'ann', adapter: 'plain' });
  await lab.host.runtime.load({
    name: 'fixture-long-title', title: '长'.repeat(400), topicSwitch: { default: false }, start() {},
  });
  const context = await topicContext(lab.host.runtime, { topicId: topic.id, member, opening: true });
  const line = context.find((part) => part.startsWith('已装未启用：'))!;
  assert.ok(line);
  assert.ok([...line].length <= 360, `opening index has ${[...line].length} characters`);
  assert.match(line, /topics\.caps\(\{query:/);
});

test('opening capability index keeps long MCP names searchable within the character limit', async (t) => {
  const lab = await testHost();
  t.after(() => lab.close());
  const topic = lab.topics.create({ title: 'Long MCP name' });
  const member = lab.members.save({ name: 'Ann', handle: 'ann', adapter: 'plain' });
  const name = 'm'.repeat(400);
  const entry = lab.host.runtime.get('entry');
  await entry.invoke('mcp.save', { name, target: 'https://example.test/mcp' }, {});
  lab.topics.update(topic.id, { caps: { [`mcp:${name}`]: false } });
  const context = await topicContext(lab.host.runtime, { topicId: topic.id, member, opening: true });
  const line = context.find((part) => part.startsWith('已装未启用：'))!;
  assert.ok(line);
  assert.ok([...line].length <= 360, `opening index has ${[...line].length} characters`);
  const match = line.match(/topics\.caps\(\{query:("(?:[^"\\]|\\.)*")\}\)/);
  assert.ok(match, line);
  const query = JSON.parse(match[1]!) as string;
  assert.ok(query.length > 0);
  assert.equal(query.includes('…'), false);
  assert.ok(name.startsWith(query));
  const found = await entry.invoke('topics.caps', { id: topic.id, query }, { topicId: topic.id, member }) as Cap[];
  assert.ok(found.some((cap) => cap.id === `mcp:${name}`));
});

test('opening capability index folds whitespace in display text', async (t) => {
  const lab = await testHost();
  t.after(() => lab.close());
  const topic = lab.topics.create({ title: 'Multiline labels' });
  const member = lab.members.save({ name: 'Ann', handle: 'ann', adapter: 'plain' });
  await lab.host.runtime.load({
    name: 'fixture-multiline', title: '旅行规划', topicSwitch: { default: false, labels: ['行程\n路线', '地图'] }, start() {},
  });
  const context = await topicContext(lab.host.runtime, { topicId: topic.id, member, opening: true });
  const line = context.find((part) => part.startsWith('已装未启用：'))!;
  assert.ok(line);
  assert.equal(line.split('\n').length, 1);
  assert.match(line, /旅行规划\(行程 路线\/地图\)/);
});

test('opening capability lookup matches truncated Greek titles', async (t) => {
  const lab = await testHost();
  t.after(() => lab.close());
  await lab.host.runtime.unload('turn-budget');
  const topic = lab.topics.create({ title: 'Greek title' });
  const member = lab.members.save({ name: 'Ann', handle: 'ann', adapter: 'plain' });
  const title = `Α${'Σ'.repeat(400)}Α`;
  await lab.host.runtime.load({
    name: 'fixture-greek', title, topicSwitch: { default: false, labels: ['行程', '地图'] }, start() {},
  });
  const context = await topicContext(lab.host.runtime, { topicId: topic.id, member, opening: true });
  const line = context.find((part) => part.startsWith('已装未启用：'))!;
  assert.ok(line);
  const match = line.match(/topics\.caps\(\{query:("(?:[^"\\]|\\.)*")\}\)/);
  assert.ok(match);
  const query = JSON.parse(match[1]!) as string;
  assert.ok(title.startsWith(query));
  const found = await lab.host.runtime.get('entry').invoke('topics.caps', { id: topic.id, query }, { topicId: topic.id, member }) as Cap[];
  assert.ok(found.some((cap) => cap.id === 'plugin:fixture-greek'));
});

test('opening capability lookup normalizes before truncating combining characters', async (t) => {
  const lab = await testHost();
  t.after(() => lab.close());
  await lab.host.runtime.unload('turn-budget');
  const topic = lab.topics.create({ title: 'Combining title' });
  const member = lab.members.save({ name: 'Ann', handle: 'ann', adapter: 'plain' });
  const title = `行${'A\u030A'.repeat(400)}`;
  await lab.host.runtime.load({
    name: 'fixture-combining', title, topicSwitch: { default: false, labels: ['行程', '地图'] }, start() {},
  });
  const context = await topicContext(lab.host.runtime, { topicId: topic.id, member, opening: true });
  const line = context.find((part) => part.startsWith('已装未启用：'))!;
  assert.ok(line);
  const match = line.match(/topics\.caps\(\{query:("(?:[^"\\]|\\.)*")\}\)/);
  assert.ok(match);
  const query = JSON.parse(match[1]!) as string;
  assert.ok(title.normalize('NFKC').startsWith(query));
  const found = await lab.host.runtime.get('entry').invoke('topics.caps', { id: topic.id, query }, { topicId: topic.id, member }) as Cap[];
  assert.ok(found.some((cap) => cap.id === 'plugin:fixture-combining'));
});

test('capability discovery uses an enabled provider of a duplicate Skill', async (t) => {
  const lab = await testHost();
  t.after(() => lab.close());
  lab.config.set('settings', 'plugins.registries', []);
  const topic = lab.topics.create({ title: 'Duplicate Skill providers' });
  const member = lab.members.save({ name: 'Ann', handle: 'ann', adapter: 'plain' });
  for (const [name, on] of [['fixture-off', false], ['fixture-on', true]] as const) {
    const root = testDirectory(`${name}-`);
    const skill = join(root, 'same-capability-guide');
    mkdirSync(skill);
    writeFileSync(join(skill, 'SKILL.md'), '---\nname: same-capability-guide\ndescription: Shared fixture\n---\n\nShared guide.\n');
    await lab.host.runtime.load({
      name, topicSwitch: { default: on },
      start(ctx) { ctx.when('skills', (skills) => skills.registerDir(root)); },
    });
  }
  const caller = { topicId: topic.id, member };
  const entry = lab.host.runtime.get('entry');
  const list = await entry.invoke('skills.list', {}, caller) as { skills: { name: string; plugin?: string }[] };
  const available = list.skills.find((item) => item.name === 'same-capability-guide');
  assert.equal(available?.plugin, 'fixture-on');
  const caps = await entry.invoke('topics.caps', { id: topic.id, query: 'same-capability-guide' }, caller) as Cap[];
  const cap = caps.find((item) => item.id === 'skill:same-capability-guide')!;
  assert.equal(cap.on, true);
  assert.equal(cap.blockedByPlugin, undefined);
  assert.deepEqual(cap.enable, { op: 'topics.cap_set', args: { id: 'skill:same-capability-guide', on: true } });
});

test('disabled external MCP calls return the existing enable operation', async (t) => {
  const lab = await testHost();
  t.after(() => lab.close());
  const member = lab.members.save({ name: 'Ann', handle: 'ann', adapter: 'plain' });
  const topic = lab.topics.create({ title: 'MCP enable hint' });
  const entry = lab.host.runtime.get('entry');
  await entry.invoke('mcp.save', { name: 'docs', target: 'https://example.test/mcp' }, {});
  lab.topics.update(topic.id, { caps: { 'mcp:docs': false } });
  await assert.rejects(
    entry.invoke('mcp.call', { name: 'docs', tool: 'ping' }, { topicId: topic.id, member }),
    /外部 MCP 服务 docs 已配置但本主题未启用.*mcp:docs/,
  );
});

test('topic capabilities come in the order the topic page shows their groups: skills, MCP servers, platform tools, plugins', async (t) => {
  const lab = await testHost();
  t.after(() => lab.close());
  const topic = lab.topics.create({ title: 'Cap order' });
  const skillDir = testDirectory('topic-capability-order-');
  mkdirSync(join(skillDir, 'order-guide'));
  writeFileSync(join(skillDir, 'order-guide', 'SKILL.md'), '---\nname: order-guide\ndescription: Order\n---\n\nBody\n');
  await lab.host.runtime.load({
    name: 'order', title: '排序插件', about: 'order',
    topicSwitch: { default: true },
    start(ctx) { ctx.when('skills', (skills) => skills.registerDir(skillDir)); },
  });
  const entry = lab.host.runtime.get('entry');
  await entry.invoke('mcp.save', { name: 'docs', target: 'https://example.test/mcp' }, {});
  const caps = await entry.invoke('topics.caps', { id: topic.id }, {}) as Cap[];
  const kind = (cap: Cap) => cap.id.split(':')[0];
  const firstOf = (k: string) => caps.findIndex((cap) => kind(cap) === k);
  const order = ['skill', 'mcp', 'tools', 'plugin'].map(firstOf);
  assert.ok(order.every((at) => at >= 0), `every group is listed: ${JSON.stringify(order)}`);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'groups come in display order');
});
