/* The core and its plugins reach each other only through declared services, events and operations: nothing asks a
   plugin by name, and an optional plugin (recovery) is depended on by no one. */
import assert from 'node:assert/strict';
import { globSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { InstanceContext, Plugin, TurnInput } from 'hostlet/sdk';
import { echoAdapter } from './fixtures/echo-adapter.ts';
import { testDirectory, testHost, until } from './helpers.ts';
import { writeJson } from '../src/core/util.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const src = join(root, 'src');
const sources = (dir: string): { path: string; text: string }[] => readdirSync(join(src, dir), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
  .map((entry) => { const path = join(entry.parentPath, entry.name); return { path, text: readFileSync(path, 'utf8') }; });

/** Every service the core provides, and so may name. */
const CORE_SERVICES = ['a2a', 'config', 'entry', 'i18n', 'instances', 'members', 'messages', 'notices', 'push', 'store', 'topics'];
/** Declared by the runtime for itself: it measures with whatever plugin fills them. */
const RUNTIME_SERVICES = ['measurements', 'spans'];
/** The one plugin service the core still names, once in each of these files. Nothing may be added. */
const CONSOLE_USES = ['core/members.ts', 'core/messages.ts', 'core/plugins/external.ts', 'core/topics.ts'];
/** The size of `src/core` when these gates were set. Growing past it is worth a look, not a failure. */
const CORE_LINES = 20_205;

interface Call { method: string; name?: string; on: string; at: string }
/** Calls of `receiver.method(name, …)` for these methods, with the name when it is written out. */
function calls({ path, text }: { path: string; text: string }, methods: readonly string[]): Call[] {
  const code = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const file = relative(src, path).replaceAll(sep, '/');
  const found: Call[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && methods.includes(node.expression.name.text)) {
      const [first] = node.arguments;
      found.push({
        method: node.expression.name.text, on: node.expression.expression.getText(code).replace(/[!?\s]/g, ''),
        ...(first && ts.isStringLiteralLike(first) ? { name: first.text } : {}),
        at: `${file}:${code.getLineAndCharacterOfPosition(node.expression.name.getStart(code)).line + 1}`,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(code);
  return found;
}
const onRuntime = ({ on }: Call) => /(^|\.)(ctx|runtime)$/.test(on);
const shown = ({ on, method, name, at }: Call) => `${at} ${on}.${method}(${name === undefined ? '…' : `'${name}'`})`;

test('the core names no plugin service or plugin event, and nothing outside recovery depends on it', (t) => {
  const core = [...sources('core'), ...sources('runtime')];
  const provided = (dirs: string[]) => new Set(dirs.flatMap(sources).flatMap((file) => calls(file, ['provide'])).flatMap(({ name }) => name ?? []));
  assert.deepEqual([...provided(['core'])].sort(), CORE_SERVICES);

  const plugins = provided(['plugins']);
  const allowed = ({ name, at }: Call) => at.startsWith('runtime/')
    ? name === undefined || [...CORE_SERVICES, ...RUNTIME_SERVICES].includes(name)
    : name !== undefined && CORE_SERVICES.includes(name);
  const uses = core.flatMap((file) => calls(file, ['get', 'when', 'has']))
    .filter((call) => (onRuntime(call) || plugins.has(call.name ?? '')) && !allowed(call));
  const consoleUses = uses.filter(({ name }) => name === 'console');
  assert.deepEqual(uses.filter((one) => !consoleUses.includes(one)).map(shown), []);
  assert.deepEqual(consoleUses.map(({ at }) => at.split(':')[0]).sort(), CONSOLE_USES);

  const declared = new Set(core.flatMap(({ text }) => [...text.matchAll(/interface Events \{([\s\S]*?)\n {0,2}\}/g)]
    .flatMap(([, body]) => [...body!.matchAll(/^ *'([\w.]+)'/gm)].map(([, name]) => name!))));
  const emitted = new Set(core.flatMap((file) => calls(file, ['emit'])).filter(onRuntime).flatMap(({ name }) => name ?? []));
  assert.deepEqual(core.flatMap((file) => calls(file, ['on', '_listen'])).filter(onRuntime)
    .filter(({ name }) => name !== undefined && !declared.has(name) && !emitted.has(name)).map(shown), [], 'the core listens to what it declares or emits itself');
  for (const pattern of [/when\('recovery'\)/, /'recovery\.gaveUp'/, /'turnBlocks'/, /'card\.answered'/, /'skills\.changed'/, /'mcp\.changed'/]) {
    assert.deepEqual(core.filter(({ text }) => pattern.test(text)).map(({ path }) => path), [], String(pattern));
  }
  const elsewhere = sources('.').filter(({ path }) => !path.includes(join(sep, 'plugins', 'recovery', sep)));
  assert.deepEqual(elsewhere.filter(({ text }) => /(?:when|get)\('recovery'\)|'recovery\.gaveUp'|'recovery\.changed', \(\)/.test(text))
    .map(({ path }) => path), []);

  const lines = sources('core').reduce((sum, { text }) => sum + text.split('\n').length - 1, 0);
  t.diagnostic(`src/core: ${lines} lines${lines > CORE_LINES * 1.05 ? `, more than 5% over ${CORE_LINES}: does the new part belong to a plugin?` : ''}`);
});

test('the console component library draws no page of its own: no app data, no host route, and an owner for every action', () => {
  const files = (patterns: string[]) => globSync(patterns, { cwd: root }).map((path) => {
    const text = readFileSync(join(root, path), 'utf8');
    return { path: path.replaceAll(sep, '/'), text: path.endsWith('.css') ? text.replace(/\/\*[\s\S]*?\*\//g, '')
      : ts.transpile(text, { removeComments: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext }) };
  });
  const library = files(['console/pdl/library/**/*.{js,css}']);
  for (const pattern of [/\bHL\b|\bHL_[A-Z]/, /\/api\//, /cafe|cbauth|callback-auth|hub-icons/i]) {
    assert.deepEqual(library.filter(({ text }) => pattern.test(text)).map(({ path }) => path), [], String(pattern));
  }
  const handlers = files(['console/{app,pdl}/**/*.js', 'src/plugins/*/console/**/*.{js,mjs}']).map(({ text }) => text).join('\n');
  const handled = (act: string) => new RegExp(`\\bA\\.${act} = |\\b${act}: (async )?function`).test(handlers);
  /** Drawn by the component catalog's samples only. */
  const samples = ['noop', 'catalogDialog'];
  /** The conversation list (`type: 'threads'`) and `/thread/` links, which no page uses. Remove this with them. */
  const unused = ['thread'];
  const drawn = library.flatMap(({ path, text }) => [...text.matchAll(/(?:\bact: '|data-act=")([A-Za-z]\w*)['"]/g)].map(([, act]) => ({ act: act!, path })));
  assert.ok(drawn.length > 100, 'the library still writes its actions this way');
  assert.deepEqual([...new Set(drawn.filter(({ act }) => !samples.includes(act) && !unused.includes(act) && !handled(act)).map(({ act, path }) => `${path}: ${act}`))], []);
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
