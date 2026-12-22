/* The core and its plugins reach each other only through declared services, events and operations: nothing asks a
   plugin by name, and an optional plugin (recovery) is depended on by no one. */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { InstanceContext, Plugin, TurnInput } from 'hostlet/sdk';
import { echoAdapter } from './fixtures/echo-adapter.ts';
import { testDirectory, testHost, until } from './helpers.ts';
import { writeJson } from '../src/core/util.ts';

const src = fileURLToPath(new URL('../src/', import.meta.url));
const sources = (dir: string): { path: string; text: string }[] => readdirSync(join(src, dir), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
  .map((entry) => { const path = join(entry.parentPath, entry.name); return { path, text: readFileSync(path, 'utf8') }; });

test('the core names no plugin service or plugin event, and nothing outside recovery depends on it', () => {
  const core = [...sources('core'), ...sources('runtime')];
  for (const pattern of [/when\('recovery'\)/, /'recovery\.gaveUp'/, /'turnBlocks'/, /'card\.answered'/, /'skills\.changed'/, /'mcp\.changed'/]) {
    assert.deepEqual(core.filter(({ text }) => pattern.test(text)).map(({ path }) => path), [], String(pattern));
  }
  const elsewhere = sources('.').filter(({ path }) => !path.includes('/plugins/recovery/'));
  assert.deepEqual(elsewhere.filter(({ text }) => /(?:when|get)\('recovery'\)|'recovery\.gaveUp'|'recovery\.changed', \(\)/.test(text))
    .map(({ path }) => path), []);
});

function held(calls: { input: TurnInput; emit: InstanceContext['emit'] }[]): Plugin {
  return { name: 'window-held', start(ctx) {
    ctx.implement('adapter', { name: 'held', adapter: { ...echoAdapter, open(i: InstanceContext) {
      return { ...echoAdapter.open(i), send(input: TurnInput) { calls.push({ input, emit: i.emit }); } };
    } } });
  } };
}

test('the window counts what messages say: short requests fill it, long ones share it, background counts its preview', async (ctx) => {
  const calls: { input: TurnInput; emit: InstanceContext['emit'] }[] = [];
  const t = await testHost(undefined, [held(calls)]);
  ctx.after(() => t.close());
  t.config.set('settings', 'a2a.inputBudget', 6000);
  const owner = { kind: 'member', id: 'owner' } as const;
  const firstTurn = async (title: string, fill: (topicId: string, memberId: string) => void) => {
    const member = t.members.save({ name: title, handle: title.toLowerCase(), adapter: 'held' });
    const topic = t.topics.create({ title });
    t.a2a.hold(true);
    fill(topic.id, member.id);
    t.a2a.hold(false);
    const live = () => t.a2a.live(topic.id).find((one) => one.memberId === member.id);
    await until(() => !!live() && calls.some((one) => one.input.turnId === live()!.turnId), title + ' reaches its client');
    const turn = live()!;
    const call = calls.find((one) => one.input.turnId === turn.turnId)!;
    const result = { delivered: turn.delivered.length, text: call.input.text };
    call.emit({ type: 'turn_end', turn: turn.turnId, outcome: 'completed' });
    return result;
  };
  const long = await firstTurn('Long', (topicId, memberId) => {
    for (let i = 0; i < 10; i++) t.a2a.send({ topicId, from: owner, targets: [memberId], content: String(i).padEnd(900, 'l') });
  });
  assert.equal(long.delivered, 6, '6,000 holds six requests of 900 code points and their two each');
  const short = await firstTurn('Short', (topicId, memberId) => {
    for (let i = 0; i < 100; i++) t.a2a.send({ topicId, from: owner, targets: [memberId], content: ('s' + i).padEnd(20, 's') });
  });
  assert.equal(short.delivered, 100, 'short requests are not charged for how they are laid out');
  const background = await firstTurn('Watcher', (topicId, memberId) => {
    for (let i = 0; i < 100; i++) t.messages.publish({ topicId, from: owner, content: 'BACKGROUND-' + i + ' ' + 'b'.repeat(890) });
    t.a2a.send({ topicId, from: owner, targets: [memberId], content: 'one short request' });
  });
  assert.equal(background.delivered, 1);
  const shown = background.text.match(/BACKGROUND-\d+/g) ?? [];
  assert.ok(shown.length > 50, `background is charged by its preview, so most of it is shown (${shown.length})`);
});

test('a plugin that adds what topics can do says so with the core event; Skills from any source count', async (ctx) => {
  const t = await testHost();
  ctx.after(() => t.close());
  let changed = 0;
  t.host.runtime._listen('topic.capsChanged', () => { changed++; });
  t.host.runtime.emit('skills.changed', { kind: 'sources' });
  await until(() => changed === 1, 'skills to report the change');
});

test('MCP server names stay reserved by their single static declaration, whatever registers or is switched off', async (ctx) => {
  const home = testDirectory('reserved-');
  writeJson(join(home, 'settings.json'), { 'plugins.disabled': ['plans'] });
  const t = await testHost(home);
  ctx.after(() => t.close());
  const tools = t.host.runtime.get('tools');
  assert.equal(t.host.runtime.list().find((plugin) => plugin.name === 'plans')?.state, 'stopped');
  assert.ok(tools.reservedServers().includes('plans'), 'plans off from the start still holds its name');
  assert.ok(tools.reservedServers().includes('hostlet'));
  const off = tools.register('dynamic-server', { name: 'probe', description: 'probe', inputSchema: {}, plugin: 'tools', run: async () => 'ok' } as never);
  assert.ok(tools.reservedServers().includes('dynamic-server'));
  off();
  assert.ok(!tools.reservedServers().includes('dynamic-server'));
  const unmount = tools.mount('mounted-server', { owner: 'tools', handle: async () => ({}) } as never);
  assert.ok(tools.reservedServers().includes('mounted-server'));
  unmount();
});
