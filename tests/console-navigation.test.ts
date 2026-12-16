import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, Script } from 'node:vm';
import ts from 'typescript';
import { readPluginPackage } from '../src/core/plugins/plugin-manifest.ts';
import * as mentionSyntax from '../console/sdk-browser/mentions.mjs';

const read = (path: string) => readFileSync(new URL('../console/' + path, import.meta.url), 'utf8');
const readPlugin = (path: string) => readFileSync(new URL('../src/plugins/' + path, import.meta.url), 'utf8');
const { pdl, i18n: themeI18n } = JSON.parse(read('theme/theme.json'));
const promptPdl = JSON.parse(readPlugin('prompt/console/pdl.json'));
const worksPdl = JSON.parse(readPlugin('works/console/pdl.json'));
const pdlSource = JSON.parse(JSON.stringify(pdl));
const tZh = (v: unknown): unknown => {
  if (typeof v !== 'string' || !v.startsWith('t:')) return v;
  return v.slice(2).split('.').reduce((o: any, k) => o?.[k], themeI18n.zh) ?? v;
};
const scriptPaths = ['pdl/engine/i18n.js', 'pdl/engine/core.js', 'pdl/engine/proj.js', 'pdl/engine/frame.js', 'pdl/engine/units.js', 'pdl/engine/pdl-view.js', 'pdl/engine/pdl.js', 'pdl/engine/tree.js', 'pdl/platform/web-links.js', 'app/views.js', 'app/api.js', 'app/topic-status.js', 'app/topic-nav.js', 'app/plugins.js', 'app/topic-local.js', 'app/text-anchor.js', 'app/selection.js', 'app/compose-quote.js', 'app/reference-labels.js', 'app/boot.js'];
const scripts = scriptPaths.map((path) => new Script(read(path), { filename: path }));

/** Run the console's navigation with its real page declarations, without mounting the views. */
/** `early`: library files the page loads before the console app (index.html order), for code that registers on load. */
function consoleNav(withTopicViews = false, prefs = new Map<string, string>(), early: string[] = []) {
  const layers = new Map<string, object>();
  const location = { hash: '', origin: 'http://localhost:4170' };
  const context = createContext({
    mentionSyntax,
    pdl, themeI18n, location, navigator: { platform: 'MacIntel' }, AbortController, AbortSignal, URL, URLSearchParams, setTimeout, clearTimeout, queueMicrotask, requestAnimationFrame() {},
    EventTarget, CustomEvent, MessageChannel,
    CSS: { escape: (s: string) => String(s).replace(/([^\w-])/g, '\\$1') },
    DOMRect: class {
      left: number; top: number; width: number; height: number; right: number; bottom: number;
      constructor(x = 0, y = 0, w = 0, h = 0) { this.left = x; this.top = y; this.width = w; this.height = h; this.right = x + w; this.bottom = y + h; }
    },
    localStorage: {
      getItem(key: string) { return prefs.get(key) ?? null; },
      setItem(key: string, value: string) { prefs.set(key, value); },
      removeItem(key: string) { prefs.delete(key); },
    },
    document: {
      visibilityState: 'visible',
      body: { classList: { toggle() {} } }, addEventListener() {}, getElementById() { return null; }, querySelector() { return null; },
      querySelectorAll(selector: string) { return layers.has(selector) ? [layers.get(selector)] : []; },
    },
    window: { addEventListener() {} },
    hlVisibleDocument() { return undefined; },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    MutationObserver: class { observe() {} },
    ResizeObserver: class {},
    history: { replaceState(_data: unknown, _title: string, hash: string) { location.hash = hash; } },
    THEME_PACKS: null,
  });
  const loaded = new Set<string>(scriptPaths);
  const run = (source: string) => new Script(source).runInContext(context);
  const load = (...paths: string[]) => paths.forEach((path) => { if (loaded.has(path)) return; loaded.add(path); new Script(read(path), { filename: path }).runInContext(context); });
  for (let i = 0; i < scripts.length; i++) {
    if (scriptPaths[i] !== 'app/plugins.js') { scripts[i].runInContext(context); continue; }
    const pluginRenderStart = Number(run('RENDER_AFTER.length'));
    scripts[i].runInContext(context);
    run(`globalThis.__paintPlugins = () => RENDER_AFTER.slice(${pluginRenderStart}, ${Number(run('RENDER_AFTER.length'))}).forEach((fn) => fn(true));`);
  }
  run('hlMentionSyntax = mentionSyntax;');
  run('Object.keys(themeI18n).forEach((l) => defineI18n(l, themeI18n[l]));');
  load('pdl/library/registry.js', 'pdl/library/fold.js');
  if (withTopicViews) {
    load(...early);
    load('pdl/library/format.js', 'pdl/library/identity.js', 'pdl/library/markdown-text.js', 'pdl/library/markdown.js', 'pdl/library/charts.js', 'app/store.js', 'app/pages.js');
    run('ENGINE_PARTS.md = mdLite');
    run('ENGINE_PARTS.openTab = () => {};');
    load('pdl/library/label-search.js');
  }
  run(`
    function fixtureTopicAt(index) { return [...HL.topics.values()][index]; }
    function fixtureTopicPages() {
      const topics = [...HL.topics.values()];
      HL_TOPIC_CATALOG = new Set(topics.map(t => t.id));
      HL_NAV.pages.clear();
      HL_NAV_DEPTH.length = 0;
      HL_NAV.children.clear();
      HL_NAV.total = topics.length;
      HL_NAV.archiveCount = topics.filter(t => t.archivedAt != null).length;
      hlNavPageAt('', 0).loaded = true;
      for (const topic of topics) {
        const path = typeof hlTopicPath === 'function' ? hlTopicPath(topic.id) : [topic];
        const archive = topic.archivedAt != null;
        const page = hlNavPageAt(archive ? HL_ARCHIVE_NODE : topic.parentId || '', archive ? 1 : Math.max(path.length - 1, 0));
        page.loaded = true;
        page.ids.push(topic.id);
        if (topic.parentId && !archive) HL_NAV.children.set(topic.parentId, true);
      }
      for (const page of HL_NAV.pages.values()) {
        const view = page.parent === HL_ARCHIVE_NODE ? 'archive' : 'tree';
        page.ids.sort((a, b) => hlNavCompare(hlNavOrder(hlTopic(a), view), hlNavOrder(hlTopic(b), view)));
      }
    }
    function fixtureTopics(topics) {
      HL.topics.clear();
      for (const topic of topics) hlRememberTopic(topic);
      fixtureTopicPages();
      HL_NAV.state = hlTopicStatusIndex();
      for (const topic of topics) if (topic.unreadCount) {
        HL_NAV.state.apply([{ type: 'set', path: typeof hlTopicPath === 'function' ? hlNavPath(topic.id) : [topic.id], group: topic.archivedAt == null ? 'tree' : 'archive', values: { unread: topic.unreadCount } }]);
      }
    }
    function fixtureTopicAdd(topic) { fixtureTopics([...HL.topics.values(), topic]); return topic; }

    Object.assign(PDL_LAYOUT, pdl.layout);
    Object.assign(PDL_SPACES, pdl.spaces);
    Object.assign(PDL_PAGES, pdl.pages);
    Object.assign(PDL_SLOTS, JSON.parse(JSON.stringify({ 'nav.workspace': pdl.slots['nav.workspace'], 'nav.settings': pdl.slots['nav.settings'], 'ext.kinds': pdl.slots['ext.kinds'], 'member.edit.fields': pdl.slots['member.edit.fields'] })));
    ['chat', 'system', 'plans', 'plugins', 'member'].forEach((route) => PAGES[route] = () => {});
    PLUG_ROUTES.set('plans', { space: 'workspace', item: true });
    if (!${withTopicViews}) ENGINE_PARTS.addressParam = (route, args) => route === 'chat' ? 'top_here' : args.p;
    const main = ctPages();
    CT_SHOWN[main] = true;
    const content = { dataset: { lc: main, c: main }, parentElement: document.body, closest() { return null; } };
    let addressItem;
    A.hlExtPick = (d) => { addressItem = [S.route, d.k]; };
    go('chat');
  `);
  const state = () => JSON.parse(run('JSON.stringify([S.space, location.hash, navStack(main).map(layer => layer.f)])'));
  function click(source: string) {
    run(`ACT_FROM = content; try { ${source} } finally { ACT_FROM = null; }`);
  }
  function dirtyMain() {
    const id = run('navTop(main).id');
    layers.set(`[data-layer="${id}"]`, {
      matches: () => false,
      querySelectorAll: () => [],
      querySelector: (sel: string) => sel === 'form[data-form="draft"]' ? {} : null,
    });
    run("let dirty = true; formDraft('draft', { dirty: () => dirty, drop: () => { dirty = false; } });");
  }
  return { run, load, state, click, dirtyMain };
}

const consolePluginMounts = new WeakMap<object, Map<string, { fragment: string; factory: string }>>();
function mountConsolePlugin(nav: ReturnType<typeof consoleNav>, id: string) {
  nav.load('pdl/engine/pdl-doc.js');
  let mounted = consolePluginMounts.get(nav);
  if (!mounted) consolePluginMounts.set(nav, mounted = new Map());
  mounted.set(id, {
    fragment: readPlugin(id + '/console/pdl.json'),
    factory: `(() => {\n${readPlugin(id + '/console/view.mjs').replace(/^export function /gm, 'function ').replace('export default ', 'return ')}\n})()`,
  });
  const ids = [...mounted.keys()];
  const started = ids.map((name) => ({ name, state: 'started' }));
  const indexSource = ids.map((name) => {
    const plugin = mounted.get(name)!;
    return `${JSON.stringify(name)}: Object.assign({ revision: 'test' }, ${plugin.fragment})`;
  }).join(',');
  const binding = `if (!PLUG_INDEX.get(${JSON.stringify(id)})?.ui) hlPluginBind(${JSON.stringify(id)}, PLUG_INDEX.get(${JSON.stringify(id)}), { default: (${mounted.get(id)!.factory}) });`;
  const loaded = ids.map((name) => `PDL_PLUGIN_LOADED[${JSON.stringify(name)}] = Promise.resolve(); PDL_PLUGIN_FRAGS[${JSON.stringify(name)}].loaded = true;`).join('\n');
  nav.run(`
    ENGINE_PARTS.pluginLoad = () => Promise.resolve({});
    hlPluginIndexApply(${JSON.stringify(started)}, { ${indexSource} });
    ${binding}
    ${loaded}
  `);
}

function inboxEvent(nav: ReturnType<typeof consoleNav>, name: string, data?: unknown) {
  nav.run(`PLUG_INDEX.get('inbox').ui.events[${JSON.stringify(name)}](${JSON.stringify(data)})`);
}

function openConsoleAddress(nav: ReturnType<typeof consoleNav>, address: string) {
  nav.run(`openAddress(${JSON.stringify(address)}); globalThis.__paintPlugins();`);
}

function firePromptPluginChanged(nav: ReturnType<typeof consoleNav>) {
  nav.run(`(() => {
    const entry = (PLUG_INDEX.get('prompt').events || []).find(([name]) => name === 'plugin.changed');
    if (entry) entry[1]({ data: '{}' });
  })()`);
}

async function flushConsolePromises() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test('view and toolbar conditions follow the same mounted plugin state', () => {
  const nav = consoleNav(true);
  nav.run(`const registration = {}; let active = false;
    hlPluginBind('sample', registration, { default: () => ({ conditions: { available: () => active } }) });`);
  const predicates = () => nav.run(`
    [pvOk('plugin:sample/available', {}, {}), pdlWhen('plugin:sample/available', {}),
     pdlWhen('!plugin:sample/available', {})].join(',')`);
  assert.equal(predicates(), 'false,false,true');
  nav.run('active = true');
  assert.equal(predicates(), 'true,true,false');
  nav.run('registration.dispose()');
  assert.equal(predicates(), 'false,false,true');
});

test('plugin configuration buttons advance to polling, roll back on timeout and restore the plugin state', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/plugin-form.js', 'app/config-form.js');
  await nav.run(`
    let flowTime = 1000, lastTimer = 0, savedState = { state: 'done', step: 'start' };
    const timers = new Map(), sent = [];
    Date.now = () => flowTime;
    setTimeout = (fn) => { timers.set(++lastTimer, fn); return lastTimer; };
    clearTimeout = (id) => timers.delete(id);
    render = () => {};
    go('plugins', { address: true });
    HU.extSel.plugins = 'p:flow-fixture';
    const call = (step) => ({ path: '/' + step, ask: [] });
    const operation = {
      key: 'login', kind: 'operation', label: 'Login', available: true, target: [], statusCall: call('state'),
      actions: [
        { id: 'start', label: 'Start', render: 'button', resultRender: 'img', call: call('start'), next: 'wait' },
        { id: 'wait', label: 'Wait', render: 'polling', timeout: 2, call: call('wait'), rollback: 'start', cancel: 'off', next: 'off' },
        { id: 'off', label: 'Disconnect', render: 'button', call: call('off'), next: 'start' },
      ],
    };
    const info = { name: 'flow-fixture', steps: [], configFields: [operation] };
    const draw = () => configForm(pcfModel(info));
    hlFetch = async (method, path) => {
      sent.push([method, path]);
      if (path === '/state') return savedState;
      if (path === '/start') return { state: 'done', data: { url: 'data:image/png;base64,AA==' }, label: 'Scan' };
      if (path === '/off') return { state: 'done' };
      return { state: 'pending', label: 'Still waiting' };
    };
    draw();
  `);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await nav.run("A.pcfOp({ p: 'flow-fixture', f: 'login', a: 'start' })");
  assert.match(nav.run('draw()'), /<img class="pcf-qr"/);
  await nav.run(`
    const tick = (time) => {
      flowTime = time;
      const next = timers.keys().next().value, fn = timers.get(next);
      timers.delete(next);
      fn();
    };
    tick(2000);
  `);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.match(nav.run('draw()'), /Still waiting/);
  await nav.run('tick(3000)');
  assert.match(nav.run('draw()'), /data-a="start"/);
  assert.doesNotMatch(nav.run('draw()'), /<img class="pcf-qr"/);
  assert.equal(nav.run('timers.size'), 0);
  await nav.run("A.pcfOp({ p: 'flow-fixture', f: 'login', a: 'start' })");
  assert.match(nav.run('draw()'), /data-a="off"/);
  await nav.run("A.pcfOp({ p: 'flow-fixture', f: 'login', a: 'off' })");
  assert.match(nav.run('draw()'), /data-a="start"/);
  assert.equal(nav.run('timers.size'), 0);
  await nav.run(`
    savedState = { state: 'done', step: 'off', label: 'Connected' };
    pcfReset(info.name);
    draw();
  `);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.match(nav.run('draw()'), /data-a="off"/);
  assert.match(nav.run('draw()'), /Connected/);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(sent)')), [
    ['POST', '/state'], ['POST', '/start'], ['POST', '/wait'], ['POST', '/start'], ['POST', '/off'], ['POST', '/state'],
  ]);
});

test('unified config restores operation status once and unlocks its button on repaint', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/plugin-form.js', 'app/config-form.js');
  nav.run(`
    const call = (path) => ({ path, ask: [] });
    const start = { id: 'start', label: 'Start', render: 'button', call: call('/start') };
    const configGroup = { scope: 'plugin:flow', fields: [{ key: 'login', kind: 'operation', registration: 'manifest',
      available: true, target: [], statusCall: call('/state'), actions: [start] }] };
    const sent = [], reads = [];
    hlFetch = (method, path, _body, signal) => {
      sent.push([method, path]);
      if (path === '/start') return Promise.resolve({ state: 'done', label: 'Started' });
      return new Promise((resolve) => reads.push({ resolve, signal }));
    };
    let configModel;
    render = () => { configModel = VM.hlConfigGroupView({ scope: configGroup.scope }).form; };
    function updateOperation(changes) {
      configGroup.fields = [{ ...configGroup.fields[0], ...changes }];
      hlConfigApply({ groups: [configGroup] });
      render();
    }
    updateOperation({});
    render();
  `);
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const busy = () => nav.run('configModel.rows[0].operation.busy');
  const sent = () => JSON.parse(nav.run('JSON.stringify(sent)'));
  await settle();
  assert.equal(busy(), true);
  assert.deepEqual(sent(), [['POST', '/state']]);

  nav.run("reads[0].resolve({ state: 'done', step: 'start' })");
  await settle();
  assert.equal(busy(), false);
  assert.deepEqual(sent(), [['POST', '/state']]);
  nav.run("updateOperation({ actions: [{ ...start, label: 'Generate QR' }] })");
  const html = nav.run('configForm(configModel)') as string;
  assert.match(html, /data-a="start"[^>]*>.*Generate QR/);
  assert.doesNotMatch(html, /data-a="start"[^>]*\bdisabled\b/);
  await nav.run("A.cfOp({ p: configGroup.scope, f: 'login', a: 'start' })");
  assert.equal(nav.run('configModel.rows[0].operation.label'), 'Started');
  assert.deepEqual(sent(), [['POST', '/state'], ['POST', '/start']]);

  nav.run("updateOperation({ statusCall: call('/new-state') })");
  await settle();
  nav.run("updateOperation({ available: false }); updateOperation({ available: true });");
  await settle();
  assert.equal(nav.run('reads[1].signal.aborted'), true);
  assert.deepEqual(sent().slice(2), [['POST', '/new-state'], ['POST', '/new-state']]);
  nav.run("reads[1].resolve({ state: 'done', label: 'Old state' })");
  await settle();
  assert.equal(busy(), true);
  assert.equal(nav.run('configModel.rows[0].operation.label'), undefined);

  nav.run(`
    const obsolete = CF_STATES.get(configGroup.scope).operations.get('login');
    pcfReset(configGroup.scope);
    render();
    reads[2].resolve({ state: 'done', label: 'Discarded state' });
  `);
  await settle();
  assert.equal(nav.run('Boolean(obsolete.request)'), false);
  assert.equal(busy(), true);
  nav.run("reads[3].resolve({ state: 'done', label: 'Current state' })");
  await settle();
  assert.equal(busy(), false);
  assert.equal(nav.run('configModel.rows[0].operation.label'), 'Current state');
  assert.deepEqual(sent().slice(2), Array.from({ length: 3 }, () => ['POST', '/new-state']));
});

test('configuration actions submit selected inputs and omit an unselected initial topic', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/overlays.js', 'pdl/library/plugin-form.js', 'app/config-form.js');
  nav.run(`
    render = () => {};
    go('plugins', { address: true });
    HU.extSel.plugins = 'p:configuration-args';
    const topics = [
      { id: 'top_parent', title: 'Parent', archivedAt: null },
      { id: 'top_here', title: 'Here', parentId: 'top_parent', archivedAt: null },
      { id: 'top_archived', title: 'Archived', archivedAt: 123 },
    ];
    HL.topic = topics[1];
    const catalog = Promise.withResolvers();
    const sent = [], values = {};
    document.getElementById = (id) => ({ value: values[id] ?? '' });
    hlFetch = async (method, path, body) => {
      sent.push([method, path, body]);
      return path === '/api/topics' ? catalog.promise : { state: 'done' };
    };
    const topic = (required) => ({ key: 'topicId', label: 'Topic', topic: true, required });
    const button = (key, ask) => ({
      key, kind: 'operation', label: key, available: true, target: [],
      actions: [{ id: 'run', label: key, render: 'button', call: { path: '/' + key, ask } }],
    });
    const plugin = { name: 'configuration-args', steps: [], configFields: [
      button('scan', [topic(false)]),
      button('move', [
        { key: 'room', label: 'Conversation', required: true, options: [
          { value: '', label: 'Default chat' }, { value: ' dm:7 ', label: 'Reception & support' },
        ] },
        topic(true),
      ]),
    ] };
    pcfModel(plugin);
    const open = (name) => A.pcfOp({ p: plugin.name, f: name, a: 'run' });
    const set = (index, value) => { values[S.dialog.fields[index].id] = value; };
    const firstOpen = open('scan');
  `);
  assert.equal(nav.run('!!S.dialog'), false, 'wait for the cold catalog before showing the fields');
  await nav.run('catalog.resolve(topics); firstOpen');
  assert.equal(nav.run('S.dialog.fields[0].req'), false);
  assert.equal(nav.run('S.dialog.fields[0].value'), '');
  const topicOptions = nav.run('dlgField(S.dialog.fields[0])');
  assert.match(topicOptions, /Parent › Here/);
  assert.doesNotMatch(topicOptions, /Archived/);
  await nav.run('S.dialog.on()');
  await nav.run("open('scan'); set(0, '1'); S.dialog.on()");
  nav.run("open('move'); set(1, '1')");
  assert.match(nav.run('dlgField(S.dialog.fields[0])'), /Reception &amp; support/);
  assert.equal(nav.run('S.dialog.fields[1].value'), '1');
  assert.equal(nav.run('S.dialog.on()'), false, 'a required conversation has to be selected');
  await nav.run("set(0, '1'); S.dialog.on()");
  await nav.run("open('move'); set(0, '0'); S.dialog.on()");
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(sent)')), [
    ['GET', '/api/topics', null],
    ['POST', '/scan', {}],
    ['POST', '/scan', { topicId: 'top_here' }],
    ['POST', '/move', { room: ' dm:7 ', topicId: 'top_here' }],
    ['POST', '/move', { room: '', topicId: 'top_here' }],
  ]);
});

test('configuration actions only wait for dynamic topics and discard the form after leaving the plugin', async () => {
  const nav = consoleNav(true);
  nav.load('app/config-form.js');
  nav.run(`
    render = () => {};
    go('plugins', { address: true });
    const name = 'catalog-fixture';
    HU.extSel.plugins = 'p:' + name;
    const field = (key, ask) => ({
      key, kind: 'operation', available: true, actions: [{ id: 'run', render: 'button', call: { path: '/' + key, ask } }],
    });
    pcfModel({ name, steps: [], configFields: [
      field('direct', []),
      field('fixed', [{ key: 'topicId', topic: true, options: [{ value: 'top_fixed', label: 'Fixed topic' }] }]),
      field('dynamic', [{ key: 'topicId', topic: true }]),
    ] });
    const calls = [], catalog = Promise.withResolvers();
    hlFetch = async (method, path) => {
      calls.push(method + ' ' + path);
      return path === '/api/topics' ? catalog.promise : { state: 'done' };
    };
    const open = (f) => A.pcfOp({ p: name, f, a: 'run' });
  `);
  await nav.run("open('direct')");
  nav.run("open('fixed')");
  assert.equal(nav.run('S.dialog.fields[0].choices[0].value'), 'top_fixed');
  assert.deepEqual(Array.from(nav.run('calls')), ['POST /direct']);
  const pending = nav.run("S.dialog = null; open('dynamic')");
  nav.run("CF_STATES.delete(name); catalog.resolve([])");
  await pending;
  assert.equal(nav.run('S.dialog'), null);
  assert.deepEqual(Array.from(nav.run('calls')), ['POST /direct', 'GET /api/topics']);
});

test('config forms clear stored secrets and preserve member model linkages', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/plugin-form.js', 'app/config-form.js');
  nav.run(`
    render = () => {}; markDirty = () => {};
    const secret = { scope: 'plugin:secret', fields: [{ key: 'token', kind: 'secret', value: null, hasValue: true }] };
    cfModel(secret);
    A.cfOp({ op: 'clear', p: secret.scope, k: 'token' });
    const member = { scope: 'member-edit:one', commitMode: 'external', fields: [
      { key: 'model', kind: 'string', value: 'native', suggestions: [{ value: 'native', label: 'Native', fill: { contextWindow: '500000' }, allowedValues: { effort: ['low'] } }] },
      { key: 'effort', kind: 'select', value: 'high', default: '', options: [{ value: '', label: 'Default' }, { value: 'low', label: 'Low' }, { value: 'high', label: 'High' }] },
      { key: 'contextWindow', kind: 'string', value: '', default: '', inherited: 262144, readonly: true },
    ] };
    cfModel(member);
    INPUTS.cfIn({ target: { value: 'native', dataset: { p: member.scope, k: 'model' }, removeAttribute() {} } });
  `);
  assert.deepEqual(JSON.parse(nav.run("JSON.stringify(pcfUpdates(CF_STATES.get('plugin:secret')))")), { token: null });
  const rows = JSON.parse(nav.run("JSON.stringify(cfModel({ scope: 'member-edit:one', commitMode: 'external', fields: member.fields }).rows)")) as Record<string, any>[];
  assert.equal(rows.find((row) => row.key === 'effort')!.value, '');
  assert.deepEqual(rows.find((row) => row.key === 'effort')!.options.map((one: Record<string, any>) => one.value), ['', 'low']);
  assert.equal(rows.find((row) => row.key === 'contextWindow')!.value, '500000');
  const html = nav.run("configForm(cfModel({ scope: 'member-edit:one', commitMode: 'external', fields: member.fields }))");
  assert.match(html, /^<div class="group pcf" data-config-scope="member-edit:one">/);
  assert.match(html, /id="pcf-member-edit:one-contextWindow"[^>]*value="500000"[^>]*readonly/);
  assert.match(html, /class="combo"[^>]*>[\s\S]*data-act="comboOpen"[^>]*data-for="pcf-member-edit:one-model"/);
  assert.doesNotMatch(html, /<datalist\b/);
  assert.deepEqual(JSON.parse(nav.run("JSON.stringify(COMBO['pcf-member-edit:one-model'])")), [{ v: 'native', label: 'Native', sub: 'native' }]);
  assert.doesNotMatch(html, /<option value="">pcf\.choose<\/option><option value="">Default<\/option>/);
  assert.doesNotMatch(html, /<option value="">请选择<\/option><option value="">Default<\/option>/);

  const describedHtml = nav.run(`configForm(cfModel({
    scope: 'member-edit:help', commitMode: 'external',
    fields: [
      { key: 'command', label: 'Command', kind: 'string', value: 'codex', description: 'How to launch' },
      { key: 'model', label: 'Model', kind: 'string', value: 'm1', suggestions: [], refreshAction: 'hlMemberRefresh', refreshBusy: true, refreshTip: 'Loading models' },
    ],
  }))`) as string;
  assert.match(describedHtml, /class="help-q"[^>]*data-tip="How to launch"/);
  assert.doesNotMatch(describedHtml, /<div class="field-foot"><span>How to launch<\/span>/);
  assert.match(describedHtml, /class="combo"[^>]*>[\s\S]*aria-disabled="true"[^>]*data-tip="Loading models"[\s\S]*data-act="hlMemberRefresh"[^>]*aria-busy="true"[^>]*aria-label="[^"]+"/);
  assert.doesNotMatch(describedHtml, /<div class="field-foot">[\s\S]*hlMemberRefresh/);

  const errorHtml = nav.run(`configForm(cfModel({
    scope: 'member-edit:err', commitMode: 'external',
    fields: [
      { key: 'model', label: 'Model', kind: 'string', value: 'm1', suggestions: [], error: '503 upstream', refreshAction: 'hlMemberRefresh', refreshBusy: false },
    ],
  }))`) as string;
  assert.match(errorHtml, /data-act="hlMemberRefresh"/);
  assert.doesNotMatch(errorHtml, /aria-busy="true"/);
  assert.match(errorHtml, /<div class="field-foot">[\s\S]*503 upstream/);
});

test('member edit opens immediately, loads options asynchronously, preserves drafts, handles account races and saves while loading', async () => {
  const nav = consoleNav(true);
  nav.load('app/config-form.js');
  mountConsolePlugin(nav, 'prompt');
  nav.run(`
    render = () => {};
    markDirty = () => {};
    hlEnsure = () => {};
    getComputedStyle = () => ({ getPropertyValue: () => '#aabbcc' });
    document.documentElement = {};
    dialog = (spec) => { S.dialog = spec; };
    HL.members = [{
      id: 'pinion', kind: 'agent', name: 'Pinion', handle: 'pinion', adapter: 'devin', key: 'acct_a', enabled: true,
      options: { model: 'swe-2-high', effort: 'max', contextWindow: '500000' }, env: { FOO: 'bar' },
    }];
    HLP.adapters = [{ name: 'devin', title: 'Devin', capabilities: { keys: [], account: true, command: 'devin acp' } }];
    ENGINE_PARTS.memberCredentials = async () => [
      { id: 'acct_a', adapter: 'devin', name: 'Account A' },
      { id: 'acct_b', adapter: 'devin', name: 'Account B' },
    ];
    globalThis.__pending = new Map();
    globalThis.__saved = [];
    hlFetch = (method, path, body) => {
      if (method === 'GET' && path.startsWith('/api/prompts/persona')) return Promise.resolve({ text: 'Be helpful.', file: 'persona.md' });
      if (method === 'GET' && path.startsWith('/api/adapters/devin/options')) {
        let resolve, reject;
        const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
        globalThis.__pending.set(path, { resolve, reject });
        return promise;
      }
      if (method === 'POST' && path === '/api/members') {
        globalThis.__saved.push(body);
        return Promise.resolve(body);
      }
      return Promise.resolve(null);
    };
  `);

  // Opening edit displays dialog and editable model immediately before /options resolves.
  nav.run("globalThis.__openPromise = A.hlMemberEdit({ id: 'pinion' })");
  assert.equal(nav.run('S.dialog.body'), '');
  const initialModel = JSON.parse(nav.run("JSON.stringify(S.dialog.memberEdit.configDetail.fields.find((f) => f.key === 'model'))")) as Record<string, any>;
  assert.equal(initialModel.value, 'swe-2-high');
  assert.equal(initialModel.refreshAction, 'hlMemberRefresh');
  assert.equal(initialModel.refreshBusy, true);
  assert.equal(initialModel.description, undefined);

  // User types a custom model ID and edits name while acct_a is still pending, then switches to acct_b.
  nav.run(`
    S.dialog.memberConfigForm;
    INPUTS.cfIn({ target: { value: 'custom-hand-model', dataset: { p: S.dialog.memberEdit.configDetail.stateKey, k: 'model' }, removeAttribute() {} } });
    S.dialog.fields.find((f) => f.id === 'hl-m-name').value = 'Pinion Edited';
    globalThis.__switchPromise = CHANGES.hlMemberKey({ target: { value: 'acct_b' } });
  `);
  nav.run(`
    globalThis.__pending.get('/api/adapters/devin/options?key=acct_b').resolve([
      { key: 'command', label: '启动命令', kind: 'string', default: 'devin acp' },
      { key: 'model', label: 'Model', kind: 'string', default: '', suggestions: [
        { value: '', label: '默认' }, { value: 'b-model', label: 'B Model' },
      ] },
      { key: 'contextWindow', label: '上下文窗口', kind: 'string', default: '' },
    ]);
  `);
  await nav.run('globalThis.__switchPromise');
  // Late acct_a response must not overwrite acct_b.
  nav.run(`
    globalThis.__pending.get('/api/adapters/devin/options?key=acct_a').resolve([
      { key: 'model', label: 'Model', kind: 'string', default: '', suggestions: [
        { value: 'a-stale', label: 'A Stale' },
      ] },
    ]);
  `);
  await nav.run('globalThis.__openPromise');

  assert.equal(nav.run('S.dialog.memberEdit.key'), 'acct_b');
  const fieldOrder = JSON.parse(nav.run("JSON.stringify(S.dialog.fields.map((f) => f.id || (f.block && f.block.use)))")) as string[];
  assert.ok(fieldOrder.indexOf('configForm') > fieldOrder.indexOf('hl-m-key'));
  assert.ok(fieldOrder.indexOf('hl-m-persona') > fieldOrder.indexOf('configForm'));
  const settledModel = JSON.parse(nav.run("JSON.stringify(S.dialog.memberEdit.configDetail.fields.find((f) => f.key === 'model'))")) as Record<string, any>;
  assert.equal(settledModel.refreshBusy, false);
  assert.deepEqual(settledModel.suggestions.map((s: Record<string, any>) => s.value), ['', 'b-model']);
  nav.run('S.dialog.memberConfigForm');
  assert.equal(nav.run("cfValues(S.dialog.memberEdit.configDetail).model"), 'custom-hand-model');
  assert.equal(nav.run("cfValues(S.dialog.memberEdit.configDetail).contextWindow"), '');
  assert.equal(nav.run("S.dialog.fields.find((f) => f.id === 'hl-m-name').value"), 'Pinion Edited');

  // Manual refresh failure stops busy spinner and surfaces real error.
  nav.run("globalThis.__refreshErr = A.hlMemberRefresh()");
  assert.equal(nav.run("S.dialog.memberEdit.configDetail.fields.find((f) => f.key === 'model').refreshBusy"), true);
  nav.run("globalThis.__pending.get('/api/adapters/devin/options?key=acct_b&fresh=1').reject(new Error('cli offline'))");
  await nav.run('globalThis.__refreshErr');
  const failedModel = JSON.parse(nav.run("JSON.stringify(S.dialog.memberEdit.configDetail.fields.find((f) => f.key === 'model'))")) as Record<string, any>;
  assert.equal(failedModel.refreshBusy, false);
  assert.match(String(failedModel.error), /cli offline/);
  assert.equal(failedModel.refreshAction, 'hlMemberRefresh');

  // Saving while initial /options is still loading applies edited model/name and preserves undeclared options & env.
  nav.run(`
    globalThis.__pending.clear();
    globalThis.__open2 = A.hlMemberEdit({ id: 'pinion' });
    S.dialog.memberConfigForm;
    INPUTS.cfIn({ target: { value: 'saved-early-model', dataset: { p: S.dialog.memberEdit.configDetail.stateKey, k: 'model' }, removeAttribute() {} } });
    S.dialog.fields.find((f) => f.id === 'hl-m-name').value = 'Pinion Fast Save';
  `);
  await nav.run('S.dialog.on()');
  const savedWhileLoading = JSON.parse(nav.run('JSON.stringify(globalThis.__saved[0])')) as Record<string, any>;
  assert.equal(savedWhileLoading.name, 'Pinion Fast Save');
  assert.equal(savedWhileLoading.options.model, 'saved-early-model');
  assert.equal(savedWhileLoading.options.effort, 'max');
  assert.deepEqual(savedWhileLoading.env, { FOO: 'bar' });
});

test('member edit scopes retries to current account and settles credentials and options across dialogSubmit', async () => {
  const nav = consoleNav(true);
  nav.load('app/config-form.js');
  nav.run(`
    render = () => {};
    markDirty = () => {};
    hlEnsure = () => {};
    getComputedStyle = () => ({ getPropertyValue: () => '#aabbcc' });
    document.documentElement = {};
    dialog = (spec) => { S.dialog = spec; };
    HL.members = [{
      id: 'keyed', kind: 'agent', name: 'Keyed', handle: 'keyed', adapter: 'opencode', key: 'key_a', enabled: true,
      options: { model: 'A/one' }, env: {},
    }];
    HLP.adapters = [{ name: 'opencode', title: 'opencode', capabilities: { keys: ['openai'], account: false, command: 'opencode acp' } }];
    globalThis.__pending = new Map();
    globalThis.__posted = [];
    let releaseCreds;
    ENGINE_PARTS.memberCredentials = () => new Promise((resolve) => { releaseCreds = resolve; });
    globalThis.__releaseCreds = () => releaseCreds([
      { id: 'key_a', protocol: 'openai', name: 'Key A' },
      { id: 'key_b', protocol: 'openai', name: 'Key B' },
    ]);
    hlFetch = (method, path, body) => {
      if (method === 'GET' && path.startsWith('/api/prompts/persona')) return Promise.resolve(null);
      if (method === 'GET' && path.startsWith('/api/adapters/opencode/options')) {
        let resolve, reject;
        const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
        globalThis.__pending.set(path, { resolve, reject });
        return promise;
      }
      if (method === 'POST' && path === '/api/members') {
        globalThis.__posted.push(body);
        if (globalThis.__failSave) return Promise.reject(new Error('save rejected'));
        return Promise.resolve(body);
      }
      return Promise.resolve(null);
    };
  `);

  // Edge 2: Clearing model and submitting via real dialogSubmit while credentials are still loading
  // must wait for credentials, refuse empty model for API key, restore dialog, and never POST.
  nav.run(`
    globalThis.__open1 = A.hlMemberEdit({ id: 'keyed' });
    S.dialog.memberConfigForm;
    INPUTS.cfIn({ target: { value: '', dataset: { p: S.dialog.memberEdit.configDetail.stateKey, k: 'model' }, removeAttribute() {} } });
    globalThis.__submit1 = dialogSubmit();
  `);
  assert.equal(nav.run('S.dialog'), null);
  await Promise.resolve();
  nav.run('globalThis.__releaseCreds()');
  await nav.run('globalThis.__submit1');
  assert.equal(nav.run('globalThis.__posted.length'), 0);
  assert.ok(nav.run('S.dialog'));
  assert.match(String(nav.run('S.dialog.error')), /模型/);

  // Edge 3: Hand-entered model submits via dialogSubmit, options resolve during POST, then POST fails ->
  // restored dialog must have stopped spinning, populated choices, and kept the hand-entered draft.
  nav.run(`
    globalThis.__failSave = true;
    S.dialog.memberConfigForm;
    INPUTS.cfIn({ target: { value: 'private/draft', dataset: { p: S.dialog.memberEdit.configDetail.stateKey, k: 'model' }, removeAttribute() {} } });
    globalThis.__submit2 = dialogSubmit();
    globalThis.__pending.get('/api/adapters/opencode/options?key=key_a').resolve([
      { key: 'command', label: '启动命令', kind: 'string', default: 'opencode acp' },
      { key: 'model', label: '模型', kind: 'string', default: '', suggestions: [
        { value: '', label: '输入或选择模型 ID' },
        { value: 'A/one', label: 'A/one' },
        { value: 'A/two', label: 'A/two' },
      ] },
    ]);
  `);
  await nav.run('globalThis.__open1');
  await nav.run('globalThis.__submit2');
  assert.equal(nav.run('globalThis.__posted.length'), 1);
  assert.ok(nav.run('S.dialog'));
  assert.match(String(nav.run('S.dialog.error')), /save rejected/);
  const restoredModel = JSON.parse(nav.run("JSON.stringify(S.dialog.memberEdit.configDetail.fields.find((f) => f.key === 'model'))")) as Record<string, any>;
  assert.equal(restoredModel.refreshBusy, false);
  assert.deepEqual(restoredModel.suggestions.map((s: Record<string, any>) => s.value), ['', 'A/one', 'A/two']);
  nav.run('S.dialog.memberConfigForm');
  assert.equal(nav.run("cfValues(S.dialog.memberEdit.configDetail).model"), 'private/draft');

  // Edge 1: Switch from A (loaded) to B -> B fails with 400 -> click Refresh on B ->
  // while B's retry is in flight, choices must NOT leak A's models and hand-entered draft stays intact.
  nav.run("globalThis.__switchB = CHANGES.hlMemberKey({ target: { value: 'key_b' } })");
  nav.run("globalThis.__pending.get('/api/adapters/opencode/options?key=key_b').reject(new Error('B offline'))");
  await nav.run('globalThis.__switchB');
  nav.run("globalThis.__retryB = A.hlMemberRefresh()");
  const retryModel = JSON.parse(nav.run("JSON.stringify(S.dialog.memberEdit.configDetail.fields.find((f) => f.key === 'model'))")) as Record<string, any>;
  assert.equal(retryModel.refreshBusy, true);
  assert.deepEqual(retryModel.suggestions, []);
  nav.run('S.dialog.memberConfigForm');
  assert.equal(nav.run("cfValues(S.dialog.memberEdit.configDetail).model"), 'private/draft');
  nav.run("globalThis.__pending.get('/api/adapters/opencode/options?key=key_b&fresh=1').resolve([{ key: 'model', label: '模型', kind: 'string', default: '', suggestions: [{ value: 'B/only', label: 'B/only' }] }])");
  await nav.run('globalThis.__retryB');
  const settledB = JSON.parse(nav.run("JSON.stringify(S.dialog.memberEdit.configDetail.fields.find((f) => f.key === 'model'))")) as Record<string, any>;
  assert.equal(settledB.refreshBusy, false);
  assert.deepEqual(settledB.suggestions.map((s: Record<string, any>) => s.value), ['B/only']);
});

test('member edit keeps draft and settles in-flight options when persona save fails after member save', async () => {
  const nav = consoleNav(true);
  nav.load('app/config-form.js');
  mountConsolePlugin(nav, 'prompt');
  nav.run(`
    render = () => {};
    markDirty = () => {};
    hlEnsure = () => {};
    getComputedStyle = () => ({ getPropertyValue: () => '#aabbcc' });
    document.documentElement = {};
    dialog = (spec) => { S.dialog = spec; };
    HL.members = [{
      id: 'm_persona', kind: 'agent', name: 'Persona', handle: 'persona', adapter: 'devin', key: '', enabled: true,
      options: { model: 'old-model' }, env: {},
    }];
    HLP.adapters = [{ name: 'devin', title: 'Devin', capabilities: { keys: [], account: true, command: 'devin acp' } }];
    ENGINE_PARTS.memberCredentials = async () => [];
    globalThis.__pendingOpts = null;
    globalThis.__savedMembers = [];
    globalThis.__personaCalls = 0;
    globalThis.__failPersona = true;
    hlFetch = (method, path, body) => {
      if (method === 'GET' && path.startsWith('/api/prompts/persona')) return Promise.resolve({ text: 'old persona', file: 'persona.md' });
      if (method === 'GET' && path.startsWith('/api/adapters/devin/options')) {
        return new Promise((resolve) => { globalThis.__pendingOpts = resolve; });
      }
      if (method === 'POST' && path === '/api/members') {
        globalThis.__savedMembers.push(body);
        return Promise.resolve(body);
      }
      if (method === 'PUT' && path === '/api/prompts/file') {
        globalThis.__personaCalls++;
        if (globalThis.__failPersona) return Promise.reject(new Error('persona write failed'));
        return Promise.resolve({ ok: true });
      }
      return Promise.resolve(null);
    };
  `);

  nav.run("globalThis.__openP = A.hlMemberEdit({ id: 'm_persona' })");
  await Promise.resolve();
  await Promise.resolve();
  nav.run(`
    S.dialog.memberConfigForm;
    INPUTS.cfIn({ target: { value: 'private/with-persona', dataset: { p: S.dialog.memberEdit.configDetail.stateKey, k: 'model' }, removeAttribute() {} } });
    S.dialog.fields.find((f) => f.id === 'hl-m-persona').value = 'new persona';
    globalThis.__sub1 = dialogSubmit();
  `);
  await nav.run('globalThis.__sub1');
  assert.ok(nav.run('S.dialog'));
  assert.match(String(nav.run('S.dialog.error')), /persona write failed/);
  assert.equal(nav.run('S.dialog.memberEdit.closed'), false);
  assert.equal(nav.run("cfValues(S.dialog.memberEdit.configDetail).model"), 'private/with-persona');

  // Options arriving after persona failure must settle cleanly without losing the draft.
  nav.run(`
    globalThis.__pendingOpts([
      { key: 'model', label: 'Model', kind: 'string', default: '', suggestions: [{ value: 'catalog/a', label: 'Catalog A' }] },
    ]);
  `);
  await nav.run('globalThis.__openP');
  const modelAfterFail = JSON.parse(nav.run("JSON.stringify(S.dialog.memberEdit.configDetail.fields.find((f) => f.key === 'model'))")) as Record<string, any>;
  assert.equal(modelAfterFail.refreshBusy, false);
  assert.deepEqual(modelAfterFail.suggestions.map((s: Record<string, any>) => s.value), ['catalog/a']);
  assert.equal(nav.run("cfValues(S.dialog.memberEdit.configDetail).model"), 'private/with-persona');

  // Retrying save persists the same new model (never old-model), succeeds persona, closes edit and clears draft.
  nav.run('globalThis.__failPersona = false; globalThis.__sub2 = dialogSubmit();');
  await nav.run('globalThis.__sub2');
  assert.equal(nav.run('S.dialog'), null);
  const saved = JSON.parse(nav.run('JSON.stringify(globalThis.__savedMembers)')) as Record<string, any>[];
  assert.equal(saved.length, 2);
  assert.equal(saved[1]!.options.model, 'private/with-persona');
  assert.equal(nav.run('globalThis.__personaCalls'), 2);
  assert.equal(nav.run("CF_STATES.has('member-edit:m_persona:devin')"), false);
});


test('prompt persona field saves once, disappears while disabled, and never crosses dialogs', async () => {
  const nav = consoleNav(true);
  nav.load('app/config-form.js');
  mountConsolePlugin(nav, 'prompt');
  nav.run(`
    render = () => {
      globalThis.__renderCount = (globalThis.__renderCount || 0) + 1;
      if (S.dialog?.fields?.some((f) => f.id === 'hl-m-persona') && globalThis.__shownResolve) {
        const resolve = globalThis.__shownResolve;
        globalThis.__shownResolve = null;
        resolve(true);
      }
    };
    markDirty = () => {};
    hlEnsure = () => {};
    getComputedStyle = () => ({ getPropertyValue: () => '#aabbcc' });
    document.documentElement = {};
    dialog = (spec) => { S.dialog = spec; };
    HL.members = [
      { id: 'm_a', kind: 'agent', name: 'A', handle: 'a', adapter: 'devin', key: '', enabled: true, options: {}, env: {} },
      { id: 'm_b', kind: 'agent', name: 'B', handle: 'b', adapter: 'devin', key: '', enabled: true, options: {}, env: {} },
    ];
    HLP.adapters = [{ name: 'devin', title: 'Devin', capabilities: { keys: [], account: true, command: 'devin acp' } }];
    ENGINE_PARTS.memberCredentials = async () => [];
    globalThis.__personaReads = [];
    globalThis.__personaPuts = [];
    globalThis.__memberPosts = [];
    globalThis.__shown = () => new Promise((resolve) => { globalThis.__shownResolve = resolve; });
    hlFetch = (method, path, body) => {
      if (method === 'GET' && path.startsWith('/api/prompts/persona')) {
        return new Promise((resolve, reject) => globalThis.__personaReads.push({ path, resolve, reject }));
      }
      if (method === 'GET' && path.startsWith('/api/adapters/devin/options')) return Promise.resolve([]);
      if (method === 'POST' && path === '/api/members') {
        globalThis.__memberPosts.push(body);
        return Promise.resolve(body);
      }
      if (method === 'PUT' && path === '/api/prompts/file') {
        globalThis.__personaPuts.push(body);
        return Promise.resolve({ ok: true });
      }
      return Promise.resolve(null);
    };
  `);

  // Create mode never reads persona because the projected fields are just the stable base list.
  await nav.run("A.hlMemberAdd({ name: 'devin' })");
  nav.run('S.dialog.fields');
  assert.equal(nav.run('globalThis.__personaReads.length'), 0);
  nav.run('S.dialog = null');

  // Edit mode reads once, keeps the same mutable field object, and an unchanged CRLF value has no PUT.
  nav.run("globalThis.__openA = A.hlMemberEdit({ id: 'm_a' })");
  nav.run('S.dialog.fields');
  assert.equal(nav.run('globalThis.__personaReads.length'), 1);
  nav.run(`
    globalThis.__shownA = globalThis.__shown();
    globalThis.__personaReads[0].resolve({ text: 'alpha\\r\\nbeta\\r\\n', file: 'personas/a.md' });
  `);
  await nav.run('globalThis.__shownA');
  assert.equal(nav.run("S.dialog.fields.filter((f) => f && f.id === 'hl-m-persona').length"), 1);
  assert.equal(nav.run("S.dialog.fields.find((f) => f.id === 'hl-m-persona') === S.dialog.fields.find((f) => f.id === 'hl-m-persona')"), true);
  assert.equal(nav.run("S.dialog.fields.find((f) => f.id === 'hl-m-persona').value"), 'alpha\r\nbeta\r\n');
  assert.match(String(nav.run("S.dialog.fields.find((f) => f.id === 'hl-m-persona').help")), /personas\/a\.md/);
  await nav.run('dialogSubmit()');
  assert.equal(nav.run('S.dialog'), null);
  assert.equal(nav.run('globalThis.__personaPuts.length'), 0);

  // A dirty persona goes through the parent save path and its original is updated after a successful write.
  nav.run("globalThis.__openA2 = A.hlMemberEdit({ id: 'm_a' })");
  nav.run('S.dialog.fields');
  assert.equal(nav.run('globalThis.__personaReads.length'), 2);
  nav.run(`
    globalThis.__shownA2 = globalThis.__shown();
    globalThis.__personaReads[1].resolve({ text: 'alpha\\r\\nbeta\\r\\n', file: 'personas/a.md' });
  `);
  await nav.run('globalThis.__shownA2');
  nav.run(`
    globalThis.__fieldA = S.dialog.fields.find((f) => f.id === 'hl-m-persona');
    globalThis.__fieldA.value = 'changed\\npersona\\n';
  `);
  await nav.run('dialogSubmit()');
  assert.equal(nav.run('S.dialog'), null);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalThis.__personaPuts)')), [
    { edit: 'persona', member: 'm_a', text: 'changed\npersona\n' },
  ]);
  assert.equal(nav.run('globalThis.__fieldA.original'), 'changed\npersona\n');

  // Disabling the plugin removes the projected field from the open form, so its value cannot make a stale PUT.
  nav.run("globalThis.__openA3 = A.hlMemberEdit({ id: 'm_a' })");
  nav.run('S.dialog.fields');
  assert.equal(nav.run('globalThis.__personaReads.length'), 3);
  nav.run(`
    globalThis.__shownA3 = globalThis.__shown();
    globalThis.__personaReads[2].resolve({ text: 'before disable', file: 'personas/a.md' });
  `);
  await nav.run('globalThis.__shownA3');
  nav.run(`
    S.dialog.fields.find((f) => f.id === 'hl-m-persona').value = 'stale write';
    hlPluginRemove('prompt');
  `);
  assert.equal(nav.run("S.dialog.fields.some((f) => f && f.id === 'hl-m-persona')"), false);
  await nav.run('dialogSubmit()');
  assert.equal(nav.run('globalThis.__personaPuts.length'), 1);

  // Re-enabling registers the ordinary slot source again and reads through the fresh module instance.
  mountConsolePlugin(nav, 'prompt');
  nav.run("globalThis.__openA4 = A.hlMemberEdit({ id: 'm_a' })");
  nav.run('S.dialog.fields');
  assert.equal(nav.run('globalThis.__personaReads.length'), 4);
  nav.run(`
    globalThis.__shownA4 = globalThis.__shown();
    globalThis.__personaReads[3].resolve({ text: 'after enable', file: 'personas/a.md' });
  `);
  await nav.run('globalThis.__shownA4');
  assert.equal(nav.run("S.dialog.fields.find((f) => f.id === 'hl-m-persona').value"), 'after enable');

  // A late read for a closed dialog is kept with that dialog's context and never appears in the replacement form.
  nav.run(`
    S.dialog = null;
    globalThis.__openLate = A.hlMemberEdit({ id: 'm_a' });
    S.dialog.fields;
  `);
  assert.equal(nav.run('globalThis.__personaReads.length'), 5);
  nav.run(`
    S.dialog = null;
    globalThis.__openB = A.hlMemberEdit({ id: 'm_b' });
    S.dialog.fields;
  `);
  assert.equal(nav.run('globalThis.__personaReads.length'), 6);
  nav.run(`
    globalThis.__shownB = globalThis.__shown();
    globalThis.__personaReads[4].resolve({ text: 'late a', file: 'personas/a.md' });
  `);
  await nav.run('Promise.resolve()');
  assert.equal(nav.run("S.dialog.fields.some((f) => f && f.id === 'hl-m-persona')"), false);
  nav.run("globalThis.__personaReads[5].resolve({ text: 'current b', file: 'personas/b.md' })");
  await nav.run('globalThis.__shownB');
  assert.equal(nav.run("S.dialog.fields.find((f) => f.id === 'hl-m-persona').value"), 'current b');

  // With no current dialog, late success does not sync/draw and late failure is not reported as a form error.
  nav.run(`
    globalThis.__syncCount = 0;
    globalThis.__failCount = 0;
    dlgSync = () => { globalThis.__syncCount++; };
    hlFail = () => { globalThis.__failCount++; };
    S.dialog = null;
    globalThis.__openNullSuccess = A.hlMemberEdit({ id: 'm_a' });
    S.dialog.fields;
    S.dialog = null;
  `);
  assert.equal(nav.run('globalThis.__personaReads.length'), 7);
  await flushConsolePromises();
  nav.run('globalThis.__syncCount = 0; globalThis.__failCount = 0;');
  const rendersBeforeNull = nav.run('globalThis.__renderCount') as number;
  nav.run("globalThis.__personaReads[6].resolve({ text: 'null dialog success', file: 'personas/a.md' })");
  await flushConsolePromises();
  assert.equal(nav.run('globalThis.__syncCount'), 0);
  assert.equal(nav.run('globalThis.__renderCount'), rendersBeforeNull);
  assert.equal(nav.run('globalThis.__failCount'), 0);

  nav.run(`
    globalThis.__openNullFailure = A.hlMemberEdit({ id: 'm_a' });
    S.dialog.fields;
    S.dialog = null;
  `);
  assert.equal(nav.run('globalThis.__personaReads.length'), 8);
  await flushConsolePromises();
  nav.run('globalThis.__syncCount = 0; globalThis.__failCount = 0;');
  nav.run("globalThis.__personaReads[7].reject(new Error('persona offline'))");
  await flushConsolePromises();
  assert.equal(nav.run('globalThis.__syncCount'), 0);
  assert.equal(nav.run('globalThis.__failCount'), 0);
});

test('managed config fields save through their declared business operation', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/plugin-form.js', 'app/config-form.js');
  nav.run(`
    render = () => {}; markDirty = () => {};
    const sent = [];
    hlFetch = async (method, path, body) => { sent.push([method, path, body]); };
    hlConfigRefresh = async () => {};
    const managedGroup = { scope: 'plugin:memory', fields: [{ key: 'engine', kind: 'select', value: 'fts-tree', default: 'fts-tree',
      managedBy: 'memory.engine_select', managedCall: { method: 'POST', path: '/api/memory/engine', key: 'id' },
      options: [{ value: 'fts-tree', label: 'FTS' }, { value: 'embed', label: 'Embed' }] }] };
    cfModel(managedGroup);
    const compactHtml = configForm(cfModel(managedGroup));
    CHANGES.cfSel({ target: { value: 'embed', dataset: { p: managedGroup.scope, k: 'engine' }, removeAttribute() {} } });
  `);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(sent)')), [['POST', '/api/memory/engine', { id: 'embed' }]]);
  assert.doesNotMatch(nav.run('compactHtml'), /\[object Object\]/);
  assert.equal(nav.run("CF_STATES.get('plugin:memory').draft.engine"), undefined);
});

test('mixed config groups split ordinary patches from managed business saves', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/plugin-form.js', 'app/config-form.js');
  nav.run(`
    render = () => {}; markDirty = () => {};
    const sent = [];
    hlFetch = async (method, path, body) => { sent.push([method, path, body]); return { saved: true }; };
    hlConfigRefresh = async () => {};
    const mixed = { scope: 'plugin:mixed', fields: [
      { key: 'note', kind: 'string', value: 'old' },
      { key: 'engine', kind: 'select', value: 'fts', managedBy: 'memory.engine_select',
        managedCall: { method: 'POST', path: '/api/memory/engine', key: 'id' },
        options: [{ value: 'fts', label: 'FTS' }, { value: 'embed', label: 'Embed' }] },
    ] };
    cfModel(mixed);
    INPUTS.cfIn({ target: { value: 'new', dataset: { p: mixed.scope, k: 'note' }, removeAttribute() {} } });
    CHANGES.cfSel({ target: { value: 'embed', dataset: { p: mixed.scope, k: 'engine' }, removeAttribute() {} } });
  `);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(sent)')), []);
  await nav.run("pcfSave('plugin:mixed')");
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(sent)')), [
    ['PUT', '/api/config', { scope: 'plugin:mixed', updates: { note: 'new' } }],
    ['POST', '/api/memory/engine', { id: 'embed' }],
  ]);
});

test('operation results show their own label and errors without a runtime warning', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/plugin-form.js', 'app/config-form.js');
  nav.run(`
    render = () => {};
    const opField = { key: 'login', kind: 'operation', available: true, target: [],
      actions: [{ id: 'connect', label: '连接', render: 'button', next: 'disconnect', call: { path: '/connect', ask: [] } },
        { id: 'disconnect', label: '断开', render: 'button', call: { path: '/disconnect', ask: [] } }] };
    pcfModel({ name: 'runtime-result', steps: [], configFields: [opField] });
    const state = CF_STATES.get('runtime-result'), op = state.operations.get('login');
    hlFetch = async () => {
      // Simulate SSE plugin.changed flipping field.available to false before HTTP response resolves.
      op.field = Object.assign({}, opField, { available: false });
      return { state: 'done', saved: true, label: '已连接' };
    };
    var req = pcfOperationRequest(state, op, pcfOperationStep(op), opField.actions[0].call);
  `);
  await nav.run('req');
  assert.equal(nav.run("CF_STATES.get('runtime-result').operations.get('login').error"), '');
  assert.equal(nav.run("CF_STATES.get('runtime-result').operations.get('login').label"), '已连接');
  const html = nav.run("configForm(pcfModel({ name: 'runtime-result', steps: [], configFields: [CF_STATES.get('runtime-result').operations.get('login').field] }))") as string;
  assert.doesNotMatch(html, />undefined</);
  assert.doesNotMatch(html, /data-tone="warn"/);

  nav.run(`
    const st2 = CF_STATES.get('runtime-result'), op2 = st2.operations.get('login');
    pcfOperationResult(st2, op2, opField.actions[0], { state: 'error', label: '连接失败' });
  `);
  assert.equal(nav.run("CF_STATES.get('runtime-result').operations.get('login').error"), '连接失败');
});

test('percent config fields round-trip 0..1 storage through 0..100 inputs without duplicating presets', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/plugin-form.js', 'app/config-form.js');
  nav.run(`
    render = () => {};
    markDirty = () => {};
    hlConfigRefresh = async () => {};
    // 1. Member-style percent input (external commit, no presets): 0.8 -> display 80 -> type 72 -> store 0.72.
    const memberDetail = {
      scope: 'member-edit:m1', stateKey: 'member-edit:m1', commitMode: 'external',
      fields: [{ key: 'handoffAt', kind: 'number', unit: 'percent', value: 0.8, inherited: 0.85 }]
    };
    const m1 = cfModel(memberDetail);
    globalThis.__memberShown = { value: m1.rows[0].value, placeholder: m1.rows[0].placeholder };
    const inputEl = { tagName: 'INPUT', dataset: { p: 'member-edit:m1', k: 'handoffAt' }, value: '72', removeAttribute() {} };
    INPUTS.cfIn({ target: inputEl });
    globalThis.__memberSaved72 = cfValues(memberDetail).handoffAt;
    globalThis.__memberReopen72 = cfModel(Object.assign({}, memberDetail, {
      fields: [{ key: 'handoffAt', kind: 'number', unit: 'percent', value: 0.72, inherited: 0.85 }]
    })).rows[0].value;
    INPUTS.cfIn({ target: Object.assign({}, inputEl, { value: '1' }) });
    globalThis.__memberSaved1 = cfValues(memberDetail).handoffAt;
    INPUTS.cfIn({ target: Object.assign({}, inputEl, { value: '0' }) });
    globalThis.__memberSaved0 = cfValues(memberDetail).handoffAt;
    INPUTS.cfIn({ target: Object.assign({}, inputEl, { value: '100' }) });
    globalThis.__memberSaved100 = cfValues(memberDetail).handoffAt;

    // 2. System settings preset dropdown (plugin:handoff autoAt): 0.85 must appear exactly once.
    const handoffGroup = {
      scope: 'plugin:handoff', title: '会话续接',
      fields: [{ key: 'autoAt', kind: 'number', unit: 'percent', value: 0.85, default: 0.85, minimum: 0, maximum: 1, presets: [0, 0.7, 0.8, 0.85, 0.9, 0.95] }]
    };
    globalThis.__handoffHtml = configForm(cfModel(handoffGroup));
    globalThis.__sent = [];
    hlFetch = async (method, path, body) => { globalThis.__sent.push({ method, path, body }); return { saved: true }; };
    let customDlg = null;
    dialog = (d) => { customDlg = d; };
    CHANGES.cfSel({ target: { tagName: 'SELECT', dataset: { p: 'plugin:handoff', k: 'autoAt' }, value: '__custom__', removeAttribute() {} } });
    globalThis.__customDlg = customDlg;
    globalThis.__customHtml = configForm(cfModel(handoffGroup));
    globalThis.__customInitial = inlineEditState('cf-custom:plugin:handoff:autoAt')?.value;
    globalThis.__customSave = A.inlineEditCommit({ key: 'cf-custom:plugin:handoff:autoAt' }, { value: '72', dataset: { ieKey: 'cf-custom:plugin:handoff:autoAt' } });
  `);
  await nav.run('globalThis.__customSave');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalThis.__memberShown)')), { value: '80', placeholder: '85' });
  assert.equal(nav.run('globalThis.__memberSaved72'), 0.72);
  assert.equal(nav.run('globalThis.__memberReopen72'), '72');
  assert.equal(nav.run('globalThis.__memberSaved1'), 0.01);
  assert.equal(nav.run('globalThis.__memberSaved0'), 0);
  assert.equal(nav.run('globalThis.__memberSaved100'), 1);
  const handoffHtml = nav.run('globalThis.__handoffHtml') as string;
  assert.equal((handoffHtml.match(/<option[^>]*>85%<\/option>/g) || []).length, 1, 'preset 85% must not be duplicated');
  assert.equal((handoffHtml.match(/<option\b/g) || []).length, 7, '6 presets + custom option only');
  assert.equal(nav.run('globalThis.__customDlg'), null, 'custom value edits inline without a modal dialog');
  assert.match(nav.run('globalThis.__customHtml') as string, /inline-edit-num[^>]*value="85"/);
  assert.equal(nav.run('globalThis.__customInitial'), '85');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalThis.__sent)')), [
    { method: 'PUT', path: '/api/config', body: { scope: 'plugin:handoff', updates: { autoAt: '0.72' } } },
  ]);
});

test('partial config forms fall back to registry requiredNow when requiredWhen dependency is absent', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/plugin-form.js', 'app/config-form.js');
  const result = JSON.parse(nav.run(`
    const missingTrue = cfModel({
      scope: 'partial-a',
      fields: [{ key: 'dateFormat', kind: 'string', value: '', requiredWhen: { key: 'mode', value: 'custom' }, requiredNow: true }]
    });
    const missingFalse = cfModel({
      scope: 'partial-b',
      fields: [{ key: 'dateFormat', kind: 'string', value: '', requiredWhen: { key: 'mode', value: 'custom' }, requiredNow: false }]
    });
    const full = {
      scope: 'partial-c',
      fields: [
        { key: 'mode', kind: 'select', value: 'default', options: [{ value: 'default', label: '默认' }, { value: 'custom', label: '自定义' }] },
        { key: 'dateFormat', kind: 'string', value: '', requiredWhen: { key: 'mode', value: 'custom' }, requiredNow: false }
      ]
    };
    const beforeDraft = cfModel(full).rows[1].req;
    CF_STATES.get('partial-c').draft.mode = 'custom';
    const afterDraft = cfModel(full).rows[1].req;
    JSON.stringify({
      missingTrue: missingTrue.rows[0].req,
      missingFalse: missingFalse.rows[0].req,
      beforeDraft,
      afterDraft,
    });
  `));
  assert.deepEqual(result, { missingTrue: true, missingFalse: false, beforeDraft: false, afterDraft: true });
});

test('map config fields keep row identity and order across keystrokes, validate empty and duplicate keys, and reset on cancel', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/plugin-form.js', 'app/config-form.js');
  nav.run(`
    render = () => {};
    markDirty = () => {};
    focusField = () => {};
    hlConfigRefresh = async () => {};
    const detail = {
      scope: 'member-edit:m1:echo:', stateKey: 'member-edit:m1:echo:', commitMode: 'external',
      fields: [{ key: 'env', label: '环境变量', kind: 'map', value: { LANGUAGE_NAME: 'zh', REPORT_STYLE: 'plain' } }]
    };
    cfModel(detail);

    // Eye toggle must keep form clean while switching visibility.
    A.cfOp({ l: 'member-edit:m1:echo:|env', i: '0' });
    globalThis.__eyeDirty = cfDirty(detail.stateKey);
    globalThis.__eyeShown = cfModel(detail).rows[0].items[0].show;

    // Rename row 0 keystroke-by-keystroke and edit its value: row 1 must stay untouched in place.
    const emit = (idx, part, value) => INPUTS.cfListIn({
      target: { dataset: { draft: 'member-edit:m1:echo:|env:' + idx + ':' + part }, value }
    });
    emit(0, 'k', 'LANGUAGE_NAMEX');
    emit(0, 'k', 'LANGUAGE_NAMEXY');
    emit(0, 'v', 'zh-CN');
    globalThis.__afterRename = cfValues(detail).env;
    globalThis.__rowOrder = cfModel(detail).rows[0].items.map((r) => [r.k, r.v]);

    // Empty key must fail validation without losing rows.
    A.cfOp({ l: 'member-edit:m1:echo:|env', op: 'add' });
    try { cfValues(detail); globalThis.__emptyErr = ''; } catch (e) { globalThis.__emptyErr = e.message; }

    // Duplicate key must fail validation without overwriting earlier row.
    emit(2, 'k', 'REPORT_STYLE');
    emit(2, 'v', 'dup');
    try { cfValues(detail); globalThis.__dupErr = ''; } catch (e) { globalThis.__dupErr = e.message; }
    globalThis.__rowsDuringDup = cfModel(detail).rows[0].items.map((r) => [r.k, r.v]);

    // Cancel / reset discards draft and restores original rows.
    cfResetPrefix('member-edit:m1:');
    globalThis.__afterCancel = cfModel(detail).rows[0].items.map((r) => [r.k, r.v]);

    // Batch form map validation blocks PUT /api/config on duplicate/empty keys and submits assembled object once valid.
    globalThis.__batchPosts = [];
    hlFetch = async (method, path, body) => { globalThis.__batchPosts.push({ method, path, body }); return { saved: true }; };
    const batch = {
      scope: 'plugin:map-batch',
      fields: [{ key: 'headers', label: '请求头', kind: 'map', value: { A: '1', B: '2' } }]
    };
    cfModel(batch);
    INPUTS.cfListIn({ target: { dataset: { draft: 'plugin:map-batch|headers:0:k' }, value: 'B' } });
  `);
  await nav.run("pcfSave('plugin:map-batch')");
  const batchDupErr = nav.run("CF_STATES.get('plugin:map-batch').errors.headers") as string;
  const batchPostsBeforeFix = JSON.parse(nav.run('JSON.stringify(globalThis.__batchPosts)'));
  nav.run("INPUTS.cfListIn({ target: { dataset: { draft: 'plugin:map-batch|headers:0:k' }, value: 'A_NEW' } });");
  await nav.run("pcfSave('plugin:map-batch')");
  const batchPostsAfterFix = JSON.parse(nav.run('JSON.stringify(globalThis.__batchPosts)'));

  assert.equal(nav.run('globalThis.__eyeDirty'), false);
  assert.equal(nav.run('globalThis.__eyeShown'), true);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalThis.__afterRename)')), {
    LANGUAGE_NAMEXY: 'zh-CN',
    REPORT_STYLE: 'plain',
  });
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalThis.__rowOrder)')), [
    ['LANGUAGE_NAMEXY', 'zh-CN'],
    ['REPORT_STYLE', 'plain'],
  ]);
  assert.match(nav.run('globalThis.__emptyErr') as string, /空键名/);
  assert.match(nav.run('globalThis.__dupErr') as string, /重复键名：REPORT_STYLE/);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalThis.__rowsDuringDup)')), [
    ['LANGUAGE_NAMEXY', 'zh-CN'],
    ['REPORT_STYLE', 'plain'],
    ['REPORT_STYLE', 'dup'],
  ]);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalThis.__afterCancel)')), [
    ['LANGUAGE_NAME', 'zh'],
    ['REPORT_STYLE', 'plain'],
  ]);
  assert.match(batchDupErr, /重复键名：B/);
  assert.deepEqual(batchPostsBeforeFix, []);
  assert.deepEqual(batchPostsAfterFix, [
    { method: 'PUT', path: '/api/config', body: { scope: 'plugin:map-batch', updates: { headers: '{"A_NEW":"1","B":"2"}' } } },
  ]);
});

test('dialog textarea fields stack their label above the control', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/overlays.js');
  const area = nav.run("dlgField({ id: 'fixture-body', label: '内容', area: true, rows: 12, value: '正文' })") as string;
  assert.match(area, /<div class="field field-stack">/);
  assert.match(area, /<textarea[^>]*rows="12"/);
  const input = nav.run("dlgField({ id: 'fixture-name', label: '名称', value: '标题' })") as string;
  assert.match(input, /<div class="field">/);
  assert.doesNotMatch(input, /field-stack/);
});

test('dialog switch fields reuse standard form field layout', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/overlays.js');
  const html = nav.run("dlgField({ id: 'plan-suspended', label: '暂时挂起', type: 'switch', value: false, help: '挂起后暂停提醒', foot: '可随时恢复' })") as string;
  assert.match(html, /^<div class="field">/);
  assert.doesNotMatch(html, /class="row setting"/);
  assert.match(html, /<label for="plan-suspended">暂时挂起/);
  assert.match(html, /<button type="button" class="switch" role="switch" aria-checked="false" aria-label="暂时挂起" data-act="toggle" id="plan-suspended"[^>]*data-path="dlgf\.\{id\}\.value"[^>]*data-id="plan-suspended"/);
  assert.match(html, /<div class="field-foot">可随时恢复<\/div>/);
});

test('plugin forms render read-only controls and save only the editable fields', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/plugin-form.js', 'app/config-form.js');
  const { manifest } = readPluginPackage(fileURLToPath(new URL('./fixtures/plugin-config/', import.meta.url)));
  const detail = {
    name: manifest!.pluginId,
    steps: [],
    configFields: manifest!.configuration!.map((field) => ({ ...field, currentValue: null })),
  };
  const html = nav.run(`const fixture = ${JSON.stringify(detail)}; configForm(pcfModel(fixture));`);
  for (const key of ['fixedText', 'fixedSize', 'fixedUrl', 'fixedRows-0-name']) {
    const control = html.match(new RegExp('<input[^>]*id="pcf-config-fixture-' + key + '"[^>]*>'))?.[0];
    assert.ok(control, key);
    assert.match(control, / readonly\b/, key);
    assert.doesNotMatch(control, /data-input=/, key);
  }
  assert.match(html, /<input[^>]*id="pcf-config-fixture-endpoint"[^>]*data-input="cfIn"/);
  assert.match(html, /<input[^>]*id="pcf-config-fixture-targets-0-policy"[^>]*data-input="cfRecIn"/);
  assert.match(html, /<button[^>]*data-for="pcf-config-fixture-fixedMode"[^>]* disabled/);
  assert.match(html, /<button disabled[^>]*role="switch"[^>]*data-k="fixedActive"/);
  assert.match(html, /class="chip mono">first<\/span><span class="chip mono">second<\/span>/);
  assert.match(html, /class="chip mono">locked<\/span>/);
  assert.doesNotMatch(html, /data-op="(?:recAdd|recDel)"[^>]*data-k="(?:fixedRows|fixedEmptyRows)"/);
  assert.doesNotMatch(html, /Fixed preset/);
  assert.match(html, /data-op="recAdd"[^>]*data-k="targets"/);
  assert.match(html, /<span class="muted">[^<]+<\/span>/, 'an empty read-only record list shows an empty state');

  nav.run(`
    render = () => {};
    markDirty = () => {};
    const name = fixture.name;
    const configState = CF_STATES.get(name);
    function update(k, value, handler = INPUTS.pcfIn) {
      handler({ target: { value, dataset: { p: name, k }, removeAttribute() {} } });
    }
    update('fixedText', 'edited');
    update('fixedMode', 'elsewhere', CHANGES.pcfSel);
    INPUTS.pcfListIn({ target: { dataset: { draft: name + '|fixedTags:0' }, value: 'edited' } });
    update('fixedRows#0#name', 'edited');
    A.pcfOp({ p: name, k: 'fixedActive', op: 'bool' });
    A.pcfOp({ p: name, k: 'fixedRows', op: 'recDel', i: 0 });
    A.pcfOp({ p: name, k: 'fixedEmptyRows', op: 'recAdd' });
    A.pcfOp({ l: name + '|fixedTags', op: 'add' });
  `);
  assert.equal(nav.run('JSON.stringify(configState.draft)'), '{}');
  assert.equal(nav.run("pcfSet(configState, 'fixedText', 'stale draft'); pcfDirty(name)"), false);
  assert.equal(nav.run("pcfModel(fixture).rows.find(row => row.key === 'fixedText').value"), 'Fixed');
  await nav.run(`
    const submitted = [];
    hlFetch = async (method, path, body) => { submitted.push({ method, path, body }); return fixture; };
    update('endpoint', 'https://example.test/edited');
    update('token', 'test-plugin-token');
    update('targets#0#name', 'Edited', INPUTS.pcfRecIn);
    pcfSave(name);
  `);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(submitted)')), [{
    method: 'PUT',
    path: '/api/config',
    body: { scope: 'config-fixture', updates: { endpoint: 'https://example.test/edited', token: 'test-plugin-token', targets: '[{"name":"Edited","policy":"static"}]' } },
  }, {
    method: 'GET',
    path: '/api/config',
  }]);
  assert.equal(nav.run('pcfDirty(name)'), false);
});

test('plugin changes refresh the plugin index without a detail singleton', () => {
  const nav = consoleNav(true);
  assert.deepEqual(JSON.parse(nav.run(`
    const listeners = new Map();
    let refreshes = 0;
    hlPluginIndexRefresh = () => { refreshes++; };
    hlPluginListen({ addEventListener: (event, fn) => listeners.set(event, fn) });
    const changed = (name) => listeners.get('plugin.changed')({ data: JSON.stringify({ name, kind: 'reloaded' }) });
    changed('other-plugin');
    changed('config-fixture');
    JSON.stringify({ detail: HLP.pluginDetail || null, refreshes });
  `)), { detail: null, refreshes: 2 });
});

function cardNav() {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/icons.js', 'pdl/library/identity.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js',
    'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/blocks.js', 'pdl/library/rows.js');
  nav.run(`
    PDL_SLOTS['chat.card'] = pdl.slots['chat.card'];
    render = () => {};
  `);
  mountConsolePlugin(nav, 'cards');
  mountConsolePlugin(nav, 'inbox');
  nav.run(`
    delete ENGINE_PARTS.pluginLoad;
    const cardsEvents = PLUG_INDEX.get('cards').ui.events;
    const approval = {
      id: 'msg_first', to: ['owner'],
      parts: [{ type: 'card', kind: 'approval', title: '请求安装插件', state: 'pending', rev: 0, items: [{
        id: 'install.1', title: 'host.plugin_install', detail: '原有说明',
        fields: [{ label: '理由', value: '准备 <测试>' }, { label: '风险', value: '覆盖已有代码', tone: 'warn' }],
        code: { label: '操作参数（JSON）', text: JSON.stringify({ source: '<code> & @literal' }, null, 2) }
      }] }]
    };
    const cardModel = (message) => hlPartPrimary(message) || hlPartInlines(message, message.parts || [])[0] || null;
    const drawCard = (message) => {
      const model = cardModel(message);
      return pvBlocks(pdlTyped('chat.card', model.kind).blocks, model, model);
    };
    render = () => {};
  `);
  return nav;
}

function assertReadonlyChoices(html: string, role: 'radio' | 'checkbox', checked: boolean[]) {
  const tags = html.match(new RegExp(`<[^>]+ role="${role}"[^>]*>`, 'g')) ?? [];
  assert.deepEqual(tags.map((tag) => tag.includes('aria-checked="true"')), checked);
  for (const tag of tags) {
    assert.match(tag, /aria-readonly="true"/);
    assert.doesNotMatch(tag, /data-act=|tabindex=|\bdisabled\b|^<button\b/);
  }
}

function openCardResult(run: (source: string) => unknown, expression: string) {
  const collapsed = run(expression) as string;
  assert.doesNotMatch(collapsed, /role="(radio|checkbox)"|<textarea/);
  const key = collapsed.match(/data-f="result" data-k="([^"]+)" aria-expanded="false"/)![1];
  const toggle = `A.fold({ f: 'result', k: ${JSON.stringify(key)} })`;
  run(toggle);
  const expanded = run(expression) as string;
  assert.match(expanded, /data-f="result"[^>]*aria-expanded="true"/);
  run(toggle);
  return { collapsed, expanded };
}

test('answered choice cards fold their options and open the original controls with the saved read-only response', () => {
  const { run } = cardNav();
  assert.equal(run('PDL_SCHEMA.choices.ro'), 1);
  run(`
    HL.owner.name = 'Lang';
    const request = { type: 'card', kind: 'choice', title: '选一项', state: 'pending', rev: 0,
      options: [{ id: 'a', label: '甲', detail: '甲的说明' }, { id: 'b', label: '乙' }, { id: 'c', label: '丙' }] };
    const choice = { id: 'msg_choice', topicId: 'top_c', to: ['owner'], parts: [request] };
    HL.topic = { id: 'top_c', messages: [choice], live: {} };
    A['plugin:cards/pick']({ card: choice.id, v: 'b' });
    INPUTS['plugin:cards/type']({ target: { dataset: { card: choice.id }, value: '本地草稿' } });
    const show = (picked, multi = false, text) => drawCard({ ...choice, parts: [{
      ...request, state: 'answered', multi, rev: 1, answer: { by: 'owner', at: 1, picked, text }
    }] });
  `);
  const pending = run('drawCard(choice)') as string;
  assert.equal(pending.match(/role="radio"[^>]+data-act="plugin:cards\/pick"/g)?.length, 3);
  assert.match(pending, /<textarea[^>]+data-input="plugin:cards\/type"/);
  const { collapsed: closedSingle, expanded: single } = openCardResult(run, "show(['a'])");
  assert.match(closedSingle, /Lang 选了「甲」/);
  assert.doesNotMatch(closedSingle, /甲的说明|本地草稿/);
  assertReadonlyChoices(single, 'radio', [true, false, false]);
  assert.match(single, /甲的说明/);
  assert.doesNotMatch(single, /本地草稿|<textarea/);

  const { collapsed: closedMulti, expanded: multi } = openCardResult(run, `show(['a', 'c'], true, '保留 <正文>\\n第二行')`);
  assert.doesNotMatch(closedMulti, /第二行|甲的说明/);
  assertReadonlyChoices(multi, 'checkbox', [true, false, true]);
  const input = multi.match(/<textarea\b[^>]*>/)![0];
  assert.match(input, /\breadonly\b/);
  assert.doesNotMatch(input, /data-(act|input|on-enter)=/);
  assert.match(multi, /保留 &lt;正文&gt;\n第二行<\/textarea>/);
  assert.equal(multi.match(/第二行/g)?.length, 1);
  assert.doesNotMatch(multi, /plugin:cards\/(pick|send)|本地草稿/);

  const { expanded: textOnly } = openCardResult(run, "show([], false, '自己答')");
  assertReadonlyChoices(textOnly, 'radio', [false, false, false]);
  assert.match(textOnly, /Lang 已答[\s\S]*自己答<\/textarea>/);
  assertReadonlyChoices(run("drawCard({ ...choice, id: 'msg_other', to: ['other'] })"), 'radio', [false, false, false]);
});

test('answered approvals with alternatives fold the options and open them with the approved choice and note', () => {
  const { run } = cardNav();
  run(`
    HL.owner.name = 'Lang';
    const answered = { ...approval, parts: [{
      ...approval.parts[0], state: 'answered', rev: 1,
      options: [{ id: 'a', label: '先核对' }, { id: 'b', label: '安装新版本' }],
      answer: { by: 'owner', at: 1, approved: true, picked: ['b'], text: '装完再核对' }
    }] };
  `);
  const { collapsed, expanded } = openCardResult(run, 'drawCard(answered)');
  assert.match(collapsed, /Lang 已同意 · 安装新版本/);
  assert.doesNotMatch(collapsed, /装完再核对|先核对/);
  assertReadonlyChoices(expanded, 'radio', [false, true]);
  assert.match(expanded, /<textarea[^>]+readonly[^>]*>装完再核对<\/textarea>/);
  assert.doesNotMatch(expanded, /plugin:cards\/(pick|approve|type)/);
});

test('approval cards show facts with a warning and expand exact parameters independently', () => {
  const nav = cardNav();
  const closed = nav.run('drawCard(approval)') as string;
  assert.match(closed, />host\.plugin_install</);
  assert.doesNotMatch(closed, /1\. host\.plugin_install/);
  assert.match(closed, /原有说明/);
  assert.match(closed, /<dt data-tip="理由">理由<\/dt><dd>准备 &lt;测试&gt;<\/dd>/);
  assert.match(closed, /<dt data-tip="风险">风险<\/dt><dd><span class="vw-t-warn">覆盖已有代码<\/span><\/dd>/);
  assert.match(closed, /aria-expanded="false"[^>]*>.*操作参数（JSON）/);
  assert.doesNotMatch(closed, /<pre|@literal/);

  const singleLine = nav.run(`
    HL.members = [{ id: 'mem_ann', name: 'Ann', kind: 'agent' }];
    drawCard({
      id: 'msg_single', to: ['owner'],
      parts: [{ type: 'card', kind: 'approval', title: '复核候选提交', by: 'mem_ann', state: 'pending', rev: 0, items: [{
        id: '1', fields: [{ label: '理由', value: '修复缓存' }],
        code: { label: '操作参数（JSON）', text: '{}' }
      }] }]
    });
  `) as string;
  assert.match(singleLine, /<div class="vw-card"><div class="vw-card-t">Ann 提请：复核候选提交<\/div><dl class="kvg">/);
  assert.equal((singleLine.match(/Ann/g) ?? []).length, 1);
  assert.match(singleLine, /<dt data-tip="理由">理由<\/dt><dd>修复缓存<\/dd>/);

  const button = closed.match(/<button\b[^>]*data-path="folds\.card-code:[^"]+"[^>]*>/)![0];
  const path = button.match(/data-path="([^"]+)"/)![1];
  nav.run(`A.toggle({ path: ${JSON.stringify(path)}, values: 'true|false', cast: 'bool' })`);
  const opened = nav.run('drawCard(approval)') as string;
  assert.match(opened, /aria-expanded="true"[^>]*>.*操作参数（JSON）/);
  assert.match(opened, /<pre class="vw-code mono">\{\n  &quot;source&quot;: &quot;&lt;code&gt; &amp; @literal&quot;\n\}<\/pre>/);
  assert.doesNotMatch(nav.run("drawCard({ ...approval, id: 'msg_second' })"), /<pre/);
  nav.run(`A.toggle({ path: ${JSON.stringify(path)}, values: 'true|false', cast: 'bool' })`);
  assert.doesNotMatch(nav.run('drawCard(approval)'), /<pre/);
});

test('approval cards show the decision, then execution and any step results in both languages', () => {
  const { run } = cardNav();
  run(`
    HL.owner.name = 'Lang';
    const request = approval.parts[0];
    const firstStep = { ...request.items[0], result: { ok: true, text: '已安装' } };
    const approved = {
      ...request, state: 'answered', rev: 2, answer: { by: 'owner', approved: true, at: 1, text: '按说明执行' },
      items: [firstStep], outcome: { ok: true, text: '已执行' }
    };
    const rejected = { ...request, state: 'answered', rev: 1, answer: { by: 'owner', approved: false, at: 1, text: '暂缓' } };
    const partial = {
      ...approved,
      items: [firstStep, { id: 'check', title: '核对版本', result: { ok: false, text: '版本不符' } }, { id: 'publish', title: '发布' }],
      outcome: { ok: false, text: '核对失败' }
    };
    const show = (card) => drawCard({ ...approval, parts: [card] });
  `);
  function assertOrder(html: string, ...texts: string[]) {
    let from = 0;
    for (const text of texts) {
      const at = html.indexOf(text, from);
      assert.notEqual(at, -1, `expected ${text} after position ${from}`);
      from = at + text.length;
    }
  }

  const single = run('show(approved)') as string;
  assertOrder(single, '>host.plugin_install<', '原有说明', '准备 &lt;测试&gt;', '操作参数（JSON）', 'Lang 已同意：按说明执行', '>已完成：已执行<');
  assert.match(single, /aria-expanded="false"[^>]*>.*操作参数（JSON）/);
  assert.equal(single.match(/class="status"/g)?.length, 1);
  assert.doesNotMatch(single, /已安装/);
  assert.match(run('show({ ...approved, outcome: undefined })') as string, /Lang 已同意：按说明执行[\s\S]*>已完成：已安装</);

  const denied = run('show(rejected)') as string;
  assertOrder(denied, '操作参数（JSON）', 'Lang 已拒绝：暂缓');
  assert.equal(denied.match(/class="status"/g)?.length, 1);
  assert.doesNotMatch(denied, /class="notice"/);

  const multi = run('show(partial)') as string;
  assertOrder(multi, '>1. host.plugin_install<', '>2. 核对版本<', '>3. 发布<', 'Lang 已同意：按说明执行', '>失败：核对失败<', '1. host.plugin_install — 已完成：已安装', '2. 核对版本 — 失败：版本不符');
  assert.deepEqual([...multi.matchAll(/class="status" data-tone="(\w+)"><span class="status-t">([^<]+)<\/span>/g)].map(([, tone, text]) => [tone, text]), [
    ['ok', 'Lang 已同意：按说明执行'],
    ['ok', '1. host.plugin_install — 已完成：已安装'],
    ['danger', '2. 核对版本 — 失败：版本不符'],
  ]);

  run("hlApplyLang('en')");
  assertOrder(run('show(approved)'), 'Lang approved: 按说明执行', '>Completed: 已执行<');
  assert.match(run('show(rejected)'), /Lang rejected: 暂缓/);
  assertOrder(run('show(partial)'), 'Lang approved: 按说明执行', '>Failed: 核对失败<', '1. host.plugin_install — Completed: 已安装', '2. 核对版本 — Failed: 版本不符');
});

test('quorum approval cards show waiting signers with avatars and de-emphasize direct owner actions', () => {
  const { run } = cardNav();
  run(`
    HL.members = [
      { id: 'mem_vela', name: 'Vela', handle: 'astra', kind: 'agent', avatarPath: '/avatars/vela.svg', tint: 2 },
      { id: 'mem_clay', name: 'Clay', handle: 'clay', kind: 'agent', tint: 4 }
    ];
    const base = {
      type: 'card', kind: 'approval', title: '复核候选提交', by: 'mem_clay', state: 'pending', rev: 0,
      approve: '批准并执行', reject: '不批准',
      items: [{ id: '1', fields: [{ label: '理由', value: '优化会签卡' }] }]
    };
    const show = (extra, to = ['owner']) => drawCard({ id: 'msg_q', to, parts: [{ ...base, ...extra }] });
  `);

  const single = run("show({ quorum: { need: 1, who: ['mem_vela'], openedAt: 100 } })") as string;
  assert.match(single, /等待 <span class="who-line" data-tip="Vela @astra"><span class="avatar av-s"[^>]*data-live="mem_vela"[^>]*><\/span><span class="who-name"[^>]*>Vela<\/span><\/span> 审批/);
  assert.doesNotMatch(single, /@astra<\/span>/);
  assert.match(single, />直接拒绝<\/button>/);
  assert.match(single, />直接批准<\/button>/);
  assert.doesNotMatch(single, /data-primary|批准并执行|成员会签 0\/1|可签名/);
  assert.equal(run("cardModel({ id: 'msg_q', to: ['owner'], parts: [{ ...base, quorum: { need: 1, who: ['mem_vela'], openedAt: 100 } }] }).quorumWaitText"), '等待 Vela 审批');

  const multi = run("show({ quorum: { need: 2, who: ['mem_vela', 'mem_clay'], openedAt: 100 } })") as string;
  assert.match(multi, /等待 <span class="who-line" data-tip="Vela @astra">[\s\S]*Vela[\s\S]*<span class="who-line" data-tip="Clay @clay">[\s\S]*Clay[\s\S]*审批（0\/2）/);
  assert.doesNotMatch(multi, /data-primary/);

  const partial = run("show({ quorum: { need: 2, who: ['mem_vela', 'mem_clay'], openedAt: 100 }, signs: [{ by: 'mem_vela', approved: true, text: '已核对' }] })") as string;
  assert.match(partial, /等待 <span class="who-line" data-tip="Clay @clay">[\s\S]*Clay<\/span><\/span> 审批（1\/2）/);
  assert.doesNotMatch(partial, /等待 [\s\S]*Vela[\s\S]*审批|data-primary/);
  assert.match(partial, /Vela 赞成：已核对/);

  const blocked = run("show({ quorum: { need: 2, who: ['mem_vela', 'mem_clay'], openedAt: 100, blocked: 'Vela 反对：有风险' } })") as string;
  assert.match(blocked, />不批准<\/button>/);
  assert.match(blocked, /\bdata-primary\b[^>]*>批准并执行<\/button>/);
  assert.match(blocked, /成员会签 0\/2：Vela 反对：有风险/);
  assert.doesNotMatch(blocked, /直接批准|直接拒绝/);

  const quietWindow = run("show({ quorum: { need: 2, who: [] } })") as string;
  assert.match(quietWindow, /\bdata-primary\b[^>]*>批准并执行<\/button>/);
  assert.doesNotMatch(quietWindow, /直接批准|直接拒绝/);

  const normalOwner = run('show({})') as string;
  assert.match(normalOwner, />不批准<\/button>/);
  assert.match(normalOwner, /\bdata-primary\b[^>]*>批准并执行<\/button>/);

  const nonOwner = run("show({ quorum: { need: 1, who: ['mem_vela'], openedAt: 100 } }, ['other'])") as string;
  assert.match(nonOwner, /等待 <span class="who-line" data-tip="Vela @astra">[\s\S]*Vela[\s\S]*审批/);
  assert.doesNotMatch(nonOwner, /直接批准|在等/);

  run(`
    const topicQ = { id: 'top_q', title: '卡片', parentId: null, refs: [], topicRefs: [], live: {} };
    HL.topics.set(topicQ.id, topicQ);
    HL.topic = topicQ;
    cardsEvents['cards.changed']([
      { id: 'msg_q1', topicId: 'top_q', from: { kind: 'system', id: 'host-api' }, to: ['owner'], createdAt: 1000,
        parts: [{ ...base, quorum: { need: 1, who: ['mem_vela'], openedAt: 100 } }] },
      { id: 'msg_q2', topicId: 'top_q', from: { kind: 'system', id: 'host-api' }, to: ['owner'], createdAt: 2000,
        parts: [{ ...base }] },
    ]);
  `);
  const inboxSubs = run("VM['plugin:inbox/drawer']().groups[0].items.map(item => item.sub)") as string[];
  assert.match(inboxSubs[0]!, /^等待 Vela 审批/);
  assert.match(inboxSubs[1]!, /^等你批准/);
  const newsTexts = run("hlNewsItems(HL.topic, id => hlIdentity(id)?.name || id).map(item => item.text)") as string[];
  assert.match(newsTexts[0]!, /等待 Vela 审批/);
  assert.match(newsTexts[1]!, /等你批准/);

  run("hlApplyLang('en')");
  const enSingle = run("show({ quorum: { need: 1, who: ['mem_vela'], openedAt: 100 } })") as string;
  assert.match(enSingle, /Waiting for <span class="who-line" data-tip="Vela @astra">[\s\S]*Vela[\s\S]* to approve/);
  assert.match(enSingle, />Reject directly<\/button>/);
  assert.match(enSingle, />Approve directly<\/button>/);
  const enPartial = run("show({ quorum: { need: 2, who: ['mem_vela', 'mem_clay'], openedAt: 100 }, signs: [{ by: 'mem_vela', approved: true, text: 'ok' }] })") as string;
  assert.match(enPartial, /Waiting for <span class="who-line" data-tip="Clay @clay">[\s\S]*Clay[\s\S]* to approve \(1\/2\)/);
});

test('permission cards share approval facts, payload disclosure and decision styles', () => {
  const { run } = cardNav();
  const pending = run(`
    HL.owner.name = 'Lang';
    const call = {
      type: 'card', kind: 'choice.ask', ask: 'req', title: '执行命令', state: 'pending', rev: 0, other: false,
      items: [{ id: 'req', fields: [{ label: '工作目录', value: '/refs/a' }],
        code: { label: '命令', text: 'echo ' + 'long '.repeat(150) + 'end' } }],
      options: [{ id: 'yes', label: '允许一次' }, { id: 'no', label: '拒绝' }],
      data: { kinds: { yes: 'allow_once', no: 'reject_once' } }
    };
    const showAsk = (card) => drawCard({ ...approval, status: 'processing', parts: [card] });
    const decided = (id) => showAsk({ ...call, state: 'answered', answer: { by: 'owner', at: 1, picked: [id] } });
    showAsk(call);
  `) as string;
  assert.match(pending, /执行命令[\s\S]*工作目录[\s\S]*\/refs\/a[\s\S]*aria-expanded="false"[^>]*>.*命令/);
  assert.doesNotMatch(pending, /<pre|long long/);
  assert.match(pending, /data-primary[^>]*data-act="plugin:cards\/permission"[^>]*data-option="yes"/);
  assert.match(pending, /data-act="plugin:cards\/permission"[^>]*data-option="no"/);
  const path = pending.match(/data-path="(folds\.card-code:[^"]+)"/)![1];
  run(`A.toggle({ path: ${JSON.stringify(path)}, values: 'true|false', cast: 'bool' })`);
  assert.match(run('showAsk(call)'), /<pre[^>]*>echo (long ){150}end<\/pre>/);
  const approved = run("decided('yes')") as string;
  const rejected = run("decided('no')") as string;
  assert.match(approved, /data-status="approved"[\s\S]*Lang 已同意：允许一次/);
  assert.match(rejected, /data-status="rejected"[\s\S]*Lang 已拒绝：拒绝/);
  assert.doesNotMatch(rejected, /plugin:cards\/permission/);
});

test('a late approval answer response keeps the execution update already shown', () => {
  const { run } = cardNav();
  const html = run(`
    const sent = { ...approval, topicId: 'top_card' };
    const answer = { ...sent.parts[0], rev: 1, state: 'answered', answer: { by: 'owner', approved: true, at: 1 } };
    const completed = { ...answer, rev: 2, outcome: { ok: true, text: '已执行' } };
    HL.topic = { id: sent.topicId, messages: [sent], live: {} };
    hlUpdateMessage(HL.topic, { ...sent, parts: [completed] });
    cardsEvents['message.changed']({ message: { ...sent, parts: [completed] } });
    hlUpdateMessage(HL.topic, { ...sent, parts: [answer] });
    cardsEvents['message.changed']({ message: { ...sent, parts: [answer] } });
    drawCard(HL.topic.messages[0]);
  `) as string;
  assert.match(html, /已同意[\s\S]*>已完成：已执行</);
});

for (const scenario of ['result-first', 'answer-first', 'failure', 'observer'] as const) {
  test(`an approval opens the chosen address only on its answering page after success (${scenario})`, async () => {
    const { run } = cardNav();
    run(`
      const opened = [];
      A.hlGo = ({ a }) => opened.push(a);
      location.hash = '#chat-top_source';
      const source = { ...approval.parts[0], options: [{ id: 'archive', label: '归档并转过去', open: '#chat-top_target' }] };
      const message = { ...approval, topicId: 'top_source', seq: 1, parts: [source] };
      const answer = { approved: true, picked: ['archive'] };
      const saved = { ...source, rev: 1, state: 'answered', answer: { ...answer, by: 'owner', at: 1 } };
      const result = { ...message, parts: [{ ...saved, rev: 2, outcome: { ok: ${scenario !== 'failure'} } }] };
      HL.topic = { id: message.topicId, messages: [message], live: {} };
      const request = Promise.withResolvers();
      hlFetch = () => request.promise;
    `);
    if (scenario === 'observer') {
      run("hlUpdateMessage(HL.topic, result); cardsEvents['message.changed']({ message: result })");
      assert.equal(run('opened.length'), 0);
      return;
    }
    const submission = run("A['plugin:cards/pick']({ card: message.id, v: 'archive' }); A['plugin:cards/approve']({ card: message.id, yes: true, rev: 0 })");
    if (scenario === 'result-first') run("hlUpdateMessage(HL.topic, result); cardsEvents['message.changed']({ message: result })");
    assert.equal(run('opened.length'), 0);
    run('request.resolve({ ...message, parts: [saved] })');
    await submission;
    if (scenario !== 'result-first') {
      assert.equal(run('opened.length'), 0);
      run("hlUpdateMessage(HL.topic, result); cardsEvents['message.changed']({ message: result })");
    }
    run("hlUpdateMessage(HL.topic, result); cardsEvents['message.changed']({ message: result })");
    assert.equal(run('JSON.stringify(opened)'), scenario === 'failure' ? '[]' : '["#chat-top_target"]');
  });
}

test('adapter changes during discovery read the current registry after the pending response', async () => {
  const { run } = consoleNav(true);
  run(`
    globalThis.requests = [];
    hlFetch = () => new Promise(resolve => requests.push(resolve));
    hlRefreshVisibleMemberQuotas = () => {};
  `);
  const initial = run('hlAdaptersRead()');
  const firstChange = run('hlAdaptersRead(true)');
  const secondChange = run('hlAdaptersRead(true)');
  assert.equal(run('requests.length'), 1);
  run("requests[0]([{name:'old'}])");
  await initial;
  assert.equal(run('requests.length'), 2);
  run("requests[1]([{name:'new'}])");
  await Promise.all([firstChange, secondChange]);
  assert.equal(run('HLP.adapters[0].name'), 'new');
});

test('adding a client opens a pre-filled new member form, creates only on save, and leaves no member on cancel', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/theme.js', 'app/config-form.js');
  const { run } = nav;
  run(`
    HL.members = [{ id: 'old', name: 'Current', handle: 'agent', adapter: 'agent' }];
    HL.owner.handle = 'agent2';
    HLP.adapters = [
      {
        name: 'agent', title: 'Client', icon: '/clients/codex.svg',
        detected: { installed: true, version: 'codex-cli 0.177.1' },
        capabilities: { detect: true, append: true, keys: ['openai-responses'], command: 'agent-cli' },
        memberTemplate: {
          name: 'Dex', avatarPath: '/avatars/codex.svg', color: { primary: '#123C34' },
          options: { handoffAt: 0.8, env: { LANG: 'zh' } },
        },
      },
      {
        name: 'acp', title: '通用 ACP', detected: { installed: true }, capabilities: { detect: false, options: true, keys: [], command: '', requiresCommand: true },
        memberTemplate: { name: 'ACP' },
      },
      {
        name: 'custom-acp', title: 'Custom ACP', detected: { installed: true }, capabilities: { detect: true, options: true, keys: [], command: 'custom-acp --stdio', requiresCommand: false },
        memberTemplate: { name: 'Custom', options: { handoffAt: 0.7 } },
      },
      {
        name: 'missing-cli', title: 'Missing CLI', icon: '/clients/kimi.svg',
        detected: { installed: false, note: '没有找到 kimi 命令' },
        capabilities: { detect: true, append: false, keys: ['openai'], command: 'kimi' },
        memberTemplate: { name: 'Umbra', avatarPath: '/avatars/kimi.svg' },
      },
      {
        name: 'missing-bare', title: 'Missing Bare', icon: '/clients/claude.svg',
        detected: { installed: false },
        capabilities: { detect: true, append: false, keys: ['anthropic'], command: 'missing' },
        memberTemplate: { name: 'Clay', avatarPath: '/avatars/claude.svg' },
      },
    ];
    globalThis.__saved = [];
    globalThis.__requests = [];
    globalThis.__acpHold = null;
    hlFetch = async (method, url, body) => {
      __requests.push({ method, url, body });
      if (method === 'GET' && url === '/api/adapters/agent/options') {
        return [
          { key: 'command', label: '启动命令', kind: 'string', default: 'agent-cli' },
          { key: 'model', label: '模型', kind: 'string', default: '', suggestions: [{ value: '', label: '默认' }, { value: 'm1', label: 'M1' }] },
          { key: 'handoffAt', label: '自动封存阈值', kind: 'number', unit: 'percent', inherited: 0.85 },
          { key: 'env', label: '环境变量', kind: 'map' },
        ];
      }
      if (method === 'GET' && url === '/api/adapters/acp/options') {
        if (__acpHold) await __acpHold;
        return [
          { key: 'command', label: '启动命令', kind: 'string', required: true },
          { key: 'model', label: '模型', kind: 'string', default: '' },
          { key: 'contextWindow', label: '上下文窗口', kind: 'number', default: '' },
          { key: 'append', label: '支持回合中追加', kind: 'boolean', default: false },
          { key: 'inputExcludesCache', label: 'inputTokens 不含缓存', kind: 'boolean', default: false },
          { key: 'handoffAt', label: '自动封存阈值', kind: 'number', unit: 'percent', inherited: 0.85 },
          { key: 'env', label: '环境变量', kind: 'map' },
        ];
      }
      if (method === 'GET' && url === '/api/adapters/custom-acp/options') {
        return [
          { key: 'command', label: '启动命令', kind: 'string', default: 'custom-acp --stdio' },
          { key: 'handoffAt', label: '自动封存阈值', kind: 'number', unit: 'percent', inherited: 0.85 },
          { key: 'env', label: '环境变量', kind: 'map' },
        ];
      }
      if (method === 'POST' && url === '/api/members') {
        __saved.push(body);
        return { id: 'mem_new', ...body };
      }
      throw new Error('unexpected ' + method + ' ' + url);
    };
    globalThis.__toasts = [];
    toast = (m) => { __toasts.push(m); };
    dlgSync = () => {};
    render = () => {};
  `);

  const clients = JSON.parse(run('JSON.stringify(VM.hlClients().clients)'));
  assert.deepEqual(clients[0], {
    name: 'agent', title: 'Client',
    identity: { name: 'Client', avatarPath: '/clients/codex.svg', color: { primary: '#123C34' } },
    meta: 'codex-cli 0.177.1',
  }, 'client picker shows client icon and inline detected version without member preview, capabilities, or status column');
  assert.deepEqual(clients[1], {
    name: 'acp', title: '通用 ACP',
    identity: { name: 'ACP' },
    meta: '',
  }, 'generic ACP without an icon uses its template name (A) rather than the Chinese title initial');
  assert.deepEqual(clients[3], {
    name: 'missing-cli', title: 'Missing CLI',
    identity: { name: 'Missing CLI', avatarPath: '/clients/kimi.svg' },
    meta: '没有找到 kimi 命令',
  }, 'missing client with a detection note keeps one inline hint without duplicating a status badge');
  assert.deepEqual(clients[4], {
    name: 'missing-bare', title: 'Missing Bare',
    identity: { name: 'Missing Bare', avatarPath: '/clients/claude.svg' },
    meta: '未检测到默认命令',
  }, 'missing client without a detection note falls back to the missing-command hint inline');
  const clientRow = pdl.views['dlg.hlClients'].blocks[0].row;
  assert.equal(clientRow.layout, 'line', 'dlg.hlClients renders client name and version on one line');
  assert.equal(clientRow.sub, undefined, 'dlg.hlClients omits the second subtitle line');
  assert.deepEqual(clientRow.inline, [{ text: '@meta', variant: 'meta', tip: '@meta', when: '@meta' }], 'dlg.hlClients renders detected version or missing note inline');
  assert.equal(clientRow.aside, undefined, 'dlg.hlClients omits shared aside column so narrow viewports keep versions readable');
  assert.match(
    read('pdl/library/css/rows.css'),
    /\.lr\[data-layout="line"\]\s*>\s*\.lr-head\s*>\s*\.lr-main\s*>\s*\.lr-line\s*>\s*\.vw-meta\s*\{\s*flex:\s*1\s+1\s+0;\s*min-width:\s*0;\s*max-width:\s*max-content;\s*\}/,
    'single-line rows adaptively truncate inline meta without squeezing client titles or action buttons',
  );
  const renderNav = consoleNav(true);
  renderNav.load('pdl/engine/pdl-doc.js', 'pdl/library/registry.js', 'pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/identity.js', 'pdl/library/blocks.js', 'pdl/library/rows.js');
  renderNav.run('PDL_WHO.member = { palette: [] }; IO.port = { file: (p) => p };');
  const clientRowsHtml = renderNav.run(`
    ${JSON.stringify(clients.slice(0, 2))}.map((item) => pvRowHtml(${JSON.stringify(clientRow)}, item, {}, 'hl-clients')).join('')
  `) as string;
  assert.match(clientRowsHtml, /<span class="lr-line"><span class="lr-title">Client<\/span><span class="vw-meta"[^>]*data-tip="codex-cli 0\.177\.1"[^>]*>codex-cli 0\.177\.1<\/span><\/span>/);
  assert.match(clientRowsHtml, /aria-label="ACP"[^>]*>A<\/span>/);
  assert.doesNotMatch(clientRowsHtml, />通<\/span>/);
  run("hlQuickMember(HLP.adapters[0]).options.env.LANG = 'en'");
  assert.equal(run('HLP.adapters[0].memberTemplate.options.env.LANG'), 'zh');

  // Clicking Add opens the New Member dialog pre-filled with template values and does NOT POST yet.
  await run("A.hlMemberAdd({ name: 'agent' })");
  assert.equal(run('__saved.length'), 0, 'opening the form must not create a member');
  assert.equal(run('S.dialog.memberEdit.creating'), true);
  assert.equal(run("S.dialog.fields.find((f) => f.id === 'hl-m-name').value"), 'Dex 3');
  assert.equal(run("S.dialog.fields.find((f) => f.id === 'hl-m-handle').value"), 'agent3');
  assert.equal(run("S.dialog.fields.find((f) => f.id === 'hl-m-color').value"), '#123c34');
  const handoffRow = JSON.parse(run("JSON.stringify(S.dialog.memberConfigForm.rows.find((r) => r.key === 'handoffAt'))"));
  assert.equal(handoffRow.value, '80', 'template options.handoffAt pre-fills the form');
  assert.equal(run("__requests.some((r) => r.url.includes('/api/prompts/persona'))"), false, 'create mode does not fetch persona for an unsaved member');

  // Cancelling closes the form without calling POST /api/members.
  run("DIRTY.find((d) => d.form === 'hlMemberEdit').drop(); S.dialog = null;");
  assert.equal(run('__saved.length'), 0);

  // Opening again and saving creates the member with the pre-filled template identity and options.
  await run("A.hlMemberAdd({ name: 'agent' })");
  await run('S.dialog.on()');
  assert.equal(run('__saved.length'), 1);
  assert.deepEqual(JSON.parse(run('JSON.stringify(__saved[0])')), {
    adapter: 'agent', name: 'Dex 3', handle: 'agent3',
    options: { handoffAt: 0.8, env: { LANG: 'zh' } }, avatarPath: '/avatars/codex.svg', color: { primary: '#123C34' }, key: '', env: {},
  });

  // Choosing generic ACP opens the form, blocks empty command even while options are still pending, accepts manual model, and never sends draft command in options URL.
  run(`
    globalThis.__releaseAcp = null;
    __acpHold = new Promise((resolve) => { __releaseAcp = resolve; });
    globalThis.__pendingAcpOpen = A.hlMemberAdd({ name: 'acp' });
  `);
  assert.equal(run('__saved.length'), 1);
  assert.equal(run("S.dialog.fields.find((f) => f.id === 'hl-m-name').value"), 'ACP');
  assert.equal(run("S.dialog.fields.find((f) => f.id === 'hl-m-handle').value"), 'acp');
  assert.equal(run("S.dialog.memberConfigForm.rows.find((r) => r.key === 'command')?.req"), true, 'provisional form marks command required before options arrive');
  await assert.rejects(() => run('S.dialog.on()') as Promise<unknown>, /启动命令/);
  assert.equal(run('__saved.length'), 1, 'delayed options must not allow saving an empty command');

  run('__releaseAcp(); __acpHold = null;');
  await run('__pendingAcpOpen');
  await assert.rejects(() => run('S.dialog.on()') as Promise<unknown>, /启动命令/);
  assert.equal(run('__saved.length'), 1);

  run(`
    const st = CF_STATES.get(S.dialog.memberEdit.configDetail.stateKey);
    pcfSet(st, 'command', 'goose acp');
    pcfSet(st, 'model', 'manual/model');
    pcfSet(st, 'append', 'true');
    pcfSet(st, 'inputExcludesCache', 'true');
  `);
  await run('S.dialog.on()');
  assert.equal(run('__saved.length'), 2);
  assert.deepEqual(JSON.parse(run('JSON.stringify(__saved[1].options)')), {
    command: 'goose acp', model: 'manual/model', append: true, inputExcludesCache: true,
  });
  assert.equal(run("__requests.some((r) => r.url.includes('command='))"), false, 'adapter options endpoint never receives unsaved draft command');

  // Switching the client dropdown in create mode adopts the newly chosen client's template options.
  await run("A.hlMemberAdd({ name: 'acp' })");
  await run("CHANGES.hlMemberClient({ target: { value: 'custom-acp' } })");
  const switchedHandoff = JSON.parse(run("JSON.stringify(S.dialog.memberConfigForm.rows.find((r) => r.key === 'handoffAt'))"));
  assert.equal(switchedHandoff.value, '70');

  assert.deepEqual(JSON.parse(run("JSON.stringify(hlQuickMember({ name: 'custom', title: 'Custom（local）' }))")), {
    adapter: 'custom', name: 'Custom', handle: 'custom', options: {},
  });
});

test('a progressive stream keeps its already drawn rows when view definitions change during a prepend', () => {
  const { run } = consoleNav();
  const result = JSON.parse(run(`
    const existing = Array.from({ length: 24 }, (_, i) => 'existing-' + i);
    const older = Array.from({ length: 25 }, (_, i) => 'older-' + i);
    const draw = (items, label) => pdlUnits({
      id: 'history', items, progressive: true, keyOf: row => row,
      draw: row => '<div>' + label + ':' + row + '</div>',
    });
    draw(existing, 'before');
    renderForget();
    RENDER_CHANGED = [];
    const updated = draw(older.concat(existing), 'after');
    JSON.stringify({
      drawn: [...updated.units.units.keys()],
      deferred: updated.html.includes('data-units-held'),
      first: updated.units.units.get(existing[0]).html,
    });
  `));
  assert.deepEqual(result.drawn, Array.from({ length: 24 }, (_, i) => 'existing-' + i));
  assert.equal(result.deferred, true);
  assert.match(result.first, />after:existing-0</);
});

test('opening earlier replies above keeps the message below in place', () => {
  const { run } = consoleNav();
  const pin = (declared: boolean) => JSON.parse(run(`(() => {
    globalThis.CSS = { escape: String };
    let scrollTop = -400, inserted = 0;
    const scroll = { isConnected: true, parentElement: null, dataset: { stream: 'chat' }, hasAttribute: name => name === 'data-stream', closest: () => null, classList: { contains: () => false },
      get scrollTop() { return scrollTop; }, set scrollTop(v) { scrollTop = v; },
      getBoundingClientRect: () => ({ top: 100, bottom: 700 }), contains: () => true };
    const unit = (mid, top) => ({ dataset: { mid }, isConnected: true, parentElement: scroll, nextElementSibling: null,
      matches: () => true, querySelector: () => null, getBoundingClientRect: () => ({ top: top(), bottom: top() + 80, height: 80 }) });
    const omit = unit('floor:omit:m1:0', () => 200 - scrollTop - 400);
    const below = unit('msg_b', () => 300 - scrollTop - 400 + inserted);
    omit.nextElementSibling = below;
    scroll.querySelectorAll = sel => sel.includes('floor:omit') ? [omit] : [below];
    const button = { dataset: ${declared ? "{ anchor: 'next' }" : '{}'},
      closest: sel => sel === '[data-anchor]' ? (${declared} ? button : null) : sel === '.scroll' ? scroll : omit };
    anchorPin(button);
    const first = ANCHOR.get(scroll).refs[0].id;
    inserted = 240;   // the revealed replies push what follows them down
    anchorKeep(scroll);
    return JSON.stringify({ first, drift: below.getBoundingClientRect().top - 300 });
  })()`) as string);
  const kept = pin(true);
  assert.equal(kept.first, 'm:chat|msg_b', 'the unit after the toggle is the anchor');
  assert.equal(kept.drift, 0, 'the message being read does not move');
  assert.equal(pin(false).first, 'm:chat|floor:omit:m1:0', 'other toggles keep themselves in place');
});

test('a long message covering the viewport keeps its reading position as output grows above or below', () => {
  const { run } = consoleNav();
  const result = JSON.parse(run(`
    globalThis.CSS = { escape: String };
    let aboveGrowth = 0, belowGrowth = 0, scrollTop = 500;
    const scroll = {
      id: 'stream', isConnected: true,
      get scrollHeight() { return 2000 + aboveGrowth + belowGrowth; },
      clientHeight: 400,
      get scrollTop() { return scrollTop; },
      set scrollTop(value) { scrollTop = Math.round(value); },
      classList: { contains: key => key === 'stick-end' },
      getBoundingClientRect: () => ({ top: 100, bottom: 500 }),
      contains: node => node === message, querySelectorAll: () => [message],
    };
    const message = {
      dataset: { mid: 'msg_long' }, isConnected: true, parentElement: {
        dataset: { stream: 'chat' }, hasAttribute: name => name === 'data-stream', parentElement: scroll,
      },
      matches: () => true,
      getBoundingClientRect() {
        const top = 200 + aboveGrowth - scroll.scrollTop;
        return { top, bottom: top + 1000, height: 1000 };
      },
    };
    scroll.firstElementChild = message;
    ANCHOR.set(scroll, anchorTake(scroll));
    let drift = 0;
    for (let frame = 1; frame <= 12; frame++) {
      aboveGrowth = frame * 20.25;
      belowGrowth = frame * 30;
      anchorKeep(scroll);
      drift = Math.max(drift, Math.abs(message.getBoundingClientRect().top + 300));
    }
    belowGrowth += 108;
    JSON.stringify({ scroll: scroll.scrollTop, drift, saved: streamReadingPosition(scroll) });
  `));
  assert.deepEqual(result, { scroll: 743, drift: 0.5, saved: { mid: 'msg_long', off: -400 } });
});

test('a restored message stays anchored when the first scroll is clamped and the layout grows', () => {
  const { run } = consoleNav();
  const result = JSON.parse(run(`
    globalThis.CSS = { escape: String };
    let targetGrowth = 0, nextGrowth = 0, targetVisible = false, arriving = true, measured = false, scrollTop = 0;
    const scroll = {
      id: 'stream', isConnected: true,
      get scrollHeight() { return 900 + targetGrowth + nextGrowth; },
      clientHeight: 400,
      get scrollTop() { return Math.min(Math.max(0, this.scrollHeight - this.clientHeight), Math.max(0, scrollTop)); },
      set scrollTop(value) { scrollTop = Math.min(Math.max(0, this.scrollHeight - this.clientHeight), Math.max(0, Math.round(value))); },
      classList: { contains: key => key === 'stick-end' },
      getBoundingClientRect: () => ({ top: 100, bottom: 500 }),
      contains: node => node === target || node === next, querySelectorAll: () => [target, next],
    };
    const target = {
      id: 'target', dataset: {}, isConnected: true, parentElement: scroll,
      classList: { remove: key => { if (key === 'arrive') arriving = false; } },
      setAttribute() { targetVisible = true; }, removeAttribute() { targetVisible = false; }, matches: () => true,
      getBoundingClientRect() {
        measured ||= targetVisible;
        const top = 650 - scroll.scrollTop + (arriving ? 4 : 0);
        return { top, bottom: top + 800, height: 800 };
      },
    };
    const next = {
      id: 'next', dataset: {}, isConnected: true, parentElement: scroll, matches: () => true,
      getBoundingClientRect() {
        const top = 1470 - scroll.scrollTop + targetGrowth;
        return { top, bottom: top + 70, height: 70 };
      },
    };
    scroll.firstElementChild = target; target.nextElementSibling = next;
    streamRoot = () => scroll;
    streamMessage = () => target;
    streamScrollTo({ mid: 'msg_target', off: -500 });
    const clamped = scroll.scrollTop;
    targetGrowth = nextGrowth = 400; anchorKeep(scroll);
    targetGrowth += 200; anchorKeep(scroll);
    const offset = target.getBoundingClientRect().top - 100;
    streamScrollTo(null);
    targetGrowth += 120; anchorKeep(scroll);
    JSON.stringify({ clamped, offset, latest: scroll.scrollTop, maxAtEnd: scroll.scrollHeight - scroll.clientHeight, measured, targetVisible, arriving });
  `));
  assert.deepEqual(result, { clamped: 500, offset: -500, latest: 1620, maxAtEnd: 1620, measured: true, targetVisible: false, arriving: false });
});

test('trash has a workspace address and shows one row per batch with the full topic count in the footer', () => {
  const { run, state } = consoleNav(true);
  assert.equal(run('VM.hlTrashNav().hasTrash'), false);
  run(`
    const trashDeletedAt = Date.now();
    HLP.config = { entries: [{ key: HL_TRASH_KEEP, value: 30 }] };
    HL.trash = [
      { id: 'parent', title: '定稿', originalPath: '项目 › 定稿', batchRoot: 'parent', underCount: 1,
        deletedAt: trashDeletedAt, expiresAt: trashDeletedAt + 30 * 86400000, summary: '摘要首行\\n第二行' },
      { id: 'child', title: '同批主题', batchRoot: 'parent' },
      { id: 'earlier', title: '先删除的草案', originalPath: '项目 › 定稿 › 先删除的草案', batchRoot: 'earlier', underCount: 0,
        deletedAt: trashDeletedAt, expiresAt: trashDeletedAt + 4 * 86400000, summary: '' },
    ];
  `);
  assert.equal(run('VM.hlTrashNav().hasTrash'), true);
  assert.equal(run('VM.hlTrashNav().trashCount'), '3');
  assert.equal(run('hlOpen("#trash")'), true);
  assert.deepEqual(state(), ['workspace', '#trash', ['trash']]);
  assert.deepEqual(JSON.parse(run('JSON.stringify(VM.hlTrash().rows.map(r => [r.id, r.excerpt]))')), [['parent', '摘要首行'], ['earlier', '']]);
  assert.match(run('VM.hlTrash().rows[0].detail'), /项目 › 定稿.*同批 1 个子主题.*剩余 30 天/);
  run('HL.trash = [];');
  assert.equal(run('VM.hlTrashNav().hasTrash'), true);
  assert.equal(run('VM.hlTrash().empty'), true);
  run('go("chat", { address: true });');
  assert.equal(run('VM.hlTrashNav().hasTrash'), false);
});

test('trash search finds same-named descendants and binds each row action to the matching topic', () => {
  const { run, load } = consoleNav(true);
  load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/blocks.js', 'pdl/library/rows.js');
  run(`
    PDL_VIEWS['page.trash'] = pdl.views['page.trash'];
    render = () => {};
    HL.trash = [
      { id: 'south', title: 'South', originalPath: 'South', batchRoot: 'south', underCount: 1 },
      { id: 'south-review', title: 'Review', originalPath: 'South › Review', batchRoot: 'south', underCount: 0 },
      { id: 'north', title: 'North', originalPath: 'North', batchRoot: 'north', underCount: 1 },
      { id: 'north-review', title: 'Review', originalPath: 'North › Review', batchRoot: 'north', underCount: 0 },
    ].map(row => ({ ...row, deletedAt: Date.now(), expiresAt: null }));
  `);
  const draw = () => run("pdlView('page.trash')") as string;
  const ids = () => JSON.parse(run('JSON.stringify(VM.hlTrash().rows.map(row => row.id))'));
  const search = (value: string) => run(`INPUTS.hlLabelSearch({ target: { dataset: { key: 'trash' }, value: ${JSON.stringify(value)} } })`);

  assert.match(draw(), /data-input="hlLabelSearch" data-key="trash"/);
  assert.deepEqual(ids(), ['south', 'north']);
  search('  rEvIeW  ');
  assert.deepEqual(ids(), ['south-review', 'north-review']);
  search('NORTH › rev');
  assert.deepEqual(ids(), ['north-review']);
  const match = draw();
  assert.match(match, /North › Review/);
  for (const action of ['Preview', 'Restore', 'Purge']) {
    assert.match(match, new RegExp(`data-act="hlTrash${action}" data-id="north-review"`));
  }

  search('missing');
  assert.match(draw(), /没有匹配的主题/);
  assert.match(draw(), /data-act="hlTrashEmpty"/);
  assert.match(run('A.hlTrashEmpty(); S.dialog.text'), /垃圾桶中的 4 个主题/);
  search('');
  assert.deepEqual(ids(), ['south', 'north']);

  search('missing');
  run('HL.trash = []');
  assert.match(draw(), /垃圾桶是空的/);
  assert.doesNotMatch(draw(), /没有匹配的主题|data-act="hlTrashEmpty"/);
});

test('the workspace sidebar emerges with the tree and follows a single persisted collapse state', () => {
  const { run } = consoleNav(true);
  const navActions = pdl.views['nav.workspace.shell'].blocks[0].props.actions as Array<{ act?: string }>;
  assert.equal(navActions.some(a => a.act === 'hlNavHide'), false);
  run("fixtureTopics([{ id: 'top_root', parentId: null, archivedAt: null }])");
  assert.equal(run('VM.hlTrashNav().hidden'), true);
  assert.equal(run('VM.hlTopicHead().showHeader'), true);
  run("fixtureTopicAdd({ id: 'top_child', parentId: 'top_root', archivedAt: null })");
  assert.equal(run('VM.hlTrashNav().hidden'), false);
  run("hlOpen('#trash')");
  assert.equal(run('VM.hlTrashNav().hidden'), false);
  run("go('chat'); A.hlNavShow(); fixtureTopics([...HL.topics.values()].slice(0, -1))");
  assert.equal(run('VM.hlTrashNav().hidden'), false);
  assert.equal(run("store.get('navCollapsed')"), false);
  run('HU.navCollapsed = null; fixtureTopicAt(0).archivedAt = 1; fixtureTopicPages()');
  assert.equal(run('VM.hlTrashNav().hidden'), false);
  run("fixtureTopicAt(0).archivedAt = null; HL.trash = [{ id: 'top_deleted' }]");
  assert.equal(run('VM.hlTrashNav().hidden'), false);
  run("A.hlNavCollapse()");
  assert.equal(run('VM.hlTrashNav().hidden'), true);
  assert.equal(run("store.get('navCollapsed')"), true);
});

test('plugin topic views isolate state, read public child data, and fall back when unregistered', () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js');
  const result = JSON.parse(nav.run(`
    document.visibilityState = 'hidden';
    const listed = [{ name: 'board', state: 'started' }];
    fixtureTopics([
      { id: 'top_parent', title: 'Parent', view: { main: 'board.list', panel: 'chat' } },
      { id: 'top_child', title: 'Child', parentId: 'top_parent', lastActiveAt: 2 },
    ]);
    HL.topic = { id: 'top_parent', text: 'draft' };
    hlPluginIndexApply(listed, {
      board: {
        revision: 'a', topicViews: [{ id: 'board.list', title: 'Board', places: ['main'] }],
        views: { 'board.list': {} },
      },
    });
    const viewId = VM.hlTopicShell().mainViewId;
    const inSelector = hlMainViewOptions().some(([key]) => key === 'board.list');
    const onRight = hlPanelViewAllowed('board.list');
    A.plugSet({ plugin: 'board', k: 'filter', v: 'open' });
    HL.about = { id: 'top_parent', about: { children: [{ id: 'top_child', title: 'Child' }] } };
    HL_NAV.state.apply([{ type: 'set', path: ['top_parent', 'top_child'], group: 'tree', values: { running: ['member'], mentions: 1 } }]);
    const source = 'host:subtopics.@topicId';
    const projection = VM.plugin('board', { status: source, parent: 'host:currentTopic.title' }, { topicId: 'top_child' });
    const rejects = pdlPluginRejects({ sources: { good: source, bad: 'host:secrets.path' } });
    HL.topic = { id: 'top_child', text: '' };
    A.plugSet({ plugin: 'board', k: 'filter', v: 'closed' });
    const childState = VM.plugin('board', {}, {}).state;
    HL.topic = { id: 'top_parent', text: 'draft' };
    hlPluginIndexApply([], {});
    JSON.stringify({ main: viewId, inSelector, onRight, projection, rejects, childState,
      fallback: VM.hlTopicShell().mainViewId, panel: S.panel, saved: S.plug.board.top_parent, draft: HL.topic.text })
  `));
  assert.deepEqual(result, {
    main: 'board.list', inSelector: true, onRight: false,
    projection: { input: { topicId: 'top_child' }, state: { filter: 'open' }, load: '', pending: false, parent: 'Parent',
      status: { id: 'top_child', title: 'Child', alive: true, busy: true, asks: 0, mentions: 1, lastActiveAt: 2 } },
    rejects: [{ key: 'host:secrets.path', slot: 'pdl', reason: 'private source' }],
    childState: { filter: 'closed' }, fallback: 'view.stream', panel: 'overview', saved: { filter: 'open' }, draft: 'draft',
  });
});

test('topic PDL uses the shared vocabulary and resolves row templates without mutating it', () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/blocks.js');
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/topic-view/view.json', import.meta.url), 'utf8'));
  nav.run(`
    const localSpec = ${JSON.stringify(fixture)};
    const before = Object.keys(PDL_ROWS).join(',');
    const layout = topicViewCompile('top_here', localSpec);
    const list = layout.blocks[0].left[1];
  `);
  assert.equal(nav.run('list.id'), 'topic:top_here/board');
  assert.equal(nav.run('list.row.act'), 'topicSet');
  assert.equal(nav.run('Object.keys(PDL_ROWS).join(",")'), nav.run('before'));
  assert.equal(nav.run("layout.components.get('plugin:topic-view-sample/badge')"), 'topic-view-sample');
  for (const block of [
    { type: 'button', act: 'hlArchive' }, { type: 'button', act: 'open', args: { action: 'hlArchive' } },
    { type: 'chatpage' }, { type: 'stream' }, { type: 'threads' }, { type: 'pop' },
    { type: 'view', id: 'page.topic' }, { type: 'text', vm: 'hlTopicHead' },
    { type: 'split', variant: 'unknown', left: [], right: [] }, { type: 'text', undisclosed: true },
    { type: 'frame', src: 'artifacts/../topic.json' }, { type: 'frame', src: 'https://example.invalid' },
    { type: 'frame', src: 'artifacts/screen.html', on: { message: 'openTopic' } },
    { type: 'list', row: 'a-host-template' }, { type: 'component', use: 'navShell' },
  ]) {
    assert.throws(() => nav.run(`topicViewCompile('top_here', ${JSON.stringify({ blocks: [block] })})`), JSON.stringify(block));
  }
  assert.equal(nav.run("topicViewCompile('top_here', {blocks:[{type:'frame',src:'artifacts/preview.html'}]}).blocks[0].src"),
    '/api/topics/top_here/view/files/artifacts%2Fpreview.html');
});

test('the built-in theme colors share the live layout and a different component pack reloads after saving', async () => {
  const { load, run } = consoleNav();
  load('pdl/engine/pdl-doc.js');
  const { sysThemes, palettes } = JSON.parse(read('theme/tokens.json'));
  run(`
    PDL_SYS_THEMES.push(...${JSON.stringify(sysThemes)});
    const BUILTIN_PALETTES = ${JSON.stringify(palettes)};
    const THEME_SRC = { packs: () => [] };
    const defaultPalette = () => BUILTIN_PALETTES.find(p => p.default).id;
    let paints = 0, reloads = 0;
    render = () => { paints++; };
    location.reload = () => { reloads++; };
    pdlDocBoot();
    const tree = pdlTree();
  `);
  for (const [id, palette, paints] of [['sys:2', 'graphite', 1], ['sys:2', 'graphite', 1], ['sys:1', 'cream', 2]]) {
    run(`A.pdlThemeUse({ id: ${JSON.stringify(id)} })`);
    assert.deepEqual(JSON.parse(run('JSON.stringify([pdlThemes().active, S.pdlPalette, S.pdlSkin, pdlTree() === tree, paints, reloads])')),
      [id, palette, 'default', true, paints, 0]);
  }
  await run(`
    PACK_LIST = [{ id: 'component-fixture', name: 'Component fixture' }];
    THEMES_HELD = pdlThemes();
    let finishWrite;
    THEME_DOCS = { write: () => new Promise(resolve => { finishWrite = resolve; }) };
    A.pdlThemeUse({ id: 'pkg:component-fixture' });
    Promise.resolve();
  `);
  assert.equal(run('pdlThemes().active'), 'pkg:component-fixture');
  assert.equal(run('reloads'), 0);
  assert.equal(run('paints'), 2);
  await run('finishWrite(); THEMES_WRITE');
  assert.equal(run('reloads'), 1);
});

test('leaving a custom layout withdraws its extra roots and restores a loaded plugin view', () => {
  const { load, run } = consoleNav();
  load('pdl/engine/pdl-doc.js');
  assert.deepEqual(JSON.parse(run(`
    pdlBaseTake();
    const pluginView = { blocks: [] };
    pdlRegister({ views: { 'plugin:fixture/view': pluginView } }, 'fixture');
    const custom = { slots: { 'ct:extra': { kids: [] } }, views: { 'plugin:fixture/view': { blocks: [{ type: 'text', text: 'Custom' }] } } };
    S.pdlDoc = { full: custom };
    pdlTreeChanged();
    const applied = !!pdlSlotDef('ct:extra') && PDL_VIEWS['plugin:fixture/view'] !== pluginView;
    S.pdlDoc = null;
    pdlTreeChanged(custom);
    JSON.stringify([applied, pdlSlotDef('ct:extra'), PDL_VIEWS['plugin:fixture/view'] === pluginView]);
  `)), [true, null, true]);
});

test('PDL upgrades both sides of a renamed layout without dropping the saved edits', () => {
  const { load, run } = consoleNav();
  load('pdl/engine/pdl-doc.js');
  const result = JSON.parse(run(`
    Object.assign(PDL_VIEWS, { 'nav.workspace.shell': pdl.views['nav.workspace.shell'] });
    PDL_SLOTS['nav.workspace'] = { ...PDL_SLOTS['nav.workspace'], kids: [...PDL_SLOTS['nav.workspace'].kids, { id: 'fixture-secondary', title: 'Secondary' }] };
    pdlBaseTake();
    const tree = pdlClone(PDL_LAYOUT.tree);
    pdlTreeFind(tree, 'nav').n.slots = ['nav.cafe'];
    const prior = pdlClone(PDL_SLOTS['nav.workspace']);
    const shell = pdlClone(PDL_VIEWS['nav.workspace.shell']);
    shell.blocks[0].props.topSlot = 'nav.cafe';
    const base = { v: 4, tree, slots: { 'nav.cafe': prior }, views: { 'nav.hl': shell } };
    const edited = pdlClone(tree);
    pdlTreeFind(edited, 'panel').n.surface.blur = 9;
    const slot = pdlClone(prior);
    slot.kids.reverse();
    slot.kids[0].title = 'nav.cafe';
    const full = { layout: { tree: edited }, slots: { 'nav.cafe': slot }, views: { 'nav.hl': shell }, style: { readSize: '18' } };
    const up = pdlUpgrade({ full, base });
    JSON.stringify({
      dropped: up.dropped,
      version: up.base.v,
      nav: pdlTreeFind(up.full.layout.tree, 'nav').n.slots,
      blur: pdlTreeFind(up.full.layout.tree, 'panel').n.surface.blur,
      entries: up.full.slots['nav.workspace'].kids.map((kid) => [kid.id, pdlText(kid.title)]),
      shell: up.full.views['nav.workspace.shell'].blocks[0].props.topSlot,
      size: up.full.style.readSize,
      oldNav: pdlTreeFind(base.tree, 'nav').n.slots,
    });
  `));
  assert.deepEqual(result, {
    dropped: [],
    version: 5,
    nav: ['nav.workspace'],
    blur: 9,
    entries: [['fixture-secondary', 'nav.cafe'], ['new', '新主题']],
    shell: 'nav.workspace',
    size: '18',
    oldNav: ['nav.cafe'],
  });
});

test('PDL normalizes legacy theme references while preserving authored payloads', () => {
  const { load, run } = consoleNav();
  load('pdl/engine/pdl-doc.js');
  assert.deepEqual(JSON.parse(run(`
    JSON.stringify(pdlReadThemeNames({
      spaces: { cafe: { routesFrom: ['nav.cafe'] } },
      nav: { cafe: 'nav.cafe.shell' },
      slots: { 'nav.cafe': { kids: [{ id: 'workspace-link', title: 'nav.cafe', open: { space: 'cafe' } }] } },
      views: { 'nav.cafe.shell': { blocks: [
        { type: 'typed', slot: 'chat.node', of: 'cat' },
        { type: 'frame', html: '<p>nav.cafe</p>', message: { slot: 'nav.cafe' } },
      ] } },
      nodes: { 'chat.node/cat': { frame: 'msg' } },
    }));
  `)), {
    spaces: { workspace: { routesFrom: ['nav.workspace'] } },
    nav: { workspace: 'nav.workspace.shell' },
    slots: { 'nav.workspace': { kids: [{ id: 'workspace-link', title: 'nav.cafe', open: { space: 'workspace' } }] } },
    views: { 'nav.workspace.shell': { blocks: [
      { type: 'typed', slot: 'chat.node', of: 'peer' },
      { type: 'frame', html: '<p>nav.cafe</p>', message: { slot: 'nav.cafe' } },
    ] } },
    nodes: { 'chat.node/peer': { frame: 'msg' } },
  });
});

test('the console displays the supplied input and distinguishes zero cache hits from unknown', () => {
  const { run } = consoleNav(true);
  assert.deepEqual(JSON.parse(run(`JSON.stringify([
    { inputTokens: 6970899, cachedReadTokens: 6612742, outputTokens: 20 },
    { inputTokens: 100, cachedReadTokens: 80, outputTokens: 20, contextUsed: 120, totalTokens: 200 },
    { inputTokens: 3, cachedReadTokens: 0 },
    { inputTokens: 1 },
    { inputTokens: 0, cachedReadTokens: 0 },
    { cachedReadTokens: 2, contextUsed: 6 },
  ].map(hlUsage))`)), [
    { input: 6970899, output: 20, hit: 95 },
    { input: 100, output: 20, hit: 80 },
    { input: 3, hit: 0 },
    { input: 1, hit: null },
    { input: 0, hit: null },
    { input: null, hit: null },
  ]);
});

test('plugin source refresh invalidates only the record with a changed value', async () => {
  const nav = consoleNav();
  nav.run(`
    pdlUnitsVerify(true);
    PDL_PLUGIN_REQ.board = { tasks: { path: 'tasks' } };
    let tasks = [{ id: 'a', title: 'First' }, { id: 'b', title: 'Second' }];
    hlFetch = async () => ({ tasks });
    const model = () => VM.plugin('board', { board: 'tasks' }, {}).board;
    model();
    const source = [...PLUG_CACHE.values()][0];
  `);
  await nav.run('plugRead(source)');
  nav.run(`
    const initial = model(), a = initial.tasks[0];
    const units = pdlUnits({
      id: 'plugin-board', items: initial.tasks,
      draw: item => '<div>' + h(item.title) + '</div>',
    }).units.units;
    keyedChanged();
    tasks = [{ id: 'a', title: 'First' }, { id: 'b', title: 'Changed' }];
  `);
  await nav.run('plugRead(source)');
  const result = JSON.parse(nav.run(`
    const next = model(), dirty = keyedChanged();
    JSON.stringify({
      sameStructure: vmJson(initial) === vmJson(next),
      sameFirstItem: a === next.tasks[0],
      updated: next.tasks[1].title,
      affected: [...units.values()].filter(row => readsHit(row.own, dirty)).map(row => row.key),
      verification: pdlUnitsVerifyLog(),
    })
  `));
  assert.deepEqual(result, { sameStructure: true, sameFirstItem: true, updated: 'Changed', affected: ['b'], verification: [] });
});

function topicNav(prefs = new Map<string, string>(), early: string[] = []) {
  const nav = consoleNav(true, prefs, early);
  nav.load('pdl/engine/i18n.js');
  nav.run(`
    HL.ready = true;
    hlDrawSoon = () => {};
    let createdAt = 0;
    const addTopic = (id, fields) => {
      const t = { id, title: id, createdAt: ++createdAt, lastActiveAt: createdAt, tags: [], unreadCount: 0,
        pinned: false, archivedAt: null, ...fields };
      fixtureTopicAdd(t);
      return t;
    };
    const seedStatus = (id, values, group = 'tree') => HL_NAV.state.apply([{ type: 'set', path: hlNavPath(id), group, values }]);
    const seedSearch = (ids) => { HL_NAV.search = { key: hlNavSearchKey(), ids, controller: new AbortController() }; };
    // Tree rows are keyed by their path; the helpers take topic ids and report them back as ids.
    const treeKeyOf = id => !id || id === HL_ARCHIVE_NODE ? id : hlTopicKey(id);
    const branchRows = parent => parent && !treeFoldIsOpen('hl-tree', treeKeyOf(parent)) ? [] : VM.hlNav().tree(treeKeyOf(parent)).items;
    const rowIn = (parent, id) => branchRows(parent).find(n => (n.id ?? n.path) === id || n.path === id);
    const treeOrder = parent => branchRows(parent).map(n => n.id ?? n.path);
  `);
  return { ...nav, value: (source: string) => JSON.parse(nav.run('JSON.stringify(' + source + ')')) };
}

test('sidebar search sends a normalized title query and clears on whitespace', async () => {
  const nav = topicNav();
  nav.run(`
    const queries = [];
    hlFetch = async (_method, _path, body) => {
      queries.push(body);
      return { treeVersion: HL_NAV.treeVersion, ancestors: [], pages: [{ items: [], next: null }] };
    };
    render = () => {};
    INPUTS.hlTopicQ({ target: { value: '  NeEdLe  ' } });
  `);
  await nav.run('new Promise(resolve => setTimeout(resolve, 150))');
  assert.deepEqual(nav.value('queries'), [{ view: 'search', q: 'needle' }]);
  assert.equal(nav.run('VM.hlNav().noHits'), true);
  nav.run("INPUTS.hlTopicQ({ target: { value: '   ' } })");
  assert.equal(nav.run('VM.hlNavTop().filtering'), false);
  assert.equal(nav.run('HL_NAV.search'), null);
});

test('pins are sorted within their siblings while search and the archive are ordered by activity', () => {
  const nav = topicNav();
  nav.run(`
    const parent = addTopic('parent', { title: '项目' });
    const first = addTopic('first', { title: '设计决策', parentId: 'parent', tags: ['设计'], lastActiveAt: 90 });
    const oldPin = addTopic('oldPin', { title: '设计决策', parentId: 'parent', tags: ['设计'], pinned: true, lastActiveAt: 40 });
    const newPin = addTopic('newPin', { parentId: 'parent', pinned: true });
    const other = addTopic('other', { title: '另一项目', pinned: true });
    const otherChild = addTopic('otherChild', { parentId: 'other', pinned: true });
    const oldArchive = addTopic('oldArchive', { title: '设计决策', parentId: 'parent', tags: ['设计'],
      pinned: true, archivedAt: 1, lastActiveAt: 10 });
    const newArchive = addTopic('newArchive', { title: '设计决策', parentId: 'other', tags: ['设计'],
      archivedAt: 2, lastActiveAt: 110 });
    hlTopicFolds().parent = hlTopicFolds().other = hlTopicFolds().__archived__ = true;
  `);
  assert.deepEqual(nav.value('treeOrder("")'), ['other', 'parent', '__archived__']);
  assert.deepEqual(nav.value('treeOrder("parent")'), ['oldPin', 'newPin', 'first']);
  assert.deepEqual(nav.value('treeOrder("other")'), ['otherChild']);
  assert.deepEqual(nav.value('treeOrder("__archived__")'), ['newArchive', 'oldArchive']);
  assert.equal(nav.run('rowIn("", "__archived__").archiveCount'), 2);
  assert.equal(nav.run('rowIn("__archived__", "oldArchive").sub'), '项目');
  assert.equal(nav.run('rowIn("__archived__", "oldArchive").pinned'), false);
  assert.equal(nav.run('["", "parent", "other", "__archived__"].flatMap(branchRows).filter(n => n.id === "oldPin").length'), 1);
  assert.equal(pdl.views['nav.topics'].blocks.some((b: { id?: string }) => b.id === 'hl-topics-pinned'), false);

  nav.run("HU.topicQ = '决策'; seedSearch(['newArchive', 'first', 'oldPin', 'oldArchive']);");
  assert.deepEqual(nav.value('VM.hlNav().hits[0].items.map(n => [n.id, n.sub, n.pinned, n.archived])'), [
    ['newArchive', '另一项目', false, true], ['first', '项目', false, false],
    ['oldPin', '项目', true, false], ['oldArchive', '项目', false, true],
  ]);
  assert.equal(nav.run('VM.hlNav().showTree'), false);

  nav.run(`
    const patches = [];
    hlFetch = (method, path, body) => {
      patches.push([method, path, body]);
      oldPin.pinned = body.pinned; fixtureTopicPages();
      return Promise.resolve({});
    };
    A.hlPin({ id: 'oldPin' });
    HU.topicQ = '';
  `);
  assert.deepEqual(nav.value('patches'), [['PATCH', '/api/topics/oldPin', { pinned: false }]]);
  assert.deepEqual(nav.value('treeOrder("parent")'), ['newPin', 'first', 'oldPin']);
  assert.deepEqual(nav.value('treeOrder("other")'), ['otherChild']);
  nav.run('oldArchive.archivedAt = null; fixtureTopicPages()');
  assert.deepEqual(nav.value('treeOrder("parent")'), ['newPin', 'oldArchive', 'first', 'oldPin']);
  assert.deepEqual(nav.value('treeOrder("__archived__")'), ['newArchive']);
  nav.run('HL.topics.forEach(t => { t.archivedAt = 10; }); fixtureTopicPages()');
  assert.deepEqual(nav.value('treeOrder("")'), ['__archived__']);
  assert.equal(nav.run('VM.hlNav().showTree'), true);
  assert.equal(nav.run('VM.hlNav().empty'), false);
});

test('an appended message advances topic activity and reorders activity lists without topic.updated', () => {
  const nav = topicNav();
  nav.run(`
    addTopic('top_a', { title: 'A', archivedAt: 1, lastActiveAt: 10 });
    addTopic('top_b', { title: 'B', archivedAt: 1, lastActiveAt: 20 });
    hlTopicFolds().__archived__ = true;
    HL.topic = { id: 'top_elsewhere', messages: [], live: {} };
    let draws = 0;
    hlDrawSoon = () => { draws++; };
    const listeners = new Map();
    hlPushStream = () => ({
      addEventListener(name, fn) { listeners.set(name, (listeners.get(name) || []).concat(fn)); },
      removeEventListener() {}, close() {},
    });
    hlConnect();
    const emit = (name, payload) => listeners.get(name).forEach(fn => fn({ data: JSON.stringify(payload) }));
  `);
  assert.deepEqual(nav.value('treeOrder("__archived__")'), ['top_b', 'top_a']);
  nav.run(`
    emit('message.appended', { message: { id: 'msg_new', topicId: 'top_a', seq: 1, createdAt: 30,
      from: { kind: 'member', id: 'owner' }, content: 'new', parts: [] } });
  `);
  assert.equal(nav.run('HL.topics.get("top_a").lastActiveAt'), 30);
  assert.deepEqual(nav.value('treeOrder("__archived__")'), ['top_a', 'top_b']);
  assert.equal(nav.run('rowIn("__archived__", "top_a").time'), 30);
  assert.equal(nav.run('draws'), 1, 'a message in a background topic redraws the navigation');
  nav.run(`
    emit('message.appended', { message: { id: 'msg_old', topicId: 'top_a', seq: 2, createdAt: 15,
      from: { kind: 'member', id: 'owner' }, content: 'late arrival', parts: [] } });
  `);
  assert.equal(nav.run('HL.topics.get("top_a").lastActiveAt'), 30, 'activity never moves backward');
  assert.deepEqual(nav.value('treeOrder("__archived__")'), ['top_a', 'top_b']);
});

test('the tree toolbar keeps folding and locating in one menu, hidden while filtering', () => {
  const nav = topicNav();
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js',
    'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/blocks.js', 'pdl/library/overlays.js');
  nav.run(`
    const topicToolbar = () => {
      const model = VM.hlNavTop();
      return PDL_BLOCKS.toolbar(pdl.views['nav.topicsTop'].blocks[0], model, model);
    };
  `);
  const menu = pdl.views['nav.topicsTop'].blocks[0].items.find(
    (item: { type: string }) => item.type === 'more',
  );
  assert.ok(menu);
  assert.equal(menu.when, '!$.filtering');
  assert.deepEqual(menu.items.map((item: { label: string }) => tZh(item.label)), ['全部展开', '全部折叠', '定位到当前主题', '收起主题栏']);
  assert.equal(menu.items[2].when, '!$.locateDisabled');
  assert.equal(menu.items.at(-1).act, 'hlNavCollapse');
  assert.match(nav.run('topicToolbar()') as string, /data-i="more"/);
  assert.doesNotMatch(nav.run('topicToolbar()') as string, /data-i="chevboth"/);
  assert.match(
    nav.run("menuHtml({ items: [{ label: 'Checked', act: 'noop', checked: true }, { label: 'Unchecked', act: 'noop', checked: false }] })") as string,
    /role="menuitemcheckbox" aria-checked="true"[\s\S]*role="menuitemcheckbox" aria-checked="false"/,
  );

  nav.run("HL.topic = addTopic('inside'); HU.topicQ = '找不到它'");
  assert.doesNotMatch(nav.run('topicToolbar()') as string, /data-i="more"/);
  nav.run("HU.topicQ = ''; go('system')");
  assert.equal(nav.run('VM.hlNavTop().locateDisabled'), true);
  assert.match(nav.run('topicToolbar()') as string, /data-i="more"/);
});

test('following a different topic defaults on via host settings, waits for its tree row, and yields to filtering, disabling, and same-topic jumps', async () => {
  const nav = topicNav();
  nav.run(`
    addTopic('start');
    addTopic('branch');
    addTopic('leaf', { parentId: 'branch' });
    HL.topic = { id: 'start' };
    hlOpenTopic = async id => (HL.topic = { id });
    const setFollow = value => {
      HLP.config = { groups: [{ scope: 'settings', fields: [{ key: 'topics.locateFollow', value }] }] };
    };
    let rowY = 400;
    let mounted = true;
    const sidebar = { scrollTop: 0, getBoundingClientRect: () => ({ top: 100, bottom: 300, height: 200 }),
      querySelector: () => mounted && { getBoundingClientRect: () => ({
        top: rowY - sidebar.scrollTop, bottom: rowY - sidebar.scrollTop + 32, height: 32,
      }) },
    };
    document.getElementById = id => id === 'hl-nav-scroll' ? sidebar : null;
    globalThis.CSS = { escape: id => id };
    render = keep => RENDER_AFTER.forEach(fn => fn(keep));
    render(true);
  `);
  await nav.run('Promise.resolve()');
  nav.run('HL_NAV_LOCATE = null; sidebar.scrollTop = 0; hlTopicFolds().branch = false; mounted = false');
  await nav.run('A.hlTopic({ id: "leaf" })');
  assert.equal(nav.run('hlTopicFolds().branch'), true);
  assert.equal(nav.run('HL_NAV_LOCATE.id'), 'leaf');
  assert.equal(nav.run('sidebar.scrollTop'), 0);
  nav.run('mounted = true; render(true)');
  await nav.run('Promise.resolve()');
  assert.equal(nav.run('sidebar.scrollTop'), 216);
  nav.run('rowY += 240; render(true)');
  await nav.run('Promise.resolve()');
  assert.equal(nav.run('sidebar.scrollTop'), 456);

  nav.run('HL_NAV_LOCATE = null; sidebar.scrollTop = 0');
  nav.run(`
    let jumped;
    hlJumpToMessage = (t, mid) => { jumped = [t.id, mid]; };
    A.hlAttentionGo({ a: 'chat-leaf/msg_here' });
    render(true);
  `);
  await nav.run('Promise.resolve()');
  assert.deepEqual(nav.value('jumped'), ['leaf', 'msg_here']);
  assert.equal(nav.run('sidebar.scrollTop'), 0);

  nav.run("HU.topicQ = '别的标题'");
  await nav.run('A.hlTopic({ id: "start" })');
  assert.deepEqual(nav.value('[HU.topicQ, HL_NAV_LOCATE, sidebar.scrollTop]'), ['别的标题', null, 0]);

  nav.run("HU.topicQ = ''; setFollow(false); sidebar.scrollTop = 0; A.hlAttentionGo({ a: 'chat-leaf' })");
  await nav.run('HL_TOPIC_OPEN.promise');
  assert.equal(nav.run('location.hash'), '#chat-leaf');
  assert.equal(nav.run('HL_NAV_LOCATE'), null);
  assert.equal(nav.run('sidebar.scrollTop'), 0);

  await nav.run('A.hlTopic({ id: "start" })');
  nav.run('setFollow(true); mounted = false');
  await nav.run('A.hlTopic({ id: "leaf" })');
  assert.equal(nav.run('HL_NAV_LOCATE.kind'), 'follow');
  nav.run('setFollow(false); mounted = true; render(true)');
  await nav.run('Promise.resolve()');
  assert.equal(nav.run('HL_NAV_LOCATE'), null);
  assert.equal(nav.run('sidebar.scrollTop'), 0);
});

test('bulk folding leaves other views alone and locating reveals the current topic in the sidebar', async () => {
  const nav = topicNav();
  nav.run(`
    addTopic('root');
    addTopic('parent', { parentId: 'root' });
    addTopic('leaf', { parentId: 'parent' });
    addTopic('quietRoot');
    addTopic('quietLeaf', { parentId: 'quietRoot' });
    addTopic('archTop', { archivedAt: 1 });
    addTopic('archChild', { parentId: 'archTop', archivedAt: 1 });
    const opened = () => Object.keys(S.folds['tree:hl-tree']).filter(key => S.folds['tree:hl-tree'][key]).sort();
    S.folds['tree:elsewhere'] = { keep: true };
    A.hlTopicFoldAll({ v: 'expand' }); hlNavFollow();
  `);
  assert.deepEqual(nav.value('opened()'), ['quietRoot', 'root', 'root/parent']);
  nav.run("hlTopicFolds().__archived__ = true; A.hlTopicFoldAll({ v: 'expand' }); hlNavFollow()");
  assert.deepEqual(nav.value('opened()'), ['__archived__', 'quietRoot', 'root', 'root/parent']);
  nav.run("HU.topicQ = '设计'; A.hlTopicFoldAll({ v: 'collapse' })");
  assert.deepEqual(nav.value('opened()'), ['__archived__', 'quietRoot', 'root', 'root/parent']);
  nav.run("HU.topicQ = ''; A.hlTopicFoldAll({ v: 'collapse' })");
  assert.deepEqual(nav.value('opened()'), []);
  assert.equal(nav.run('S.folds["tree:elsewhere"].keep'), true);

  nav.run(`
    const sidebarSelectors = [];
    const sidebar = { scrollTop: 65, getBoundingClientRect: () => ({ top: 100, bottom: 300 }),
      querySelector: sel => { sidebarSelectors.push(sel); return { getBoundingClientRect: () => ({ top: 390, bottom: 420 }) }; } };
    document.getElementById = id => id === 'hl-nav-scroll' ? sidebar : null;
    globalThis.CSS = { escape: id => id };
    render = keep => RENDER_AFTER.forEach(fn => fn(keep));
    HL.topic = { id: 'leaf', text: '草稿', addressMid: 'msg_here' };
    navHash();
    HU.topicQ = '别的标题';
    A.hlTopicLocate();
  `);
  await nav.run('Promise.resolve()');
  assert.deepEqual(nav.value('opened()'), ['root', 'root/parent']);
  assert.equal(nav.run('HU.topicQ'), '');
  assert.equal(nav.run('sidebar.scrollTop'), 185);
  assert.match(nav.run('sidebarSelectors[0]'), /data-id="leaf"/);
  assert.equal(nav.run('location.hash'), '#chat-leaf/msg_here');
  assert.equal(nav.run('HL.topic.text'), '草稿');

  nav.run("A.hlTopicFoldAll({ v: 'collapse' }); HL.topic = { id: 'archChild' }; A.hlTopicLocate()");
  await nav.run('Promise.resolve()');
  assert.deepEqual(nav.value('opened()'), ['__archived__']);
  assert.match(nav.run('sidebarSelectors[1]'), /data-id="archChild"/);
  nav.run("go('system'); HU.topicQ = '另一页筛选'; A.hlTopicLocate()");
  assert.equal(nav.run('HU.topicQ'), '另一页筛选');
  assert.equal(nav.run('sidebarSelectors.length'), 2);
});

test('each ancestor gets one descendant rollup with concurrent runners and distinct cards and mentions', () => {
  const nav = topicNav();
  nav.run(`
    const rootTopic = addTopic('root', { unreadCount: 7 });
    const middle = addTopic('mid', { title: '分支', parentId: 'root', unreadCount: 2 });
    const leaf = addTopic('leaf', { title: '末端', parentId: 'mid', unreadCount: 3, pinned: true });
    const other = addTopic('other');
    const archive = addTopic('arch', { title: '旧主题', parentId: 'mid', unreadCount: 4, archivedAt: 1 });
    HL.members = [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }, { id: 'c', name: '丙' }];
    HL.owner.handle = 'actual-owner';
    seedStatus('root', { running: ['c'], cards: 1, mentions: 1 });
    seedStatus('leaf', { running: ['a', 'b'], cards: 3, mentions: 1 });
    seedStatus('arch', { cards: 1, mentions: 1 }, 'archive');
  `);
  const root = () => nav.value('rowIn("", "root")');
  const branch = () => nav.value('rowIn("root", "mid")');
  const archive = () => nav.value('rowIn("", "__archived__")');
  assert.deepEqual(root().runners.map((m: { id: string }) => m.id), ['c']);
  assert.equal(root().unreadCount, 7);
  assert.equal(root().reminder, '有等你确认的事');
  assert.equal(root().mentionHandle, '@actual-owner');
  assert.equal(nav.run('rowIn("root", "mid")'), undefined, 'closed branches do not build rows');
  const rootTip = '子主题正在运行 · 分支 › 末端（甲、乙） · 子主题有 5 条未读消息 · 3 项待确认 · 1 条 @你';
  assert.equal(root().collapsedTip, rootTip);
  const archivedTip = '归档主题有 4 条未读消息 · 1 项待确认 · 1 条 @你';
  assert.equal(archive().collapsedTip, archivedTip);
  nav.run('hlTopicFolds().root = true');
  assert.equal(branch().mentionHandle, '');
  assert.equal(branch().unreadCount, 2);
  assert.equal(branch().collapsedTip, '子主题正在运行 · 末端（甲、乙） · 子主题有 3 条未读消息 · 3 项待确认 · 1 条 @你');
  nav.run("seedStatus('root', { unread: 0 }); hlTopicFolds().root = false");
  assert.equal(root().mentionHandle, '@actual-owner');
  assert.equal(root().collapsedTip, rootTip);
  nav.run("HU.topicQ = '分支'; seedSearch(['mid'])");
  assert.equal(nav.run('VM.hlNav().hits[0].items[0].collapsedTip'), undefined);
  nav.run(`
    HU.topicQ = '';
    HL_NAV.state.apply([{ type: 'move', from: ['root','mid','leaf'], to: ['other','leaf'] }]);
    leaf.parentId = 'other'; fixtureTopicPages();
  `);
  assert.equal(root().collapsedTip, '子主题有 2 条未读消息');
  assert.match(nav.run('rowIn("", "other").collapsedTip'), /末端（甲、乙）/);

  nav.run("leaf.archivedAt = 2; seedStatus('leaf', {}, 'archive'); fixtureTopicPages()");
  assert.equal(nav.run('rowIn("", "other").collapsedTip'), undefined);
  assert.equal(archive().collapsedTip, '归档主题正在运行 · other › 末端（甲、乙） · 归档主题有 7 条未读消息 · 4 项待确认 · 2 条 @你');
  nav.run("leaf.archivedAt = null; seedStatus('leaf', {}); fixtureTopicPages(); hlTopicFolds().other = true");
  assert.equal(nav.run('rowIn("other", "leaf").pinned'), true);
  assert.equal(archive().collapsedTip, archivedTip);

  nav.run("hlTopicFolds().other = false; seedStatus('leaf', { running: [], cards: 0, mentions: 0, unread: 0 })");
  assert.equal(nav.run('rowIn("", "other").collapsedTip'), '');
});

test('rendered tree arrows use the same collapsed hint for running and unread descendants', () => {
  const nav = topicNav();
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/page.js',
    'pdl/library/identity.js', 'pdl/library/blocks.js', 'pdl/library/rows.js');
  nav.run(`
    const BUILTIN_PALETTES = [], PDL_SYS_THEMES = [];
    pdlThemeLoad({ frags: pdl.frags, views: { 'nav.topics': pdl.views['nav.topics'] }, rows: pdl.rows }, {});
    defineI18n('zh', { common: { expand: '展开', collapse: '收起' } });
    addTopic('top_root', { title: '正在浏览', pinned: true, unreadCount: 7 });
    addTopic('top_mid', { title: '分支', parentId: 'top_root' });
    const lastTopic = addTopic('top_leaf', { title: '末端', parentId: 'top_mid', unreadCount: 3 });
    addTopic('top_arch', { title: '旧主题', archivedAt: 1, unreadCount: 4 });
    HL.members = [{ id: 'ownerAgent', name: '本主题成员' }, { id: 'helper', name: '子主题成员' }];
    pdlReads('who', { member: id => hlWho(hlMember(id)) });
    seedStatus('top_root', { running: ['ownerAgent'] });
    seedStatus('top_leaf', { running: ['helper'], cards: 1, mentions: 1 });
    HL.owner.handle = 'actual-owner';
    const treeHtml = () => {
      const model = VM.hlNav();
      const block = PDL_VIEWS['nav.topics'].blocks.find(b => b.type === 'tree');
      return PDL_BLOCKS.tree(block, model, model);
    };
    const searchHit = () => {
      const model = VM.hlNav();
      return pvRowHtml('hl.topicHit', model.hits[0].items[0], model, 'hl-topic-hits');
    };
  `);
  const row = (id: string) => {
    const html = nav.run('treeHtml()') as string;
    const match = html.match(/<div class="lr-head"[^>]*>.*?<\/div>/g)
      ?.find((line) => line.includes('data-id="' + id + '"') || new RegExp('data-p="(?:[^"]*/)?' + id + '"').test(line));
    assert.ok(match, 'rendered row ' + id);
    return match;
  };
  const arrow = (id: string) => row(id).match(/<(button|span) [^>]*class="tw"[^>]*>.*?<\/\1>/)?.[0] ?? '';
  const rootTip = '子主题正在运行 · 分支 › 末端（子主题成员） · 子主题有 3 条未读消息 · 1 项待确认 · 1 条 @你';
  assert.match(arrow('top_root'), /aria-expanded="false".*data-tip="子主题正在运行.*data-i="doubleRight"/);
  assert.ok(arrow('top_root').includes(' data-tip="' + rootTip + '"'));
  assert.equal((arrow('top_root').match(/<path /g) ?? []).length, 2);
  assert.match(arrow('__archived__'), /data-tip="归档主题有 4 条未读消息".*data-i="doubleRight"/);
  assert.doesNotMatch(nav.run('treeHtml()'), /data-id="top_leaf"/);
  assert.match(row('top_root'), /data-tone="run"[^>]*data-tip="本主题成员 正在运行"/);
  assert.match(row('top_root'), /data-i="pin"/);
  assert.match(row('top_root'), /class="badge count num" data-tip="7 条未读消息">7<\/span>/);
  assert.doesNotMatch(row('top_root'), /data-i="(?:pulse|bell)"/);

  nav.run(`
    const node = { attrs: {}, setAttribute(name, value) { this.attrs[name] = value; }, matches: () => false };
    const hint = rowIn('', 'top_root').collapsedTip;
    const control = { attrs: {}, dataset: { collapsedTip: hint, tip: hint }, innerHTML: '',
      closest: () => node, matches: sel => sel === '.tw', setAttribute(name, value) { this.attrs[name] = value; } };
    render = () => { throw new Error('Loaded tree folders should open in place'); };
    const toggleRoot = () => A.fold({ f: 'tree', l: 'hl-tree', p: 'top_root' }, control);
    toggleRoot();
  `);
  assert.equal(nav.run('node.attrs["data-open"]'), 'true');
  assert.equal(nav.run('control.attrs["aria-expanded"]'), 'true');
  assert.equal(nav.run('control.dataset.tip'), undefined);
  assert.match(nav.run('control.innerHTML'), /data-i="right"/);
  assert.match(arrow('top_root'), /aria-expanded="true".*data-i="right"/);
  assert.doesNotMatch(arrow('top_root'), / data-tip=|data-i="doubleRight"/);
  assert.match(arrow('top_mid'), /data-tip="子主题正在运行 · 末端（子主题成员）.*data-i="doubleRight"/);
  nav.run("hlTopicFolds()[hlTopicKey('top_mid')] = hlTopicFolds().__archived__ = true");
  assert.doesNotMatch(arrow('top_leaf'), /data-i=|data-tip=/);
  assert.match(row('top_leaf'), /3 条未读消息[\s\S]*@actual-owner/);
  for (const id of ['top_mid', '__archived__']) {
    assert.match(arrow(id), /data-i="right"/);
    assert.doesNotMatch(arrow(id), / data-tip=|data-i="doubleRight"/);
  }
  nav.run('toggleRoot()');
  assert.equal(nav.run('control.attrs["aria-expanded"]'), 'false');
  assert.equal(nav.run('control.dataset.tip'), rootTip);
  assert.match(nav.run('control.innerHTML'), /data-i="doubleRight"/);

  nav.run("HU.topicQ = '正在浏览'; seedSearch(['top_root'])");
  assert.match(nav.run('searchHit()'), /7 条未读消息/);
  assert.doesNotMatch(nav.run('searchHit()'), /子主题成员|未读消息 ·|data-i="(?:doubleRight|pulse|bell)"/);
  nav.run("HU.topicQ = ''; seedStatus('top_leaf', { running: [], cards: 0, mentions: 0 })");
  assert.match(arrow('top_root'), /data-tip="子主题有 3 条未读消息".*data-i="doubleRight"/);
  nav.run("seedStatus('top_leaf', { unread: 0 })");
  assert.match(arrow('top_root'), /data-i="right"/);
  assert.doesNotMatch(arrow('top_root'), / data-tip=|data-i="doubleRight"/);
});

test('opening an archived topic reveals its folder and leaves its original path available in the read-only chat', async () => {
  const nav = consoleNav(true);
  mountConsolePlugin(nav, 'inbox');
  nav.run(`
    const parent = { id: 'parent', title: '项目', tags: [], archivedAt: 1 };
    const archived = { id: 'archived', title: '调研', tags: [], parentId: parent.id, archivedAt: 1 };
    const active = { id: 'active', title: '实施', tags: [], archivedAt: null };
    fixtureTopics([parent, archived, active]);
    HL.topic = { id: archived.id, messages: [], live: {}, turns: {}, unread: [], attach: [], text: '草稿' };
    HL.members = [{ id: 'helper', name: '帮手', enabled: true }];
    HU.topicSet = { id: active.id, members: [] };
  `);
  assert.equal(nav.run('!!S.folds["tree:hl-tree"]?.__archived__'), false);
  await nav.run("A.hlTopic({ id: 'archived' })");
  assert.equal(nav.run('S.folds["tree:hl-tree"].__archived__'), true);
  assert.equal(nav.run('VM.hlChat().archivePath'), '项目 › 调研');
  assert.equal(nav.run('VM.hlChat().compose'), false);
  assert.equal(nav.run('VM.hlChat().fresh'), false);
  assert.equal(nav.run('VM.hlOverview().archived'), true);
  assert.equal(nav.run('JSON.stringify(VM.hlTopicSet().parents)'), '[["","（顶层）"]]');
  nav.run('parent.archivedAt = archived.archivedAt = null;');
  assert.equal(nav.run('VM.hlChat().compose'), true);
  assert.equal(nav.run('VM.hlChat().input.value'), '草稿');
});

test('markdown file links open in the workbench after normalizing file URLs and line suffixes', async () => {
  const nav = consoleNav(true);
  nav.run(`
    globalThis.located = [];
    globalThis.opened = [];
    globalThis.hlFetch = function (_method, url) {
      if (url.endsWith('/roots')) return Promise.resolve([]);
      globalThis.located.push(url);
      return Promise.resolve({ root: 0, path: 'artifacts/rfc.md' });
    };
  `);
  mountConsolePlugin(nav, 'works');
  nav.run(`
    HL.topic = { id: 'top_here' };
    S.route = 'chat';
    globalThis.hlFetch = function (_method, url) {
      if (url.endsWith('/roots')) return Promise.resolve([]);
      if (url.includes('/works/resource?')) {
        globalThis.located.push(url);
        return Promise.resolve({ resource: 'res:topic/top_here/artifacts/rfc.md', reveal: true, open: {} });
      }
      if (url.includes('/file?')) return Promise.resolve({ kind: 'text', text: '' });
      return Promise.resolve({});
    };
    ENGINE_PARTS.openTab = (_region, key) => { globalThis.opened.push(key.replace(/^file:/, '')); };
    render = () => {};
  `);
  await nav.run("A.fileOpen({ v: '///Users/me/.hostlet/topics/top_here/artifacts/rfc%201.md#L10-L20' })");
  await nav.run("A.fileOpen({ v: '/Users/me/workspace/hostlet/docs/topic-design.md:34' })");
  await nav.run("A.fileOpen({ v: './artifacts/notes.md:5' })");
  assert.equal(
    nav.run('JSON.stringify(located)'),
    JSON.stringify([
      '/api/topics/top_here/works/resource?' + new URLSearchParams({ path: '/Users/me/.hostlet/topics/top_here/artifacts/rfc 1.md' }),
      '/api/topics/top_here/works/resource?' + new URLSearchParams({ path: '/Users/me/workspace/hostlet/docs/topic-design.md' }),
    ]),
  );
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(opened)')),
    ['res:topic/top_here/artifacts/rfc.md', 'res:topic/top_here/artifacts/rfc.md', '0:artifacts/notes.md']);
});

test('an item route must match the plugin that registers it', () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js');
  nav.run(`
    PLUG_ROUTES.delete('other'); delete PAGES.other;
    hlPluginIndexApply([{ name: 'bad', state: 'started' }], {
      bad: { revision: 'r', views: { 'page.bad': { route: 'other', item: true, blocks: [] } } },
    });
  `);
  assert.equal(nav.run("PLUG_ROUTES.has('other')"), false, 'a mismatched item route is not registered');
  assert.equal(nav.run('PAGES.other'), undefined);
  nav.run('hlPluginIndexApply([], {})');
});

test('an item address beside a conversation opens its workbench panel and locates the item', () => {
  const nav = consoleNav(true);
  nav.run(`
    fixtureTopics([{ id: 'top_item', title: 'Item' }]);
    HL.topic = fixtureTopicAt(0);
    S.route = 'chat';
    globalThis.opened = null; globalThis.located = null; globalThis.globalPage = null;
    ENGINE_PARTS.openTab = function (region, key) { opened = [region, key]; };
    hlPluginSelect = function (key, context) { located = [key, context]; };
    pagesOpen = function (route, args, el, opts) { globalPage = [route, args, opts.exit]; };
    PLUG_ROUTES.set('plans', { space: 'workspace', item: true, panel: 'plans' });
  `);
  assert.equal(nav.run("hlOpen('plans/plan_one')"), true);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(opened)')), ['panel', 'plans']);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(located)')), ['plans', { item: 'plan_one' }]);
  assert.equal(nav.run('globalPage'), null, 'the conversation stays where it is');
  nav.run("opened = null; hlEffectiveMain = () => 'plans'; hlOpen('plans/plan_on_main')");
  assert.equal(nav.run('opened'), null, 'the main view already owns the item, so the side panel stays put');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(located)')), ['plans', { item: 'plan_on_main' }]);
  nav.run("S.route = 'home'; HL.topic = null; hlOpen('plans/plan_two')");
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalPage)')), ['plans', { p: 'plan_two' }, null]);
  nav.run("S.route = 'chat'; HL.topic = fixtureTopicAt(0); PLUG_ROUTES.set('other', { space: 'workspace', item: true, panel: '' }); hlOpen('other/thing')");
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalPage)')), ['other', { p: 'thing' }, 'back'], 'a plugin without a panel keeps a way back');
});

test('an item address from a conversation keeps a way back only within the current space', () => {
  const nav = consoleNav(true);
  nav.run(`
    fixtureTopics([{ id: 'top_item', title: 'Item' }]);
    HL.topic = fixtureTopicAt(0);
    S.route = 'chat';
    globalThis.globalPage = null;
    pagesOpen = function (route, args, el, opts) { globalPage = [route, args, opts.exit]; };
    PLUG_ROUTES.set('plans', { space: 'workspace', item: true, panel: '' });
    PLUG_ROUTES.set('skills', { space: 'settings', item: true, panel: '' });
  `);
  assert.equal(nav.run("hlOpen('plans/plan_three')"), true);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalPage)')), ['plans', { p: 'plan_three' }, 'back'], 'a workspace item route keeps a way back');
  nav.run('globalPage = null');
  assert.equal(nav.run("hlOpen('skills/topic-tidy')"), true);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalPage)')), ['skills', { p: 'topic-tidy' }, null], 'a settings item route switches spaces instead of covering the conversation');
});

test('an item address whose route is not registered names the missing plugin', () => {
  const nav = consoleNav(true);
  nav.run(`
    S.route = 'chat'; fixtureTopics([{ id: 't' }]); HL.topic = fixtureTopicAt(0);
    delete PAGES.plans; PLUG_ROUTES.delete('plans');
    HLP.plugins = [{ name: 'plans', state: 'stopped' }];
    ms = function () { return 0; };
  `);
  assert.equal(nav.run("hlOpen('plans/plan_x')"), true);
  assert.equal(nav.run('S.toast'), '需要插件「plans」才能打开这条链接');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(S.toastAct)')), { label: '打开插件', act: 'hlGo', data: { a: 'plugins/plans' } });
  nav.run("HLP.plugins = []; hlOpen('plans/plan_x')");
  assert.equal(nav.run('S.toast'), '这个链接当前打不开');
  assert.equal(nav.run('S.toastAct'), null);
});

test('sending waits for autosave and uses the receipt revision for edits made during send', async () => {
  const nav = consoleNav(true);
  nav.run(`
    HL.topic = { id: 't', text: '', attach: [], draft: { revision: 0, text: '', replyTo: null, quote: null, refs: [] } };
    render = hlComposerLoad = () => {};
    hlEffectiveMain = () => HL_CONVERSATION.id;
    let releaseSave, releaseSend;
    const requests = [];
    hlFetch = (method, path, body) => {
      requests.push([method, body]);
      if (requests.length === 1) return new Promise(resolve => { releaseSave = resolve; });
      if (method === 'POST') return new Promise(resolve => { releaseSend = resolve; });
      return Promise.resolve({ revision: body.revision + 1, text: body.text, replyTo: body.replyTo, quote: body.quote, refs: body.refs });
    };
    hlSaveComposerText('hl-input', '原稿');
    hlDraftFlush();
    const sent = A.send();
  `);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(nav.run('requests.length'), 1);
  nav.run("releaseSave({ revision: 1, text: '原稿', replyTo: null, quote: null, refs: [] })");
  await new Promise<void>(resolve => setImmediate(resolve));
  nav.run("hlSaveComposerText('hl-input', '新稿'); hlDraftFlush()");
  nav.run("releaseSend({ draft: { revision: 2, text: '', replyTo: null, quote: null, refs: [] } })");
  await nav.run('sent');
  await nav.run('Promise.all(hlDraftWrites.values())');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(requests)')), [
    ['PUT', { revision: 0, text: '原稿', replyTo: null, quote: null, refs: [] }],
    ['POST', { content: '原稿', draftRevision: 1 }],
    ['PUT', { revision: 2, text: '新稿', replyTo: null, quote: null, refs: [] }],
  ]);
  assert.equal(nav.run('HL.topic.text'), '新稿');
});

test('render reports the original frame error, recovers on the next paint and returns to the action', () => {
  const nav = consoleNav();
  nav.run(`
    START_BOOT = true;
    RENDER_BEFORE.length = 0;
    const fault = new Error('interrupted DOM patch'), reported = [], calls = [];
    globalThis.reportError = error => reported.push(error);
    let fail = true;
    renderAll = () => {
      calls.push('full paint');
      if (fail) {
        ctBegin();
        RENDERING = true;
        keptStub('leaf:main', '<main></main>');
        throw fault;
      }
    };
    renderLocal = () => { calls.push('local paint'); return true; };
    render(true);
    calls.push('save');
  `);
  assert.equal(nav.run('reported.length === 1 && reported[0] === fault'), true);
  assert.equal(nav.run('!RENDERING && RENDER_CHANGED === null && STATE_SNAP === null && !Object.keys(KEPT_HTML).length'), true);
  assert.equal(nav.run('CT_SEEN === null && CT_CACHED === null && UNITS_SEEN === null && UNITS_KEPT === null'), true);
  nav.run('fail = false; render(true); render(true)');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(calls)')), ['full paint', 'save', 'full paint', 'local paint']);
  nav.run('ENGINE_PARTS.deferRender = () => { throw fault; }; render(true)');
  assert.equal(nav.run('reported.length === 2 && reported[1] === fault'), true);
});

test('a synchronous draft queue failure releases the send lock and leaves the text for retry', async () => {
  const nav = consoleNav(true);
  nav.run(`
    HL.topic = { id: 't', text: 'retry me', attach: [], topicRefs: new Map(), draft: { revision: 0 } };
    render = hlComposerPickerClose = hlComposerLoad = () => {};
    hlEffectiveMain = () => HL_CONVERSATION.id;
    const queue = hlDraftWrite, posted = [];
    hlDraftWrite = () => { throw new Error('queue setup failed'); };
    hlFetch = async (method, path, body) => { if (method === 'POST') posted.push(body.content); return {}; };
  `);
  await assert.rejects(async () => nav.run('A.send()'), /queue setup failed/);
  assert.equal(nav.run('HL.topic.draft.sending'), false);
  assert.equal(nav.run('HL.topic.text'), 'retry me');
  await nav.run('hlDraftWrite = queue; A.send()');
  assert.equal(nav.run('HL.topic.draft.sending'), false);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(posted)')), ['retry me']);
});

test('composer send still completes and unlocks when painting the sending state throws', async () => {
  const nav = consoleNav(true);
  nav.run(`
    const editor = { id: 'hl-input', value: '第一句' };
    document.getElementById = id => id === 'hl-input' ? editor : null;
    HL.topic = { id: 't', text: '第一句', attach: [], topicRefs: new Map(), draft: { revision: 0, text: '第一句', replyTo: null, quote: null, refs: [] } };
    HU.floor = null; HU.quote = '';
    hlEffectiveMain = () => HL_CONVERSATION.id;
    hlComposerLoad = hlComposerPickerClose = hlDropComposeRefs = () => {};
    hlFail = error => { globalThis.__sendFailure = error.message; };
    const posts = [];
    hlFetch = async (method, path, body) => {
      posts.push({ method, path, body });
      return { draft: { revision: (body?.draftRevision ?? 0) + 1, text: '', replyTo: null, quote: null, refs: [] } };
    };
    let renders = 0;
    render = () => { renders++; if (renders === 1) throw new Error('paint exploded'); };
    let firstError = '';
    try { A.send(); } catch (error) { firstError = error.message; }
  `);
  assert.equal(nav.run('firstError'), 'paint exploded');
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(nav.run('posts.filter(p => p.method === "POST" && p.path === "/api/topics/t/messages").length'), 1);
  assert.equal(nav.run('HL.topic.draft.sending'), false);
  nav.run(`
    editor.value = HL.topic.text = '第二句';
    render = () => {};
    A.send();
  `);
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(nav.run('posts.filter(p => p.method === "POST" && p.path === "/api/topics/t/messages").length'), 2);
});

test('new-topic send still completes and unlocks when painting the sending state throws', async () => {
  const nav = consoleNav(true);
  nav.run(`
    const editor = { id: 'hl-input', value: '开新题' };
    document.getElementById = id => id === 'hl-input' ? editor : null;
    HL.topic = null; HU.newText = ''; HU.newParent = ''; HU.newFrom = null; HU.newSending = false;
    hlComposerPickerClose = hlComposerLoad = () => {};
    hlEffectiveMain = () => HL_CONVERSATION.id;
    hlOpenTopic = async id => { HL.topic = { id, text: '', attach: [], topicRefs: new Map(), draft: { revision: 0 }}; };
    go = () => {};
    const posts = [];
    hlFetch = async (method, path, body) => {
      posts.push({ method, path, body });
      if (method === 'POST' && path === '/api/topics') return { id: 'top_new_' + posts.length };
      return {};
    };
    let renders = 0;
    render = () => { renders++; if (renders === 1) throw new Error('paint exploded'); };
    let firstError = '';
    try { A.send(); } catch (error) { firstError = error.message; }
  `);
  assert.equal(nav.run('firstError'), 'paint exploded');
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(nav.run('posts.filter(p => p.method === "POST" && p.path === "/api/topics").length'), 1);
  assert.equal(nav.run('posts.filter(p => p.path.endsWith("/messages"))[0].body.content'), '开新题');
  assert.equal(nav.run('HU.newSending'), false);
  nav.run(`
    HL.topic = null;
    editor.value = '再开新题';
    render = () => {};
    A.send();
  `);
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(nav.run('posts.filter(p => p.method === "POST" && p.path === "/api/topics").length'), 2);
});

test('a draft list request started before a local clear cannot resurrect the draft', async () => {
  const { run } = consoleNav(true);
  const remaining = await run(`(async () => {
    const cleared = { topicId: 'cleared', revision: 1, text: 'old draft' };
    const remote = { topicId: 'elsewhere', revision: 2, text: 'new remote draft' };
    HL.drafts = [cleared];
    let answer;
    hlFetch = (method, path) => path === '/api/drafts'
      ? new Promise(resolve => { answer = resolve; })
      : Promise.resolve({ revision: 2 });
    const loading = hlRefreshDraftEntries(new AbortController().signal);
    await hlDraftClearNow('cleared');
    answer([cleared, remote]);
    await loading;
    return HL.drafts.map(d => d.topicId).join(',');
  })()`);
  assert.equal(remaining, 'elsewhere');
});

test('sending an inbox draft uses its edited attachment marks, target, and refs and only clears the composer after success', async () => {
  const nav = consoleNav(true);
  mountConsolePlugin(nav, 'inbox');
  nav.run(`
    const keep = { name: 'notes [1].txt', path: 'attachments/notes [1].txt', size: 12 };
    const drop = { name: 'drop.txt', path: 'attachments/drop.txt', size: 8 };
    const unrelated = { name: 'literal.txt', path: 'attachments/literal.txt', size: 8 };
    const ref = { id: 'ref_1', kind: 'selection', label: '引用片段', excerpt: '选中的句子' };
    const entry = { topicId: 't', replyTo: 'm_floor', quote: null, refs: [ref], revision: 3, text: '原稿 [notes [1].txt] [drop.txt]' };
    const card = { key: 'd:t', topic: 't' };
    const caption = '改好的稿 [notes [1].txt] [literal.txt]';
    HL.drafts = [entry];
    HL.topic = { id: 't', text: entry.text, attach: [keep, drop], draft: { ...entry } };
    HU.floor = { thread: 'm_head', mid: 'm_floor' };
    HU.composeRefs.t = [ref];
    hlAttachKeep('t', [keep, drop, unrelated]);
    INPUTS['plugin:inbox/type']({ target: { dataset: { ...card, kind: 'draft' }, value: caption } });
    render = hlComposerLoad = () => {};
    hlEffectiveMain = () => HL_CONVERSATION.id;
    const posts = [], errors = [];
    hlFail = error => errors.push(error.message);
    hlFetch = async (method, path, body) => {
      if (path !== '/api/topics/t/messages') return [];
      posts.push(body);
      if (posts.length === 1) throw Error('send failed');
      return { draft: { revision: body.draftRevision + 1, text: '', replyTo: null, quote: null, refs: [] } };
    };
  `);
  await nav.run("A['plugin:inbox/draftSend'](card)");
  assert.equal(nav.run("JSON.stringify([HL.topic.text, HL.topic.attach, hlReadCachedAttachments('t'), VM['plugin:inbox/drawer']().groups.find(g => g.key === 'drafts').items[0].inputVal, HU.floor.mid, hlComposeRefs('t').length])"),
    nav.run('JSON.stringify([entry.text, [keep, drop], [keep, drop, unrelated], caption, "m_floor", 1])'));
  assert.equal(nav.run('JSON.stringify(errors)'), '["send failed"]');

  await nav.run("A['plugin:inbox/draftSend'](card)");
  assert.equal(nav.run("JSON.stringify([HL.topic.text, HL.topic.attach, hlReadCachedAttachments('t'), HU.floor, hlComposeRefs('t')])"), '["",[],[],null,[]]');
  await nav.run("HL.topic.text = '只发文字'; A.send()");
  const sent = { content: '> 引用片段\n> 选中的句子\n\n改好的稿 [notes [1].txt] [literal.txt]', attachments: ['attachments/notes [1].txt'], replyTo: 'm_floor', draftRevision: 3 };
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(posts)')), [sent, sent, { content: '只发文字', draftRevision: 4 }]);
});

test('an edited inbox card holds its attachment association, target, refs, and revision while a newer draft saves', async () => {
  const nav = consoleNav(true);
  mountConsolePlugin(nav, 'inbox');
  nav.load('pdl/library/rows.js');
  await nav.run(`
    fixtureTopics([{ id: 't', title: '收件箱草稿' }, { id: 'other', title: '另一个主题' }]);
    const oldFile = { name: 'old.txt', path: 'attachments/old.txt', size: 8 };
    const newFile = { name: 'new.txt', path: 'attachments/new.txt', size: 8, pendingRevision: 2 };
    const oldRef = { id: 'ref_old', kind: 'selection', label: '旧选区', excerpt: '旧引文' };
    const newRef = { id: 'ref_new', kind: 'selection', label: '新选区', excerpt: '新引文' };
    const original = { topicId: 't', replyTo: 'msg_a', quote: null, refs: [oldRef], revision: 1, text: '第一版 [old.txt]' };
    const newer = { topicId: 't', replyTo: 'msg_b', quote: null, refs: [newRef], revision: 2, text: '新稿 [new.txt]' };
    const other = { topicId: 'other', replyTo: null, quote: null, refs: [], revision: 1, text: '另一张卡的草稿' };
    const card = { key: 'd:t', topic: 't' };
    const caption = '旧卡片 [old.txt]，手打 [new.txt]';
    HL.drafts = [original, other];
    HL.topic = { id: 't', text: original.text, attach: [oldFile], draft: { ...original } };
    HU.floor = { thread: 'msg_a', mid: 'msg_a' };
    HU.composeRefs.t = [oldRef];
    hlAttachKeep('t', [oldFile]);
    render = () => {};
    foldRow({ l: 'hl-inbox', k: card.key });
    const cards = VM['plugin:inbox/drawer']().groups.find(group => group.key === 'drafts').items;
    const cardReads = new Set(), otherReads = new Set();
    READ_SCOPES.push(cardReads);
    const shown = cards[0];
    READ_SCOPES.pop();
    READ_SCOPES.push(otherReads);
    const otherShown = cards[1];
    READ_SCOPES.pop();
    keyedChanged();
    INPUTS['plugin:inbox/type']({ target: { dataset: { ...card, kind: 'draft', draftSource: JSON.stringify(shown.draftSource) }, value: caption } });
    const changedByEdit = keyedChanged();
    HL.drafts = [newer, other];
    hlAttachKeep('t', [newFile]);
    const autosave = Promise.withResolvers();
    hlDraftWrite('t', async () => {
      await autosave.promise;
      Object.assign(HL.topic.draft, newer);
      HL.topic.text = newer.text;
      HL.topic.attach = [newFile];
      HU.floor = { thread: 'msg_b', mid: 'msg_b' };
      HU.composeRefs.t = [newRef];
    });
    const posts = [];
    hlFetch = async (method, path, body) => {
      posts.push(body);
      return {};
    };
    const sent = A['plugin:inbox/draftSend'](card);
    autosave.resolve();
    sent;
  `);
  assert.equal(nav.run('changedByEdit.some(token => cardReads.has(token))'), true);
  assert.equal(nav.run('changedByEdit.some(token => otherReads.has(token))'), false);
  assert.equal(nav.run('otherShown.inputVal'), '另一张卡的草稿');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(posts)')), [
    { content: '> 旧选区\n> 旧引文\n\n旧卡片 [old.txt]，手打 [new.txt]', attachments: ['attachments/old.txt'], replyTo: 'msg_a', draftRevision: 1 },
  ]);
  assert.equal(nav.run("JSON.stringify([HL.topic.text, HL.topic.draft.revision, HL.topic.attach, hlReadCachedAttachments('t'), HU.floor.mid, hlComposeRefs('t'), HL.drafts])"),
    nav.run('JSON.stringify([newer.text, newer.revision, [newFile], [newFile], "msg_b", [newRef], [newer, other]])'));
});

test('reopening a draft prunes sent attachments while a newer upload waits for its save', async () => {
  const nav = consoleNav(true);
  nav.run(`
    fixtureTopics([{ id: 'top_draft', title: '草稿' }]);
    const keep = { name: 'notes [1].txt', path: 'attachments/notes [1].txt', size: 12, pendingRevision: 5 };
    const stale = { name: 'review.txt', path: 'attachments/review.txt', size: 8 };
    localStorage.setItem('hostlet.attach.top_draft', JSON.stringify([stale, keep]));
    let stored = { revision: 2, text: '' };
    const posts = [];
    hlFetch = async (method, path, body) => {
      if (method === 'POST') {
        posts.push(body);
        return { draft: { revision: body.draftRevision + 1, text: '' } };
      }
      if (path.endsWith('/draft')) return stored;
      if (path.endsWith('/state')) return { live: [], unread: [] };
      return [];
    };
    hlFilesFor = hlAboutRead = hlPanelApplyTopic = hlComposerLoad = render = () => {};
    hlEffectiveMain = () => HL_CONVERSATION.id;
  `);
  await nav.run("hlOpenTopic('top_draft')");
  assert.equal(nav.run("hlAttachmentRow(HL.topic, 'hl-input')"), null);
  assert.equal(nav.run("localStorage.getItem('hostlet.attach.top_draft')"), nav.run('JSON.stringify([keep])'));

  const literal = '下一条纯文字，仅举例 [review.txt]';
  await nav.run(`stored = { revision: 3, text: ${JSON.stringify(literal)} }; hlOpenTopic('top_draft')`);
  assert.equal(nav.run("hlAttachmentRow(HL.topic, 'hl-input')"), null);
  await nav.run('A.send()');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(posts)')), [{ content: literal, draftRevision: 3 }]);

  await nav.run("stored = { revision: 5, text: '未发 [notes [1].txt] [图片1]' }; hlOpenTopic('top_draft')");
  assert.equal(nav.run('HL.topic.text'), '未发 [notes [1].txt] [图片1]');
  assert.equal(nav.run('JSON.stringify(HL.topic.attach)'), nav.run('JSON.stringify([keep])'));
});

test('Markdown accepts CommonMark angle targets and local paths in inline code', async () => {
  const nav = consoleNav(true);
  nav.run(`
    fixtureTopics([{ id: 't', dir: '/Users/me/topic' }]);
    HL.topic = fixtureTopicAt(0);
    hlFetch = async (_method, url) => url.endsWith('/roots')
      ? [{ root: '0', dir: '/Users/me/topic' }, { root: '1', dir: '/Users/me/ref' }, { root: '2', dir: '/Users/me/.hostlet/topics/top_reference' }]
      : [];
    render = () => {};
  `);
  mountConsolePlugin(nav, 'works');
  await flushConsolePromises();
  const show = (md: string) => nav.run('mdHtml(' + JSON.stringify(md) + ')') as string;
  const path = '/Users/me/.hostlet/topics/top_x/artifacts/rfc-SDK 示例.md';
  const angle = show('[这份 RFC](<' + path + '>)');
  assert.match(angle, /data-act="fileOpen"/);
  assert.match(angle, /data-v="\/Users\/me\/\.hostlet\/topics\/top_x\/artifacts\/rfc-SDK 示例\.md"/);
  assert.match(angle, />这份 RFC</);
  assert.match(show('`/Users/me/topic/artifacts/a.md`'), /data-act="fileOpen"[^>]*data-v="\/Users\/me\/topic\/artifacts\/a\.md"/);
  assert.match(show('`/Users/me/ref/rfc 1.md:12`'), /data-act="fileOpen"[^>]*data-v="\/Users\/me\/ref\/rfc 1\.md"/);
  assert.match(show('`/Users/me/.hostlet/topics/top_reference/attachments/image (8).png`'),
    /data-act="fileOpen"[^>]*data-v="\/Users\/me\/\.hostlet\/topics\/top_reference\/attachments\/image \(8\)\.png"/);
  assert.match(show('`/Users/elsewhere/a.md`'), /<code>\/Users\/elsewhere\/a\.md<\/code>/);
});

test('Markdown recognizes one-line and multiline display math while preserving formulas inside code fences', () => {
  const nav = consoleNav(true);
  const markdown = ['$$x^2$$', 'Inline $x^2$.', '$$', 'y^2', '$$', '```text', '$$', '$$z^2$$', '$$', '```'].join('\n');
  const html = nav.run('mdLite(' + JSON.stringify(markdown) + ')') as string;
  const formulas = [...html.matchAll(/<div class="md-rich" data-rich="math" data-src="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(formulas, ['x^2', 'y^2']);
  assert.match(html, /<span class="md-rich" data-rich="math" data-inline data-src="x\^2"/);
  assert.ok(html.includes('<pre><code>$$\n$$z^2$$\n$$</code></pre>'));
});

test('Markdown closes backtick blocks only with sufficiently long bare fences', () => {
  const nav = consoleNav(true);
  const render = (text: string) => nav.run('mdLite(' + JSON.stringify(text) + ')');
  const code = ['first', '```', '```sh', '```` still code', 'last'].join('\n');
  assert.equal(render('````\n' + code + '\n`````  \nafter fence'),
    '<div class="md"><pre><code>' + code + '</code></pre><p>after fence</p></div>');
  assert.doesNotMatch(render('```sh `literal`\nordinary line'), /<pre>/);
});

test('Markdown keeps a multiline background report in literal command and output blocks', () => {
  const nav = consoleNav(true);
  const title = '后台任务结束（退出码 0，用时 2 秒）：';
  const command = ['  set -eu', '# heading', '- list item', '> quote', '* bullet', '$var and $x^2$'].join('\n');
  const output = '```\n```sh\nhttps://example.net/output';
  const content = [title, '```', command, '```', '', '输出（末尾部分）：', '````', output, '````'].join('\n');
  const html = nav.run('hlMdMsg(' + JSON.stringify({ from: { kind: 'member', id: 'background' }, content }) + ')');
  assert.equal(html, '<div class="md"><p>' + title + '</p><pre><code>' + command.replace('>', '&gt;') +
    '</code></pre><p>输出（末尾部分）：</p><pre><code>' + output + '</code></pre></div>');
});

test('Markdown keeps link labels and follows the host topic for absolute paths and resource links', async () => {
  const nav = consoleNav(true);
  const address = 'chat-top_parent/msg_original';
  const inline = nav.run(`mdHtml('[原楼交付](#${address})')`) as string;
  assert.match(inline, /data-act="hlGo" data-a="chat-top_parent\/msg_original"/);
  assert.match(inline, />原楼交付<\/a>/);
  assert.doesNotMatch(inline.replace(/<[^>]*>/g, ''), /chat-top_parent|msg_original/);
  assert.match(nav.run("mdHtml('`[语法](#chat-top_parent/msg_original)`')") as string, /<code>\[语法\]/);

  nav.run(`
    fixtureTopics([{ id: 'parent', dir: '/topics/parent' }, { id: 'child', dir: '/topics/child' }]);
    HL.topic = fixtureTopicAt(1);
    const openedIn = [], switches = [];
    let readFrom, mayReadHere = true;
    A.hlTopic = ({ id, after }) => { switches.push(id); HL.topic = hlTopic(id); return after(); };
    hlFetch = async (_method, path) => {
      if (path.endsWith('/roots')) return [];
      if (path.includes('/works/resource?')) {
        readFrom = path;
        return { resource: 'res:topic/parent/artifacts/shared.md', reveal: true, open: {}, ...(mayReadHere ? {} : { topicId: 'parent' }) };
      }
      if (path.includes('/file?')) {
        return { kind: 'text', text: '' };
      }
      return {};
    };
    ENGINE_PARTS.openTab = (_region, key) => openedIn.push([HL.topic.id, key.slice('file:'.length)]);
    render = () => {};
  `);
  mountConsolePlugin(nav, 'works');
  await nav.run("A.fileOpen({ v: '/topics/parent/artifacts/shared.md' })");
  assert.equal(nav.run('readFrom'), '/api/topics/child/works/resource?path=%2Ftopics%2Fparent%2Fartifacts%2Fshared.md');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(openedIn)')), [['child', 'res:topic/parent/artifacts/shared.md']]);
  await nav.run("mayReadHere = false; A.fileOpen({ v: '/topics/parent/artifacts/shared.md' })");
  await nav.run("HL.topic = hlTopic('child'); hlOpenSelectionSource('child', { resource: 'res:topic/parent/artifacts/shared.md' });");
  assert.equal(nav.run('readFrom'), '/api/topics/child/works/resource?' + new URLSearchParams({
    resource: 'res:topic/parent/artifacts/shared.md', sourceTopicId: 'child',
  }));
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(switches)')), ['parent', 'parent']);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(openedIn)')), [
    ['child', 'res:topic/parent/artifacts/shared.md'], ['parent', 'res:topic/parent/artifacts/shared.md'], ['parent', 'res:topic/parent/artifacts/shared.md'],
  ]);
});

test('Files shows a second document side by side, opens into the side last used and links media of the same kind', async () => {
  const nav = consoleNav(true);
  nav.run(`
    HL.topic = { id: 'top_here' };
    fixtureTopics([HL.topic]);
    hlEffectiveMain = () => 'files';
    render = () => {};
    ENGINE_PARTS.tabVisible = () => [];
    const opened = [];
    ENGINE_PARTS.openTab = (_region, key) => opened.push(key);
    const media = { capabilities: { actions: ['open', 'goto', 'play', 'pause'], link: ['playback'] }, kind: 'viewer', viewer: '/works/view.html', renderer: 'video' };
    const windowListeners = {}, sent = [], frames = {};
    window.addEventListener = (type, listener) => (windowListeners[type] ||= []).push(listener);
    for (const side of ['a', 'b', 'c']) frames[side] = { contentWindow: { postMessage: (message) => sent.push([side, message]) } };
    document.querySelector = (selector) => frames[['a', 'b', 'c'].find((side) => selector.replace(/[^a-z0-9]/gi, '').includes('artifacts' + side + 'mp4'))] || null;
    const post = (side, data) => windowListeners.message.forEach((listener) => listener({ origin: location.origin,
      source: frames[side].contentWindow, data: { channel: 'hostlet-frame/v1', ...data } }));
    const viewers = { a: 'va', b: 'vb', c: 'vc' };
    const ask = () => sent.filter(([, m]) => m.report).at(-1)[1].report;
    const changed = (side, event, time, report) => post(side, { type: 'link.changed', viewer: viewers[side], event, time, scroll: 0, report });
    const entry = (name) => ({ name, path: 'artifacts/' + name, dir: false, resource: 'res:topic/top_here/artifacts/' + name });
    hlFetch = async (_method, url) => {
      if (url.endsWith('/roots')) return [{ root: '0', name: '主题目录', dir: '/t' }];
      if (url.includes('/files?')) return ['a.mp4', 'b.mp4', 'c.mp4', 'd.md'].map(entry);
      if (url.includes('/file?')) {
        const query = new URLSearchParams(url.split('?')[1]);
        const path = query.get('path') || query.get('resource').replace('res:topic/top_here/', '');
        const resource = 'res:topic/top_here/' + path;
        return path.endsWith('.mp4') ? { ...media, path, resource } : { path, resource, kind: 'text', text: '# D', renderer: 'markdown' };
      }
      return [];
    };
  `);
  mountConsolePlugin(nav, 'works');
  const state = (expression: string) => JSON.parse(nav.run('JSON.stringify(' + expression + ')'));
  const files = "VM['plugin:works/hlFiles']()";
  const sides = () => state(`[${files}.file?.key, ${files}.compare?.key]`);
  nav.run(`S.route = 'chat'; S.panel = 'chat'; A['plugin:works/hlFileOpen']({ p: '0:artifacts/a.mp4', here: true }); ${files};`);
  await flushConsolePromises();
  nav.run(`${files}; A['plugin:works/hlFileTreeAction']({ op: 'compare', k: '0:artifacts/a.mp4' })`);
  assert.equal(nav.run(`${files}.comparing`), false, 'the file already on the left does not open twice');
  nav.run(`A['plugin:works/hlFileTreeAction']({ op: 'compare', k: '0:artifacts/b.mp4' })`);
  await flushConsolePromises();
  assert.deepEqual(state(`[${files}.comparing, ${files}.file?.key, ${files}.compare?.key, ${files}.file.canLink, ${files}.compare.canClose]`),
    [true, '0:artifacts/a.mp4', '0:artifacts/b.mp4', true, true]);

  await nav.run("A['plugin:works/hlFileOpen']({ p: 'res:topic/top_here/artifacts/a.mp4' })");
  assert.deepEqual(sides(), ['0:artifacts/a.mp4', '0:artifacts/b.mp4'], 'a resource address names the same original as its tree path');

  nav.run("post('a', { type: 'nav.open', href: '#chat-top_here' })");
  await nav.run("A.fileOpen({ v: './artifacts/d.md' })");
  assert.deepEqual(sides(), ['0:artifacts/d.md', '0:artifacts/b.mp4'], 'a link replaces the side whose viewer sent it');
  nav.run("post('b', { type: 'nav.open', href: '#chat-top_here' })");
  await nav.run("A.fileOpen({ v: './artifacts/c.mp4' })");
  assert.deepEqual(sides(), ['0:artifacts/d.md', '0:artifacts/c.mp4']);
  nav.run(`A['plugin:works/hlFileBack']({ side: 'left' }); A['plugin:works/hlFileOpen']({ p: '0:artifacts/b.mp4', here: true }); A['plugin:works/hlFileBack']({ side: 'right' })`);
  assert.deepEqual(sides(), ['0:artifacts/b.mp4', '0:artifacts/c.mp4'], 'going back skips the original already shown on the other side');
  nav.run("A['plugin:works/hlFileOpen']({ p: '0:artifacts/a.mp4', here: true })");
  assert.deepEqual(sides(), ['0:artifacts/a.mp4', '0:artifacts/c.mp4']);

  assert.equal(state(`${files}.file.canLink`), true);
  nav.run(`sent.splice(0); changed('a', 'ready', 2); changed('c', 'ready', 12); ${files}`);
  assert.deepEqual(state("sent.map(([side, m]) => [side, m.type, m.report === ask()])"), [['a', 'link.control', true], ['c', 'link.control', true]],
    'two viewers of the same kind link by themselves once both pages are ready');
  nav.run("const first = ask(); sent.splice(0); changed('a', 'report', 2, first); changed('c', 'report', 12, first)");
  await flushConsolePromises();
  nav.run(`${files}; changed('a', 'goto', 5)`);
  assert.deepEqual(state("sent.splice(0).map(([side, m]) => [side, m.resource, m.event, m.time, m.muted])"), [
    ['c', 'res:topic/top_here/artifacts/c.mp4', null, null, true],
    ['c', 'res:topic/top_here/artifacts/c.mp4', 'goto', 15, null],
  ], 'linking mutes the right side, then the right follows with the offset both sides had');
  nav.run("changed('a', 'scroll', 5)");
  assert.equal(state('sent.length'), 0, 'only what both viewers declare is linked');
  nav.run("A['plugin:works/hlFileLink']()");
  assert.deepEqual(state("sent.splice(0).map(([side, m]) => [side, m.muted])"), [['c', false]], 'unlinking gives the right side its sound back');
  nav.run(`changed('a', 'goto', 6); ${files}`);
  assert.deepEqual(state(`[${files}.file.linkLabel, sent.length]`), ['联动', 0], 'an unlinked pair stays unlinked');
  nav.run("A['plugin:works/hlFileLink'](); changed('a', 'report', 5, ask()); changed('c', 'report', 15, ask())");
  await flushConsolePromises();
  nav.run("sent.splice(0); changed('a', 'goto', 6)");
  assert.deepEqual(state("sent.map(([side, m]) => [side, m.event, m.time])"), [['c', 'goto', 16]], 'linking again asks both sides where they are again');
  nav.run("viewers.c = 'vc2'; sent.splice(0); changed('c', 'ready', 0); changed('a', 'goto', 7)");
  assert.deepEqual(state("sent.splice(0).map(([side, m]) => [side, m.event ?? null, m.muted])"), [['c', null, false]],
    'a viewer reloaded from its own menu ends the link: nothing follows, and the mute is given back');
  assert.equal(state(`${files}.file.linkLabel`), '联动');
  nav.run('var fresh = ask()');
  assert.deepEqual(state("sent.splice(0).map(([side, m]) => [side, m.report === fresh])"), [['a', true], ['c', true]], 'a fresh link starts from both pages');
  nav.run("changed('a', 'report', 7, fresh); changed('c', 'report', 0, fresh)");
  await flushConsolePromises();
  assert.deepEqual(state(`[${files}.file.linkLabel, sent.splice(0).map(([side, m]) => [side, m.muted])]`), ['取消联动', [['c', true]]]);
  nav.run("A['plugin:works/hlFileReload']({ p: '0:artifacts/c.mp4' })");
  assert.deepEqual(state(`[${files}.file.linkLabel, sent.map(([side, m]) => [side, m.muted])]`), ['联动', [['c', false]]],
    'reloading from Files ends the link until the new page is ready');

  nav.run("post('c', { type: 'nav.open', href: '#chat-top_here' })");
  await nav.run("A['plugin:works/hlFileOpen']({ p: 'res:topic/top_here/artifacts/a.mp4', initialUrl: '/works/view.html?resource=a&locator=23' })");
  assert.deepEqual(state(`[${files}.file.key, ${files}.file.viewer, ${files}.compare.key]`),
    ['0:artifacts/a.mp4', '/works/view.html?resource=a&locator=23', '0:artifacts/c.mp4'], 'a location in an original already open goes to its own side at once');

  nav.run("post('c', { type: 'nav.open', href: '#chat-top_here' })");
  await nav.run("A['plugin:works/hlFileOpen']({ p: '0:artifacts/b.mp4' })");
  nav.run("post('a', { type: 'nav.open', href: '#chat-top_here' }); A['plugin:works/hlFileOpen']({ p: '0:artifacts/c.mp4', here: true })");
  assert.deepEqual(state(`[${files}.file.key, ${files}.compare.key, ${files}.compare.canGoBack]`), ['0:artifacts/c.mp4', '0:artifacts/b.mp4', false],
    'no back button when the only earlier file is shown on the other side');
  nav.run("A['plugin:works/hlFileCompareClose']({ side: 'right' }); A['plugin:works/hlFileOpen']({ p: '0:artifacts/a.mp4', here: true }); A['plugin:works/hlFileTreeAction']({ op: 'compare', k: '0:artifacts/c.mp4' })");
  assert.deepEqual(sides(), ['0:artifacts/a.mp4', '0:artifacts/c.mp4']);

  nav.run(`S.route = 'chat'; const changedListener = PLUG_INDEX.get('works').events.find(([event]) => event === 'resource.changed')[1];
    changedListener({ data: JSON.stringify({ kind: 'deleted', topicId: 'top_here', resource: 'res:topic/top_here/artifacts/a.mp4', entry: { path: '/t/artifacts/a.mp4' } }) })`);
  assert.deepEqual(state(`[${files}.picked, ${files}.comparing, ${files}.file?.key]`), [true, false, '0:artifacts/c.mp4'], 'deleting the left original moves the right file over');
  nav.run("A['plugin:works/hlFileOpen']({ p: '0:artifacts/d.md', here: true })");
  assert.equal(nav.run(`${files}.file?.key`), '0:artifacts/d.md', 'after a side goes away, the tree opens into the one that is left');
  nav.run(files);
  await flushConsolePromises();
  nav.run(`${files}; A['plugin:works/hlFileTreeAction']({ op: 'compare', k: '0:artifacts/c.mp4' })`);
  assert.deepEqual(sides(), ['0:artifacts/d.md', '0:artifacts/c.mp4']);
  nav.run("A['plugin:works/hlFileCompareClose']({ side: 'left' })");
  assert.deepEqual(state(`[${files}.comparing, ${files}.file?.key]`), [false, '0:artifacts/c.mp4'], 'closing the left keeps the right file');

  nav.run("A['plugin:works/hlFilePickClose'](); A['plugin:works/hlFileTreeAction']({ op: 'compare', k: '0:artifacts/b.mp4' })");
  assert.deepEqual(sides(), ['0:artifacts/c.mp4', '0:artifacts/b.mp4'], 'when narrow Files went back to the tree, the file just closed comes back on the left');

  nav.run("A['plugin:works/hlFileCompareClose']({ side: 'right' }); A['plugin:works/hlFileOpen']({ p: '0:artifacts/a.mp4', here: true })");
  await nav.run("A['plugin:works/hlFileOpen']({ p: '0:artifacts/d.md' })");
  await nav.run("A['plugin:works/hlFileOpen']({ p: '0:artifacts/a.mp4' })");
  nav.run("A['plugin:works/hlFileBack']({ side: 'left' })");
  assert.deepEqual(state(`[${files}.file.key, ${files}.file.canGoBack]`), ['0:artifacts/d.md', true], 'a single side keeps its browsing order');
  nav.run("A['plugin:works/hlFileBack']({ side: 'left' })");
  assert.deepEqual(state(`[${files}.file.key, ${files}.file.canGoBack]`), ['0:artifacts/a.mp4', false]);

  nav.run("A['plugin:works/hlFileTreeAction']({ op: 'compare', k: '0:artifacts/b.mp4' }); post('a', { type: 'document.source', resource: 'res:topic/top_here/artifacts/a.mp4' })");
  nav.run("A['plugin:works/hlFileOpen']({ p: '0:artifacts/d.md', here: true })");
  assert.deepEqual(sides(), ['0:artifacts/a.mp4', '0:artifacts/d.md'], 'a viewer reporting itself on load does not choose the side');
});


test('Files links the scroll of two documents of the same kind and nothing between different kinds', async () => {
  const nav = consoleNav(true);
  nav.run(`
    HL.topic = { id: 'top_here' };
    fixtureTopics([HL.topic]);
    hlEffectiveMain = () => 'files';
    render = () => {};
    ENGINE_PARTS.tabVisible = () => [];
    ENGINE_PARTS.openTab = () => {};
    const windowListeners = {}, sent = [], frames = {};
    window.addEventListener = (type, listener) => (windowListeners[type] ||= []).push(listener);
    const names = ['d.md', 'e.md', 'f.md', 'v.mp4', 'w.mp4'];
    for (const name of names) frames[name] = { contentWindow: { postMessage: (message) => sent.push([name, message]) } };
    document.querySelector = (selector) => frames[names.find((name) => selector.replace(/[^a-z0-9]/gi, '').includes('artifacts' + name.replace('.', '')))] || null;
    const changed = (name, data) => windowListeners.message.forEach((listener) => listener({ origin: location.origin,
      source: frames[name].contentWindow, data: { channel: 'hostlet-frame/v1', type: 'link.changed', viewer: 'v-' + name, ...data } }));
    const ask = () => sent.filter(([, m]) => m.report).at(-1)[1].report;
    hlFetch = async (_method, url) => {
      if (url.endsWith('/roots')) return [{ root: '0', name: '主题目录', dir: '/t' }];
      if (url.includes('/files?')) return names.map((name) => ({ name, path: 'artifacts/' + name, dir: false, resource: 'res:topic/top_here/artifacts/' + name }));
      if (url.includes('/file?')) {
        const path = new URLSearchParams(url.split('?')[1]).get('path'), resource = 'res:topic/top_here/' + path;
        const video = path.endsWith('.mp4');
        return { path, resource, kind: 'viewer', viewer: '/works/view.html?resource=' + resource, renderer: video ? 'video' : 'markdown',
          capabilities: { link: [video ? 'playback' : 'scroll'] } };
      }
      return [];
    };
  `);
  mountConsolePlugin(nav, 'works');
  const state = (expression: string) => JSON.parse(nav.run('JSON.stringify(' + expression + ')'));
  const files = "VM['plugin:works/hlFiles']()";
  nav.run(`S.route = 'chat'; S.panel = 'chat'; A['plugin:works/hlFileOpen']({ p: '0:artifacts/d.md', here: true }); ${files};`);
  await flushConsolePromises();
  nav.run(`${files}; changed('d.md', { event: 'ready', scroll: 0 }); A['plugin:works/hlFileTreeAction']({ op: 'compare', k: '0:artifacts/v.mp4' })`);
  await flushConsolePromises();
  nav.run(`changed('v.mp4', { event: 'ready', time: 0, scroll: 0 }); ${files}`);
  assert.deepEqual(state(`[${files}.comparing, ${files}.file.canLink, sent.length]`), [true, false, 0], 'a document and a video do not link');

  nav.run(`A['plugin:works/hlFileOpen']({ p: '0:artifacts/e.md', here: true }); ${files}`);
  await flushConsolePromises();
  nav.run(`changed('e.md', { event: 'ready', scroll: 0 }); ${files}`);
  assert.equal(state(`${files}.file.canLink`), true);
  assert.deepEqual(state("sent.map(([name, m]) => [name, m.report === ask()])"), [['d.md', true], ['e.md', true]]);
  nav.run("const first = ask(); sent.splice(0); changed('d.md', { event: 'report', scroll: 0.1, report: first }); changed('e.md', { event: 'report', scroll: 0.3, report: first })");
  await flushConsolePromises();
  nav.run("changed('d.md', { event: 'scroll', scroll: 0.5 }); changed('e.md', { event: 'scroll', scroll: 0.9 })");
  assert.deepEqual(state("sent.splice(0).map(([name, m]) => [name, m.type, Math.round(m.scroll * 100) / 100, m.muted ?? null])"), [
    ['e.md', 'link.control', 0.7, null], ['d.md', 'link.control', 0.7, null],
  ], 'each side follows the other by scroll ratio, keeping the offset both had, and nothing is muted');
  nav.run("changed('d.md', { event: 'scroll', scroll: 0.95 })");
  assert.deepEqual(state("sent.splice(0).map(([name, m]) => [name, m.scroll])"), [['e.md', 1]], 'the follower stops at the end');
  assert.equal(state(`${files}.file.linkLabel`), '取消联动');
  nav.run(`A['plugin:works/hlFileTreeAction']({ op: 'compare', k: '0:artifacts/e.md' }); ${files}`);
  assert.deepEqual(state(`[${files}.file.linkLabel, sent.length]`), ['取消联动', 0], 'opening the right file beside the same left again keeps the link');

  nav.run(`A['plugin:works/hlFileLink'](); changed('e.md', { event: 'ready', scroll: 0, viewer: 'v-e-reloaded' }); ${files}`);
  assert.deepEqual(state(`[${files}.file.linkLabel, sent.length]`), ['联动', 0], 'an unlinked pair stays unlinked when a viewer reloads');
  nav.run(`changed('e.md', { type: 'nav.open', href: '#chat-top_here', viewer: 'v-e-reloaded' })`);
  await nav.run("A['plugin:works/hlFileOpen']({ p: '0:artifacts/f.md' })");
  nav.run(`sent.splice(0); changed('f.md', { event: 'ready', scroll: 0 }); ${files}`);
  assert.deepEqual(state("sent.map(([name, m]) => [name, !!m.report])"), [['d.md', true], ['f.md', true]], 'showing another file ends the unlink');
  nav.run(`A['plugin:works/hlFileLink'](); A['plugin:works/hlFileBack']({ side: 'right' }); sent.splice(0); changed('e.md', { event: 'ready', scroll: 0, viewer: 'v-e2' }); ${files}`);
  assert.deepEqual(state("sent.map(([name, m]) => [name, !!m.report])"), [['d.md', true], ['e.md', true]], 'going back to a file shown before links again');

  nav.run(`A['plugin:works/hlFileCompareClose']({ side: 'right' }); A['plugin:works/hlFileOpen']({ p: '0:artifacts/v.mp4', here: true }); ${files}`);
  await flushConsolePromises();
  nav.run(`changed('v.mp4', { event: 'ready', time: 0 }); A['plugin:works/hlFileTreeAction']({ op: 'compare', k: '0:artifacts/w.mp4' })`);
  await flushConsolePromises();
  nav.run(`sent.splice(0); changed('w.mp4', { event: 'ready', time: 0 }); ${files}`);
  nav.run("const media = ask(); changed('v.mp4', { event: 'report', time: 0, report: media }); changed('w.mp4', { event: 'report', time: 0, report: media })");
  await flushConsolePromises();
  assert.deepEqual(state("sent.splice(0).filter(([, m]) => !m.report).map(([name, m]) => [name, m.muted])"), [['w.mp4', true]]);
  nav.run(`changed('v.mp4', { type: 'nav.open', href: '#chat-top_here' }); A['plugin:works/hlFileOpen']({ p: '0:artifacts/d.md', here: true })`);
  assert.deepEqual(state(`[${files}.file.key, ${files}.compare.key, ${files}.file.canLink, sent.map(([name, m]) => [name, m.muted])]`),
    ['0:artifacts/d.md', '0:artifacts/w.mp4', false, [['w.mp4', false]]], 'when the link ends, the video it muted gets its sound back');
});
test('works console filters sources and coalesces visible overview and about requests', async () => {
  const nav = consoleNav(true);
  nav.run(`
    fixtureTopics([
      { id: 'top_parent', title: 'parent', dir: '/p' },
      { id: 'top_ref', title: 'ref', dir: '/r' },
      { id: 'top_here', title: 'here', parentId: 'top_parent', refs: [{ topicId: 'top_ref' }], dir: '/h' },
      { id: 'top_elsewhere', title: 'elsewhere', dir: '/e' },
    ]);
    HL.topic = hlTopic('top_here');
    S.route = 'chat';
    let visible = true, hold;
    const gets = [], timers = new Set();
    setTimeout = fn => { timers.add(fn); return fn; };
    clearTimeout = fn => timers.delete(fn);
    hlViewShown = id => id === 'overview' && visible;
    render = () => {};
    hlFetch = async (method, url) => {
      gets.push(url.split('/').pop());
      if (url.endsWith('/roots')) return [{ root: '0', dir: '/h' }];
      if (hold) await hold.promise;
      return url.endsWith('/works') ? [] : {};
    };
    const burst = (topicId, count, path) => {
      const change = { topicId, kind: 'updated', resource: 'res:topic/' + topicId + '/artifacts',
        entry: path && { path } };
      for (let i = 0; i < count; i++) PLUG_INDEX.get('works').ui.events['resource.changed'](change);
    };
  `);
  mountConsolePlugin(nav, 'works');
  nav.run(`const worksUI = PLUG_INDEX.get('works').ui; worksUI.update()`);
  const requests = async () => {
    await flushConsolePromises();
    nav.run('for (const fn of [...timers]) { timers.delete(fn); fn(); }');
    await flushConsolePromises();
    return JSON.parse(nav.run('JSON.stringify(gets.splice(0).sort())'));
  };
  assert.deepEqual(await requests(), ['roots', 'works']);
  nav.run(`burst('top_elsewhere', 50, '/elsewhere/a'); worksUI.events['topic.updated']({topic:{id:'top_elsewhere'}})`);
  assert.deepEqual(await requests(), []);
  for (const id of ['top_here', 'top_parent', 'top_ref']) {
    nav.run(`burst('${id}', 10000); worksUI.update()`);
    assert.equal(nav.run('gets.length'), 0, 'even a render before the timer must not bypass debounce');
    assert.deepEqual(await requests(), ['works'], id);
  }

  const mounted = `burst('top_here', 10, '/h/artifacts/a.txt')`;
  nav.run(`hold = Promise.withResolvers(); ${mounted}`);
  assert.deepEqual(await requests(), ['about', 'caps', 'works']);
  nav.run(mounted);
  assert.deepEqual(await requests(), [], 'both reads are single-flight');
  nav.run('hold.resolve(); hold = null;');
  assert.deepEqual(await requests(), ['about', 'caps', 'works'], 'one trailing refresh each');

  nav.run(`visible = false; burst('top_here', 10); worksUI.update()`);
  assert.deepEqual(await requests(), []);
  nav.run('visible = true; worksUI.update()');
  assert.deepEqual(await requests(), ['works']);
  nav.run(`worksUI.events['topic.updated']({topic:hlTopic('top_here')})`);
  assert.deepEqual(await requests(), ['works'], 'ordinary touches do not refetch roots');
  nav.run(`worksUI.events['topic.updated']({topic:hlTopic('top_parent'), refsBefore:[]})`);
  assert.deepEqual(await requests(), ['roots', 'works']);
  nav.run(`hold = Promise.withResolvers(); ${mounted}`);
  assert.deepEqual(await requests(), ['about', 'caps', 'works']);
  nav.run(`HL.topic = hlTopic('top_elsewhere'); HL.about = null; hold.resolve(); hold = null; worksUI.update()`);
  assert.deepEqual(await requests(), ['works']);
  assert.equal(nav.run('HL.about'), null, 'old about response cannot land after navigation');
  nav.run(`burst('top_elsewhere', 10); worksUI.dispose()`);
  assert.deepEqual(await requests(), []);
});

test('file links and work rows follow Files and can return to the previous document', async () => {
  const nav = consoleNav(true);
  nav.run(`
    HL.topic = { id: 'top_here' };
    fixtureTopics([HL.topic]);
    let mainView = 'files';
    hlEffectiveMain = () => mainView;
    render = () => {};
    ENGINE_PARTS.tabVisible = () => [];
    const opened = [];
    ENGINE_PARTS.openTab = (_region, key) => opened.push(key);
    const guide = '0:artifacts/guide.md', file = '0:artifacts/demo.html', src = '/p/top_here/0/artifacts/demo.html';
    const shared = 'res:topic/top_shared/artifacts/original.md';
    hlFetch = async (_method, url) => {
      if (url.endsWith('/roots')) return [{ root: '0', name: '主题目录', dir: '/t' }];
      if (url.endsWith('/works')) return [{ id: shared, resource: shared, kind: 'file', title: 'Original', current: true, open: { url: '/works/view.html', frame: true } }];
      if (url.includes('/works/resource?')) return { reveal: true, open: {} };
      if (url.includes('/file?')) return url.includes('demo.html')
        ? { path: 'artifacts/demo.html', kind: 'text', text: '<button>Demo</button>', renderer: 'html', url: src }
        : { path: 'guide.md', kind: 'text', text: '# Guide', renderer: 'markdown' };
      return [];
    };
  `);
  mountConsolePlugin(nav, 'works');
  const state = (expression: string) => JSON.parse(nav.run('JSON.stringify(' + expression + ')'));
  nav.run("S.route = 'chat'; S.panel = 'chat'; A['plugin:works/hlFileOpen']({ p: guide, here: true }); VM['plugin:works/hlFiles']();");
  await nav.run("A.fileOpen({ v: './artifacts/demo.html' })");
  assert.deepEqual(state('[VM["plugin:works/hlFiles"]().file.key, hlResourceProvider().fileModel(file, "top_here").preview, S.panel, opened]'),
    ['0:artifacts/demo.html', '/p/top_here/0/artifacts/demo.html', 'chat', []]);
  nav.run("A['plugin:works/hlFileMode']({ p: file, v: 'source' })");
  assert.deepEqual(state('[hlResourceProvider().fileModel(file, "top_here").preview, hlResourceProvider().fileModel(file, "top_here").showText]'), ['', true]);
  nav.run("A['plugin:works/hlFileBack'](); S.panel = 'overview'; ENGINE_PARTS.tabVisible = () => [S.panel]; VM['plugin:works/hlWorksOverview'](); S.panel = 'chat';");
  assert.equal(nav.run("VM['plugin:works/hlFiles']().file.key"), '0:artifacts/guide.md');
  await flushConsolePromises();
  await nav.run("A['plugin:works/hlWorkOpen']({ id: shared })");
  assert.deepEqual(state('[VM["plugin:works/hlFiles"]().file.key, S.panel, opened]'), ['res:topic/top_shared/artifacts/original.md', 'chat', []]);
  await nav.run("mainView = 'chat'; S.panel = 'files'; hlOpenWebLink(src)");
  assert.equal(nav.run("VM['plugin:works/hlFiles']().file.key"), 'res:topic/top_here/artifacts/demo.html');
  await nav.run("S.panel = 'overview'; A.fileOpen({ v: './artifacts/demo.html' })");
  assert.deepEqual(state('opened'), ['file:0:artifacts/demo.html']);
});

test('the workbench offers preview independently of the tabs a topic preopens', () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/tabs.js');
  nav.run(`
    const BUILTIN_PALETTES = [];
    pdlThemeLoad({ panelGroups: pdl.panelGroups, slots: { 'panel.tools': pdl.slots['panel.tools'] } }, {});
    pdlEntryReset();
    hlFetch = async () => [];
    render = () => {};
  `);
  mountConsolePlugin(nav, 'works');
  nav.run(`
    const topic = { id: 'top_preview', view: null };
    fixtureTopics([topic]);
    HL.topic = { id: topic.id };
    ENGINE_PARTS.openTab = (region, key) => rtOpen(region, key);
    hlPanelApplyTopic(topic.id);
  `);
  const previewEntries = () => nav.run("rtMenuItems('panel').filter(key => key === 'preview').length");
  assert.equal(previewEntries(), 1);
  assert.equal(nav.run("rtGroupOf('preview')"), nav.run("rtGroupOf('run')"));
  assert.equal(nav.run("rtHas('panel', 'preview')"), false);
  assert.equal(nav.run('S.panel'), 'overview');

  nav.run("topic.view = { main: 'chat', tabs: ['run'] }; hlPanelApplyTopic(topic.id);");
  assert.equal(previewEntries(), 1);
  assert.equal(nav.run("rtHas('panel', 'run')"), true);
  assert.equal(nav.run("rtHas('panel', 'preview')"), false);
  nav.run("topic.view.tabs.push('preview'); hlPanelApplyTopic(topic.id);");
  assert.equal(nav.run("rtHas('panel', 'preview')"), true);
  nav.run("A.wsTool({ k: 'preview' }); A.wsTool({ k: 'preview' });");
  assert.equal(nav.run("rtTabs('panel').filter(tab => tab.k === 'preview').length"), 1);
  assert.equal(nav.run('S.panel'), 'preview');

  nav.run("topic.view = { main: 'preview' }; hlMainReset(topic.id); hlPanelApplyTopic(topic.id);");
  assert.equal(previewEntries(), 0, 'a view shown in the main window is skipped in the workbench menu');
});

test('a registered view advertises only its allowed placements and is removed from both pickers on withdrawal', () => {
  const { run } = consoleNav(true);
  run(`
    const topic = { id: 'top_registration', title: 'Fixture', view: null };
    fixtureTopics([topic]);
    HL.topic = { id: topic.id };
    registerView({ id: 'fixture', view: 'ws.fixture', title: 'Extra view', icon: 'file',
      places: ['main'], entry: true, available: id => id === topic.id });
  `);
  assert.equal(run("hlMainViewOptions().some(([id, label]) => id === 'fixture' && label === 'Extra view')"), true);
  assert.equal(run("REGION_TABS.panel.menu().includes('fixture')"), false);
  assert.equal(run("hlMainViewAllowed('fixture', 'top_other')"), false);
  run("VIEW_ENTRIES.delete('fixture')");
  assert.equal(run("hlMainViewAllowed('fixture')"), false);
  assert.equal(run("hlMainViewOptions().some(([id]) => id === 'fixture')"), false);
});

test('web preview history is tab-local and only accepts loopback development addresses', () => {
  const nav = consoleNav(true);
  nav.run(`
    HL.topic = { id: 'top_here' };
    fixtureTopics([HL.topic]);
    hlFetch = async () => [];
    render = () => {};
    ENGINE_PARTS.openTab = () => {};
    const errors = [];
    toast = (value) => errors.push(value);
  `);
  mountConsolePlugin(nav, 'works');
  nav.run(`
    hlOpenPreview('localhost:5173');
    hlOpenPreview('127.0.0.1:8765/docs');
    A['plugin:works/hlPreviewHistory']({ key: 'preview', step: -1 });
  `);
  assert.equal(nav.run('VM["plugin:works/hlPreview"]().src'), 'http://localhost:5173/');
  assert.equal(nav.run('VM["plugin:works/hlPreview"]().noForward'), false);
  nav.run('A["plugin:works/hlPreviewNew"](); hlOpenPreview("http://localhost:3000/", "preview:1");');
  assert.equal(nav.run('VM["plugin:works/hlPreview"]("preview:1").src'), 'http://localhost:3000/');
  assert.equal(nav.run('VM["plugin:works/hlPreview"]().src'), 'http://localhost:5173/');
  nav.run('hlOpenPreview("http://[::1]:8765/docs", "preview");');
  assert.equal(nav.run('VM["plugin:works/hlPreview"]().src'), 'http://[::1]:8765/docs');
  assert.equal(nav.run('VM["plugin:works/hlPreview"]().noForward'), true);
  nav.run(`
    for (const address of ['https://example.invalid/docs', 'docs/index.html', 'http://localhost/', 'http://127.0.0.1.example.invalid:8765']) {
      A['plugin:works/hlPreviewGo']({ key: 'preview' }, { value: address });
    }
  `);
  assert.equal(nav.run('errors.length'), 4);
  assert.equal(nav.run('VM["plugin:works/hlPreview"]().src'), 'http://[::1]:8765/docs');
});

test('web links hand off external URLs, send loopback services to Preview and send mounts to Files', async () => {
  const nav = consoleNav(true);
  nav.run(`
    const opens = [];
    location.hostname = 'localhost';
    window.top = window;
    navigator.userActivation = { isActive: true };
    window.open = (url, target) => opens.push(['tab', url, target]);
    globalThis.fetch = async (path, {method, body}) => { opens.push([method, path, JSON.parse(body).url]); return {ok: true, json: async () => ({ ok: true })}; };
    hlResourceProvider = () => ({
      openPreview: (url) => { opens.push(['preview', url]); return 'preview:0'; },
      openPath: (path) => opens.push(['file', path]),
    });
  `);
  await nav.run("hlOpenWebLink('https://example.invalid/page')");
  await nav.run("hlOpenWebLink('http://127.0.0.1:5173'); hlOpenWebLink('/p/top_here/0/page.html'); hlWorkbenchShow('https://example.invalid/agent')");
  await nav.run("navigator.userActivation.isActive = false; hlOpenWebLink('https://example.invalid/automatic')");
  await nav.run("location.hostname = 'host.example'; hlOpenWebLink('https://example.invalid/remote')");
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(opens)')), [
    ['POST', '/api/console/browser/open', 'https://example.invalid/page'],
    ['preview', 'http://127.0.0.1:5173/'],
    ['file', '/p/top_here/0/page.html'],
    ['POST', '/api/console/browser/open', 'https://example.invalid/agent'],
    ['tab', 'https://example.invalid/remote', '_blank'],
  ]);
});

test('on the desktop shell a link goes to its built-in browser only when the host says so', async () => {
  const nav = consoleNav(true);
  nav.run(`
    const opens = [];
    location.hostname = 'app';
    window.top = window;
    navigator.userActivation = { isActive: true };
    window.open = (url) => opens.push(['tab', url]);
    window.hostletDesktop = { openView: async (url) => { opens.push(['view', url]); } };
    let answer = { open: 'builtin' };
    globalThis.fetch = async (path, {method, body}) => { opens.push([method, path, JSON.parse(body).url]); return {ok: true, json: async () => answer}; };
    globalThis.setAnswer = (next) => { answer = next; };
  `);
  assert.equal(nav.run('webLocalConsole()'), true);
  await nav.run("webOpenExternal(new URL('https://example.invalid/a'))");
  await nav.run("setAnswer({ ok: true }); webOpenExternal(new URL('https://example.invalid/b'))");
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(opens)')), [
    ['POST', '/api/console/browser/open', 'https://example.invalid/a'],
    ['view', 'https://example.invalid/a'],
    ['POST', '/api/console/browser/open', 'https://example.invalid/b'],
  ]);
});

test('Markdown resolves only generated site link text and keeps the original navigation', () => {
  const nav = consoleNav(true);
  nav.run("defineI18n('zh', { host: { reference: { open: '查看引用' } } });");
  const show = (md: string) => nav.run('mdHtml(' + JSON.stringify(md) + ')') as string;
  const chat = '#chat-top_parent/msg_original';
  const plan = '#plans/plan_review';
  const auto = show('按地址 [' + chat + '](' + chat + ') 和 [plan_review](' + plan + ')');
  assert.match(auto, /href="#chat-top_parent\/msg_original" data-act="hlGo" data-a="chat-top_parent\/msg_original"/);
  assert.match(auto, /data-reference-label="chat-top_parent\/msg_original">查看引用</);
  assert.match(auto, /data-reference-label="plans\/plan_review">查看引用</);
  assert.match(show('[`msg_original`](' + chat + ')'), /data-reference-label="chat-top_parent\/msg_original"/);
  assert.match(show('[msg_original](http://localhost:4170/' + chat + ')'), /data-reference-label="chat-top_parent\/msg_original"/);
  assert.doesNotMatch(show('[原楼交付](' + chat + ') [另一个名字](' + plan + ')'), /data-reference-label/);
  assert.doesNotMatch(show('[msg_original](https://example.org/' + chat + ')'), /data-reference-label/);
  assert.doesNotMatch(show([
    'msg_original', '`[msg_original](' + chat + ')`',
    '```', '[plan_review](' + plan + ')', '```',
  ].join('\n')), /data-reference-label/);
});

test('reference labels batch once, persist across mounts and ignore invalidated answers', async () => {
  const nav = consoleNav();
  const result = await nav.run(`
    (async () => {
      const requests = [], reply = [];
      globalThis.fetch = (_path, { body }) => new Promise((resolve) => {
        requests.push(JSON.parse(body).addresses);
        reply.push((labels) => resolve({ ok: true, json: async () => labels }));
      });
      referenceLabelFallback = () => 'Open reference';
      const message = 'chat-top_one/msg_review', plan = 'plans/plan_followup';
      const node = (address) => ({ dataset: { referenceLabel: address }, textContent: '' });
      const a = node(message), b = node(message), c = node(plan);
      const first = Promise.all([referenceLabelMount(a), referenceLabelMount(b), referenceLabelMount(c)]);
      await Promise.resolve();
      document.querySelectorAll = () => [a, b, c];
      referenceLabelsRefresh((address) => address === message, true);
      const current = referenceLabelMount(a);
      await Promise.resolve();
      reply[1]({});
      await current;
      reply[0]({ [message]: 'Deleted excerpt', [plan]: 'Closed review' });
      await first;
      const reopened = node(plan);
      await referenceLabelMount(reopened);
      return JSON.stringify({ requests, texts: [a, b, c, reopened].map((label) => label.textContent) });
    })()
  `);
  assert.deepEqual(JSON.parse(result as string), {
    requests: [['chat-top_one/msg_review', 'plans/plan_followup'], ['chat-top_one/msg_review']],
    texts: ['Open reference', 'Open reference', 'Closed review', 'Closed review'],
  });
});

test('reference labels accept any item address, not only msg_ and plan_', () => {
  const nav = consoleNav();
  assert.equal(nav.run("referenceLabelTarget('#riga/abc-123', 'abc-123')"), 'riga/abc-123');
  assert.equal(nav.run("referenceLabelTarget('#plans/plan_x', 'plan_x')"), 'plans/plan_x');
  assert.equal(nav.run("referenceLabelTarget('#chat-top_1/msg_1', 'msg_1')"), 'chat-top_1/msg_1');
  assert.equal(nav.run("referenceLabelTarget('#plans/plan_x', 'look here')"), '');
});

test('address.changed refreshes only the addresses it names', async () => {
  const nav = consoleNav();
  const result = await nav.run(`
    (async () => {
      const nodes = ['plans/plan_a', 'plans/plan_b'].map((address) => ({ dataset: { referenceLabel: address }, textContent: '' }));
      const requests = [], handlers = new Map();
      referenceLabelsListen({ addEventListener(name, fn) { handlers.set(name, fn); } });
      document.querySelectorAll = () => nodes;
      globalThis.fetch = async (_path, { body }) => {
        const { addresses } = JSON.parse(body);
        requests.push(addresses);
        return { ok: true, json: async () => Object.fromEntries(addresses.map((address) => [address, address])) };
      };
      await referenceLabelsIn(document);
      handlers.get('address.changed')({ data: JSON.stringify({ addresses: ['plans/plan_b'] }) });
      await referenceLabelsIn(document);
      return JSON.stringify(requests);
    })()
  `);
  assert.deepEqual(JSON.parse(result as string), [['plans/plan_a', 'plans/plan_b'], ['plans/plan_b']]);
});

test('a trash update reloads references batched by topic, including cached misses from before the page opened', async () => {
  const nav = consoleNav();
  const result = await nav.run(`
    (async () => {
      const live = 'chat-top_child/msg_review', plan = 'plans/plan_review', missing = 'chat-top_trashed/msg_original';
      const visible = { [live]: 'Review message', [plan]: 'Review plan' };
      const nodes = [live, live, plan, missing].map(address => ({ dataset: { referenceLabel: address }, textContent: '' }));
      const requests = [];
      const handlers = new Map();
      referenceLabelsListen({ addEventListener(name, fn) { handlers.set(name, fn); } });
      referenceLabelFallback = () => 'Open reference';
      document.querySelectorAll = () => nodes;
      globalThis.fetch = async (_path, { body }) => {
        const { addresses } = JSON.parse(body);
        requests.push(addresses);
        return { ok: true, json: async () => Object.fromEntries(addresses.filter(a => a in visible).map(a => [a, visible[a]])) };
      };
      const snapshot = async () => {
        await referenceLabelsIn(document);
        return nodes.map(node => node.textContent);
      };
      const update = (id, deletedAt, trashChanged) =>
        handlers.get('topic.updated')({ data: JSON.stringify({ topic: { id, deletedAt }, trashChanged }) });
      const initial = await snapshot();
      update('top_child', null);
      delete visible[live];
      delete visible[plan];
      update('top_root', 1, ['top_root', 'top_child']);
      update('top_child', 1);
      const deleted = await snapshot();
      update('top_child', 1);
      Object.assign(visible, { [live]: 'Review message', [plan]: 'Review plan' });
      update('top_root', null, ['top_root', 'top_child']);
      const restored = await snapshot();
      visible[missing] = 'Originally in the trash';
      update('top_trashed', null, ['top_trashed']);
      const initiallyTrashed = await snapshot();
      update('top_root', null);
      await snapshot();
      return JSON.stringify({ requests, initial, deleted, restored, initiallyTrashed });
    })()
  `);
  assert.deepEqual(JSON.parse(result as string), {
    requests: [
      ['chat-top_child/msg_review', 'plans/plan_review', 'chat-top_trashed/msg_original'],
      ['chat-top_child/msg_review'],
      ['chat-top_child/msg_review'],
      ['chat-top_trashed/msg_original'],
    ],
    initial: ['Review message', 'Review message', 'Review plan', 'Open reference'],
    deleted: ['Open reference', 'Open reference', 'Review plan', 'Open reference'],
    restored: ['Review message', 'Review message', 'Review plan', 'Open reference'],
    initiallyTrashed: ['Review message', 'Review message', 'Review plan', 'Originally in the trash'],
  });
});

test('the overview uses the home icon and leaves parent changes in topic settings', () => {
  assert.deepEqual(JSON.parse(consoleNav().run("JSON.stringify([pdlText(VIEW_ENTRIES.get('overview').title), VIEW_ENTRIES.get('overview').icon])")), ['概览', 'home']);
  assert.deepEqual(pdl.layout.regions.panel.chrome.home, { key: 'overview' });
  const toolbar = pdl.views['ws.overview'].blocks[0];
  assert.equal(toolbar.items.some((item: { act?: string }) => item.act === 'hlTopicSet'), false);

  const nav = consoleNav(true);
  assert.equal(nav.run("'parentLabel' in VM.hlOverview()"), false);
  nav.run(`
    const parent = { id: 'parent', title: '项目', tags: [], archivedAt: null };
    const child = { id: 'child', title: '实施', tags: [], parentId: parent.id, archivedAt: null };
    fixtureTopics([parent, child]);
    HL.topic = { id: child.id };
    HL.about = { id: child.id, about: { topic: child, summary: '', above: [{ id: parent.id, title: parent.title, dir: '/tmp/p', summary: '', archivedAt: null }], refs: [], topicRefs: [], referencedBy: [] }, caps: [], roots: [] };
    HU.topicSet = { id: child.id, members: [] };
  `);
  assert.equal(nav.run("'parentLabel' in VM.hlOverview()"), false);
  assert.equal(nav.run('VM.hlOverview().parentRows[0].title'), '项目');
  assert.equal(nav.run('VM.hlTopicSet().parentId'), 'parent');

  nav.run(`
    child.plugin = 'signals';
    HLP.plugins = [{ name: 'signals', title: '信号' }];
  `);
  assert.equal(nav.run('VM.hlOverview().maintainerMd'), '[由「信号」插件维护](#plugins/signals)');
  nav.run("HLP.plugins = []");
  assert.equal(nav.run('VM.hlOverview().maintainerMd'), '[由「signals」插件维护](#plugins/signals)');
  nav.run(`
    delete child.plugin;
    child.system = true;
  `);
  assert.equal(nav.run('VM.hlOverview().maintainerMd'), '由宿主维护');
});

test('a page address from content switches the space and keeps the original topic page available', () => {
  const nav = consoleNav();
  const topicLayer = nav.run('navTop(main).id');
  nav.click("hlOpen('#system')");
  assert.deepEqual(nav.state(), ['settings', '#system', ['system']]);

  nav.run("pdlOpenSpec({ page: 'chat' }, null)");
  assert.deepEqual(nav.state(), ['workspace', '#chat-top_here', ['chat']]);
  assert.equal(nav.run('navTop(main).id'), topicLayer);

  nav.click("hlOpen('#plans/plan_here')");
  assert.deepEqual(nav.state(), ['workspace', '#plans/plan_here', ['plans']]);
  assert.equal(nav.run('S.param'), 'plan_here');
});

test('a page address waits for the leave decision before switching spaces or selecting an item', () => {
  const nav = consoleNav();
  nav.dirtyMain();
  nav.click("hlOpen('#plugins/restart')");
  assert.equal(nav.run('!!S.popConfirm'), true);
  assert.deepEqual(nav.state(), ['workspace', '#chat-top_here', ['chat']]);
  assert.equal(nav.run('addressItem'), undefined);

  nav.run("A.close({ path: 's.popConfirm' })");
  assert.deepEqual(nav.state(), ['workspace', '#chat-top_here', ['chat']]);
  assert.equal(nav.run('dirty'), true);
  nav.click("hlOpen('#plugins/restart')");
  nav.run('A.popDiscard()');
  assert.deepEqual(nav.state(), ['settings', '#plugins', ['plugins']]);
  assert.equal(nav.run('JSON.stringify(addressItem)'), '["plugins","p:restart"]');
});

test('a local detail still opens on the current page stack and can return', () => {
  const nav = consoleNav();
  nav.click("pdlOpenSpec({ page: 'member', p: 'member_here' })");
  assert.equal(nav.run('S.space'), 'workspace');
  assert.equal(nav.run('S.route'), 'member');
  assert.equal(nav.run('!!navBackOf(main)'), true);
  nav.run('navBack(main)');
  assert.deepEqual(nav.state(), ['workspace', '#chat-top_here', ['chat']]);
});

test('member breadcrumbs use the actual opening conversation and a declared parent for a direct address', () => {
  const nav = consoleNav();
  nav.load('pdl/library/registry.js', 'pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/page.js');
  nav.run(
    "PAGES.members = () => {}; content.closest = s => s === '[data-layer]' ? { querySelector: () => ({ cloneNode: () => ({ textContent: ' Conversation <&> ', querySelectorAll: () => [] }) }) } : null;"
  );
  nav.click("pdlOpenSpec({ page: 'member', p: 'member_here' })");
  const renderBreadcrumb = () => nav.run("engineBack(navBackOf(main), 'Harbor Verifier')") as string;
  assert.match(renderBreadcrumb(), /Conversation &lt;&amp;&gt;/);
  assert.match(renderBreadcrumb(), /aria-current="page"[^>]*>.*>成员<\/span>/);
  assert.doesNotMatch(renderBreadcrumb(), /Harbor Verifier/);
  assert.equal(nav.run("S.route"), 'member');
  const topicLayer = nav.run('navStack(main)[0].id');
  nav.run('A.back({ c: main, toLayer: navStack(main)[0].id })');
  assert.deepEqual(nav.state(), ['workspace', '#chat-top_here', ['chat']]);
  assert.equal(nav.run('navTop(main).id'), topicLayer);

  nav.click("pdlOpenSpec({ page: 'member', p: 'member_here' })");
  nav.run("openAddress('member-member_here')");
  assert.deepEqual(nav.state(), ['settings', '#member-member_here', ['member']]);
  assert.match(renderBreadcrumb(), /data-page="members" data-address="true".*成员列表/);
  assert.doesNotMatch(renderBreadcrumb(), /Conversation/);
  nav.click("pdlOpenSpec({ page: 'members', address: true })");
  assert.deepEqual(nav.state(), ['settings', '#members', ['members']]);
});

test('the settings sidebar keeps hook injection in the prompt fragment after appearance, extensions after it, and About last', () => {
  const nav = consoleNav(true);
  nav.run('PDL_VIEWS["nav.settings"] = pdl.views["nav.settings"]; render = () => {};');
  mountConsolePlugin(nav, 'keys');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(pdlKids("nav.settings"))') as string), [
    'members', 'plugin:keys/settings', 'theme', 'ext', 'approvals', 'system', 'about',
  ]);
  mountConsolePlugin(nav, 'prompt');
  mountConsolePlugin(nav, 'remote-access');
  assert.equal(nav.run("PDL_VIEWS['nav.settings'].blocks.length"), 1);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(pdlKids("nav.settings"))') as string), [
    'members', 'plugin:keys/settings', 'theme', 'plugin:prompt/rules', 'ext', 'approvals', 'system', 'plugin:remote-access/remote', 'about',
  ]);
});

test('About opens in settings and uses the running host version and localized project links', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/rows.js', 'pdl/library/blocks.js');
  nav.run(`
    Object.assign(PDL_VIEWS, { 'page.about': pdl.views['page.about'] });
    render = () => {};
    let aboutInfo = { version: '1.2.3', commit: 'a1b2c3d' }, aboutCalls = [];
    hlFetch = async (method, path) => { aboutCalls.push([method, path]); return aboutInfo; };
    hlEnsure = () => {};
  `);
  nav.click("pdlOpenSpec({ page: 'about', address: true })");
  assert.deepEqual(nav.state(), ['settings', '#about', ['about']]);
  await nav.run("hlReload('about')");
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(aboutCalls)')), [['GET', '/api/console/about']]);
  const page = () => nav.run('PAGES.about()') as string;
  assert.match(page(), /src="\/favicon\.svg"/);
  assert.match(page(), /1\.2\.3 · a1b2c3d/);
  assert.match(page(), /告别零散对话，一切归于主题。/);
  assert.match(page(), /问题反馈/);
  nav.run("S.lang = 'en'");
  assert.match(page(), /No more stray chats\. Just Topics\./);
  assert.match(page(), /Report an issue/);
  assert.match(page(), /MIT License/);
  assert.deepEqual([...page().matchAll(/data-url="([^"]+)"/g)].map((match) => match[1]), [
    'https://github.com/mindfn/hostlet/blob/main/LICENSE',
    'https://hostlet.dev',
    'https://github.com/mindfn/hostlet',
    'https://github.com/mindfn/hostlet-plugins',
    'https://github.com/mindfn/hostlet/issues',
    'https://github.com/mindfn/hostlet/blob/main/SECURITY.md',
  ]);
  nav.run("aboutInfo = { version: '1.2.4' }");
  await nav.run("hlReload('about')");
  assert.equal(nav.run('VM.hlHostAbout().version'), '1.2.4');
});


test('prompt rules use real navigation edges: failed reads do not spin and re-entry recovers in the same module', async () => {
  const nav = consoleNav(true);
  nav.run('render = () => {};');
  mountConsolePlugin(nav, 'prompt');
  nav.run(`
    globalThis.__hookAttempts = 0;
    globalThis.__inputAttempts = 0;
    globalThis.__hookReads = [];
    globalThis.__inputReads = [];
    globalThis.__errors = [];
    globalThis.__failFirst = true;
    hlFail = (error) => globalThis.__errors.push(String(error && error.message || error));
    hlFetch = (method, path) => {
      if (method === 'GET' && path === '/api/hooks') {
        globalThis.__hookAttempts++;
        if (globalThis.__failFirst) return Promise.reject(new Error('hooks offline'));
        return new Promise((resolve) => globalThis.__hookReads.push(resolve));
      }
      if (method === 'GET' && path === '/api/instances/start-input') {
        globalThis.__inputAttempts++;
        if (globalThis.__failFirst) return Promise.reject(new Error('measurements offline'));
        return new Promise((resolve) => globalThis.__inputReads.push(resolve));
      }
      return Promise.resolve({});
    };
  `);
  openConsoleAddress(nav, 'rules');
  assert.equal(nav.run('S.route'), 'rules');
  assert.equal(nav.run('globalThis.__hookAttempts'), 1);
  await flushConsolePromises();
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalThis.__errors)') as string), ['hooks offline']);
  assert.equal(nav.run("VM['plugin:prompt/rules']().stage"), null);

  nav.run('globalThis.__paintPlugins(); globalThis.__paintPlugins();');
  assert.equal(nav.run('globalThis.__hookAttempts'), 1, 'repainting the visible failed page does not start another read');
  openConsoleAddress(nav, 'members');
  nav.run('globalThis.__failFirst = false');
  openConsoleAddress(nav, 'rules');
  assert.equal(nav.run('globalThis.__hookAttempts'), 2, 'leaving and returning refreshes through the same module');
  assert.equal(nav.run('globalThis.__hookReads.length'), 1);
  nav.run(`
    globalThis.__inputReads[0]({ byPlugin: {} });
    globalThis.__hookReads[0]([{ name: 'session.init', group: 'Session', title: 'Recovered', by: [] }]);
  `);
  await flushConsolePromises();
  assert.equal(nav.run("VM['plugin:prompt/rules']().stage.name"), 'Recovered');
});

test('prompt rules re-entry, plugin changes, and post-save reads supersede stale results and hide stale actions', async () => {
  const nav = consoleNav(true);
  nav.run('render = () => {}; areaValue = (value) => value;');
  mountConsolePlugin(nav, 'prompt');
  const hook = (title: string, text: string) => [{ name: 'session.init', group: 'Session', title, by: [
    { plugin: 'prompt', pluginTitle: 'Prompt', title: 'Rules', actions: [{ label: 'Edit rules', ask: [{ id: 'text', area: true, value: text }], call: { method: 'POST', path: '/api/hooks/save' } }] },
  ] }];
  nav.run(`
    const initialHooks = ${JSON.stringify(hook('Initial', 'initial text'))};
    const revisitedHooks = ${JSON.stringify(hook('Revisited', 'revisited text'))};
    const postSaveHooks = ${JSON.stringify(hook('Post save', 'post-save text'))};
    const eventHooks = ${JSON.stringify(hook('Event new', 'event text'))};
    globalThis.__hookReads = [];
    globalThis.__inputReads = [];
    globalThis.__postResolve = null;
    hlFetch = (method, path) => {
      if (method === 'GET' && path === '/api/hooks') return new Promise((resolve) => globalThis.__hookReads.push(resolve));
      if (method === 'GET' && path === '/api/instances/start-input') return new Promise((resolve) => globalThis.__inputReads.push(resolve));
      if (method === 'POST' && path === '/api/hooks/save') return new Promise((resolve) => { globalThis.__postResolve = resolve; });
      return Promise.resolve({});
    };
    globalThis.__settleRead = (index, hooks, measured) => {
      globalThis.__inputReads[index](measured || { byPlugin: {} });
      globalThis.__hookReads[index](hooks);
    };
  `);

  openConsoleAddress(nav, 'rules');
  assert.equal(nav.run('globalThis.__hookReads.length'), 1);
  nav.run('globalThis.__settleRead(0, initialHooks)');
  await flushConsolePromises();
  assert.equal(nav.run("VM['plugin:prompt/rules']().stage.name"), 'Initial');

  openConsoleAddress(nav, 'members');
  openConsoleAddress(nav, 'rules');
  assert.equal(nav.run('globalThis.__hookReads.length'), 2);
  nav.run("PLUG_INDEX.get('prompt').ui.actions.hookAction({ i: 0 })");
  assert.equal(nav.run('S.dialog'), null, 'a pending re-entry read cannot open stale hook content');

  firePromptPluginChanged(nav);
  assert.equal(nav.run('globalThis.__hookReads.length'), 3, 'a visible plugin change always starts a superseding read');
  nav.run(`
    globalThis.__settleRead(1, initialHooks);
    globalThis.__settleRead(2, revisitedHooks, { byPlugin: { prompt: { plugin: 'prompt', chars: 4321, bytes: 5000, at: 2 } } });
  `);
  await flushConsolePromises();
  const revisited = nav.run("VM['plugin:prompt/rules']().stage") as any;
  assert.equal(revisited.name, 'Revisited', 'the newer re-entry/plugin-change result wins over the late older read');
  assert.match(revisited.groups[0].items[0].sub, /4321/);

  nav.run("PLUG_INDEX.get('prompt').ui.actions.hookAction({ i: 0 })");
  assert.equal(nav.run('S.dialog.fields[0].value'), 'revisited text', 'the real pencil dialog uses the newly read hook value');
  nav.run('dialogSubmit()');
  assert.ok(nav.run('globalThis.__postResolve'), 'the hook write is pending');
  nav.run('globalThis.__postResolve({ ok: true })');
  await flushConsolePromises();
  assert.equal(nav.run('globalThis.__hookReads.length'), 4, 'the write completion starts its own refresh');

  firePromptPluginChanged(nav);
  assert.equal(nav.run('globalThis.__hookReads.length'), 5, 'a plugin change supersedes the post-save refresh');
  nav.run(`
    globalThis.__settleRead(3, postSaveHooks);
    globalThis.__settleRead(4, eventHooks);
  `);
  await flushConsolePromises();
  assert.equal(nav.run("VM['plugin:prompt/rules']().stage.name"), 'Event new', 'the newer plugin-change read wins over the post-save read');

  openConsoleAddress(nav, 'members');
  const readsWhenHidden = nav.run('globalThis.__hookReads.length') as number;
  firePromptPluginChanged(nav);
  assert.equal(nav.run('globalThis.__hookReads.length'), readsWhenHidden, 'plugin.changed does not read while rules is hidden');
});

test('unmounting prompt removes the rules route, nav insert, and plugin-owned dialog', async () => {
  const nav = consoleNav(true);
  nav.run('render = () => {};');
  mountConsolePlugin(nav, 'prompt');
  assert.equal(nav.run("Boolean(PDL_VIEWS['prompt.rules'])"), true);
  assert.equal(nav.run("Boolean(PLUG_ROUTES.get('rules'))"), true);
  assert.ok((JSON.parse(nav.run('JSON.stringify(pdlKids("nav.settings"))') as string) as string[]).includes('plugin:prompt/rules'));
  nav.run(`
    const hooks = [{ name: 'session.init', group: 'Session', title: 'Start', by: [
      { plugin: 'prompt', pluginTitle: 'Prompt', title: 'Rules', actions: [{ label: 'Edit rules', ask: [{ id: 'text', area: true }] }] },
    ] }];
    hlFetch = (method, path) => {
      if (method === 'GET' && path === '/api/hooks') return Promise.resolve(hooks);
      if (method === 'GET' && path === '/api/instances/start-input') return Promise.resolve({ byPlugin: {} });
      return Promise.reject(new Error('unexpected ' + method + ' ' + path));
    };
  `);
  openConsoleAddress(nav, 'rules');
  await flushConsolePromises();
  nav.run("PLUG_INDEX.get('prompt').ui.actions.hookAction({ i: 0 })");
  assert.ok(nav.run('S.dialog'));
  nav.run("hlPluginRemove('prompt')");
  assert.equal(nav.run("Boolean(PDL_VIEWS['prompt.rules'])"), false);
  assert.equal(nav.run("Boolean(PLUG_ROUTES.get('rules'))"), false);
  assert.equal(nav.run('S.dialog'), null);
  assert.ok(!(JSON.parse(nav.run('JSON.stringify(pdlKids("nav.settings"))') as string) as string[]).includes('plugin:prompt/rules'));
});


test('a deferred plugin hook save cannot close a replacement dialog or refresh after disposal', async () => {
  const nav = consoleNav(true);
  nav.run('render = () => {}; areaValue = (value) => value;');
  mountConsolePlugin(nav, 'prompt');
  nav.run(`
    const hooks = [{ name: 'session.init', group: 'Session', title: 'Start', by: [
      { plugin: 'prompt', pluginTitle: 'Prompt', title: 'Rules', actions: [{ label: 'Edit rules', ask: [{ id: 'text', area: true }], call: { method: 'POST', path: '/api/hooks/save' } }] },
    ] }];
    globalThis.__hookGets = 0;
    globalThis.__posts = [];
    globalThis.__postResolve = null;
    hlFetch = (method, path) => {
      if (method === 'GET' && path === '/api/hooks') {
        globalThis.__hookGets++;
        return Promise.resolve(hooks);
      }
      if (method === 'GET' && path === '/api/instances/start-input') return Promise.resolve({ byPlugin: {} });
      if (method === 'POST' && path === '/api/hooks/save') {
        globalThis.__posts.push(path);
        return new Promise((resolve) => { globalThis.__postResolve = resolve; });
      }
      return Promise.reject(new Error('unexpected ' + method + ' ' + path));
    };
  `);
  openConsoleAddress(nav, 'rules');
  await flushConsolePromises();
  nav.run("PLUG_INDEX.get('prompt').ui.actions.hookAction({ i: 0 })");
  assert.ok(nav.run('S.dialog'));
  nav.run('dialogSubmit()');
  assert.ok(nav.run('S.dialog'), 'the original save dialog stays open while the deferred write is pending');
  assert.equal(nav.run('globalThis.__posts.length'), 1);

  nav.run(`
    hlPluginRemove('prompt');
    dialog({ title: 'Replacement popup', ok: 'OK', on: () => false });
  `);
  assert.equal(nav.run('S.dialog.title'), 'Replacement popup');
  nav.run('globalThis.__postResolve({ ok: true })');
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(nav.run('S.dialog.title'), 'Replacement popup');
  assert.equal(nav.run('S.dialog.error || \"\"'), '');
  assert.equal(nav.run('globalThis.__hookGets'), 1, 'disposal prevents the post-save refresh read');
  assert.equal(nav.run('globalThis.__posts.length'), 1, 'disposal initiates no further write');
});

test('hook rows use the action icon or the text supplied by the plugin', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/rows.js', 'pdl/library/blocks.js');
  mountConsolePlugin(nav, 'prompt');
  const call = { method: 'GET', path: '/api/hooks' };
  const hooks = [{
    name: 'session.init', group: 'Session', title: 'Start',
    by: [
      { plugin: 'editor', pluginTitle: 'Rules', title: 'Shared rules', actions: [{ label: 'Edit shared rules', icon: 'edit', call }] },
      { plugin: 'details', pluginTitle: 'Details', title: 'Hook details', actions: [{ label: 'Open details', icon: 'right', call }] },
      { plugin: 'check', pluginTitle: 'Check', title: 'Hook status', actions: [{ label: 'Check the status', call }] },
      { plugin: 'note', pluginTitle: 'Note', title: 'Hook note', when: 'On start' },
    ],
  }];
  const startInput = { latest: null, byPlugin: { note: { plugin: 'note', chars: 1234, bytes: 2400, at: 1 } } };
  nav.run(`
    const hooks = ${JSON.stringify(hooks)}, startInput = ${JSON.stringify(startInput)};
    hlFetch = (method, path) => {
      if (method === 'GET' && path === '/api/hooks') return Promise.resolve(hooks);
      if (method === 'GET' && path === '/api/instances/start-input') return Promise.resolve(startInput);
      return Promise.reject(new Error('unexpected ' + method + ' ' + path));
    };
  `);
  openConsoleAddress(nav, 'rules');
  await flushConsolePromises();
  nav.run(`
    const model = VM['plugin:prompt/rules']();
    const list = PDL_VIEWS['prompt.rules'].blocks[1].blocks.find(block => block.type === 'list');
    const hookRow = i => pvRowHtml(list.row, model.stage.groups[0].items[i], model, model.stage.list);
  `);
  const edit = nav.run('hookRow(0)') as string;
  assert.match(edit, /class="lr-acts"><button[^>]*data-act="plugin:prompt\/hookAction"[^>]*data-i="0"[^>]*aria-label="Edit shared rules"[^>]*data-tip="Edit shared rules"[^>]*><svg[^>]*data-i="pen"/);
  assert.doesNotMatch(edit, />Edit shared rules<\/button>/);
  assert.match(nav.run('hookRow(1)') as string, /class="lr-acts"><button[^>]*aria-label="Open details"[^>]*><svg[^>]*data-i="right"/);
  assert.match(nav.run('hookRow(2)') as string, /class="lr-ctl[^"]*"[^>]*>.*<button[^>]*data-act="plugin:prompt\/hookAction"[^>]*data-i="2"[^>]*>Check the status<\/button>/);
  const noteRow = nav.run('hookRow(3)') as string;
  assert.doesNotMatch(noteRow, /data-act="plugin:prompt\/hookAction"/);
  assert.match(noteRow, /1234/);
});

test('a multiline hook action keeps the original line endings when the editor text matches', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/identity.js', 'pdl/library/page.js', 'pdl/library/rows.js', 'pdl/library/overlays.js');
  const original = '\r\n  # Rules\r\n\r\nKeep this. \t\r\n';
  const edited = '\n  # Updated rules\n\nKeep this. \t\n';
  nav.run(`
    const original = ${JSON.stringify(original)};
    let editorValue = original.replace(/\\r\\n/g, '\\n');
    let sent;
    val = (_id, raw) => raw ? editorValue : editorValue.trim();
    hlCall = (_call, body) => { sent = body.text; return Promise.resolve(); };
    hlSave = () => true;
    const action = { label: 'Edit rules', ask: [{ id: 'text', area: true, value: original }] };
    const saveRules = () => hlRunAction(action, undefined, d => d.on());
  `);
  assert.equal(nav.run('saveRules(); sent'), original);
  assert.equal(nav.run(`editorValue = ${JSON.stringify(edited)}; saveRules(); sent`), edited);
});

test('a turn opens at the address the host gives it, falling back to its reply', () => {
  const nav = consoleNav(true);
  assert.equal(nav.run("hlTurnAddress({ id: 'top_x' }, { anchor: 'msg_read' }, 'msg_gone')"), 'chat-top_x/msg_read');
  assert.equal(nav.run("hlTurnAddress({ id: 'top_x' }, { anchor: null }, 'msg_gone')"), '');
  assert.equal(nav.run("hlTurnAddress({ id: 'top_x' }, { turnId: 'live' }, 'msg_reply')"), 'chat-top_x/msg_reply');
});

test('dialog textareas keep the original line endings until the text is edited', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/identity.js', 'pdl/library/page.js', 'pdl/library/rows.js', 'pdl/library/overlays.js');
  const original = 'Persona\r\nline two\r\n';
  nav.run(`
    const original = ${JSON.stringify(original)};
    const area = { tagName: 'TEXTAREA', type: 'textarea', value: original.replace(/\\r\\n/g, '\\n') };
    const byId = document.getElementById.bind(document);
    document.getElementById = id => id === 'hl-m-persona' ? area : byId(id);
    S.dialog = { fields: [{ id: 'hl-m-persona', area: true, value: original, original }] };
  `);
  assert.equal(nav.run('dlgSync(); S.dialog.fields[0].value'), original);
  assert.equal(nav.run("area.value = 'Persona\\nchanged\\n'; dlgSync(); S.dialog.fields[0].value"), 'Persona\nchanged\n');
  assert.equal(nav.run("area.value = original.replace(/\\r\\n/g, '\\n'); dlgSync(); S.dialog.fields[0].value"), original);
  nav.run(`S.dialog = { fields: [{ id: 'hl-m-persona', area: true, value: original }] }; area.value = original.replace(/\\r\\n/g, '\\n');`);
  assert.equal(nav.run("area.value = 'x'; dlgSync(); area.value = original.replace(/\\r\\n/g, '\\n'); dlgSync(); S.dialog.fields[0].value"), original);
});

test('switching extension kinds replaces the page in place without breadcrumbs and keeps the sidebar active', () => {
  const nav = consoleNav(true);
  nav.run("hlEnsure = () => {}; render = () => {}; hlFetch = async () => ({ host: [], external: [], skills: [] });");
  mountConsolePlugin(nav, 'skills');
  mountConsolePlugin(nav, 'mcp');
  const kind = (page: string) => `pdlOpenSpec({ page: '${page}', replace: true })`;
  nav.click("hlOpen('#plugins')");
  assert.deepEqual(nav.state(), ['settings', '#plugins', ['plugins']]);
  assert.equal(nav.run('navBackOf(main)'), null);
  assert.equal(nav.run("pdlCur('ext')"), true);

  nav.click(kind('skills'));
  assert.deepEqual(nav.state(), ['settings', '#skills', ['skills']]);
  assert.equal(nav.run('navBackOf(main)'), null);
  assert.equal(nav.run("pdlCur('ext')"), true);

  nav.click(kind('mcp'));
  assert.deepEqual(nav.state(), ['settings', '#mcp', ['mcp']]);
  assert.equal(nav.run('navBackOf(main)'), null);
  assert.equal(nav.run("pdlCur('ext')"), true);

  nav.click(kind('plugins'));
  assert.deepEqual(nav.state(), ['settings', '#plugins', ['plugins']]);
  assert.equal(nav.run('navBackOf(main)'), null);
  assert.equal(nav.run("pdlCur('ext')"), true);

  // Unsaved edits block switching kinds until confirmed.
  nav.dirtyMain();
  nav.click(kind('skills'));
  assert.equal(nav.run('!!S.popConfirm'), true);
  assert.deepEqual(nav.state(), ['settings', '#plugins', ['plugins']]);
  nav.run("A.close({ path: 's.popConfirm' })");
  assert.deepEqual(nav.state(), ['settings', '#plugins', ['plugins']]);
  nav.click(kind('skills'));
  nav.run('A.popDiscard()');
  assert.deepEqual(nav.state(), ['settings', '#skills', ['skills']]);
  assert.equal(nav.run('navBackOf(main)'), null);

  // Direct #skills and #mcp addresses from workspace switch cleanly into settings space.
  nav.run("pdlOpenSpec({ page: 'chat' }, null); hlPluginRouteSelect = () => {};");
  assert.equal(nav.run('S.space'), 'workspace');
  nav.click("hlOpen('#mcp/playwright')");
  assert.deepEqual(nav.state(), ['settings', '#mcp/playwright', ['mcp']]);
  assert.equal(nav.run('navBackOf(main)'), null);
  assert.equal(nav.run("pdlCur('ext')"), true);
});


test('plugin item links from a conversation select their rows and finish exactly once', async () => {
  const nav = consoleNav(true);
  nav.run(`
    render = () => {};
    hlEnsure = () => {};
    HL.topic = { id: 'top_here' };
    hlFetch = async (method, path) => {
      if (method === 'GET' && path === '/api/skills') return { skills: [{ name: 'topic-tidy', origin: 'builtin', layer: 'plugin', plugin: '主题工具', description: 'Topic work', enabled: true }] };
      if (method === 'GET' && path === '/api/skills/topic-tidy') return { text: '# Topic tidy' };
      if (method === 'GET' && path === '/api/mcp') return { host: [{ server: 'hostlet', url: '/mcp/hostlet', sources: [], topics: [], tools: [] }], external: [] };
      return null;
    };
    var reviewAfter = 0;
  `);
  mountConsolePlugin(nav, 'skills');
  mountConsolePlugin(nav, 'mcp');

  nav.run("hlOpen('#skills/topic-tidy', function () { reviewAfter++; })");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(nav.run('S.route'), 'skills');
  assert.equal(nav.run('location.hash'), '#skills/topic-tidy');
  assert.equal(nav.run("VM['plugin:skills/page']().sel.key"), 's:topic-tidy');
  assert.equal(nav.run('S.space'), 'settings');
  assert.equal(nav.run('navBackOf(main)'), null);
  assert.equal(nav.run("pdlCur('ext')"), true);
  assert.equal(nav.run('reviewAfter'), 1);

  nav.run("go('chat', { address: true }); reviewAfter = 0;");
  nav.run("hlOpen('#mcp/hostlet', function () { reviewAfter++; })");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(nav.run('S.route'), 'mcp');
  assert.equal(nav.run('location.hash'), '#mcp/hostlet');
  assert.equal(nav.run("VM['plugin:mcp/page']().sel.key"), 'h:hostlet');
  assert.equal(nav.run('S.space'), 'settings');
  assert.equal(nav.run('navBackOf(main)'), null);
  assert.equal(nav.run("pdlCur('ext')"), true);
  assert.equal(nav.run('reviewAfter'), 1);
});

test('a late plugin item list does not select or rewrite the address after navigating away', async () => {
  const nav = consoleNav(true);
  nav.run(`
    render = () => {};
    hlEnsure = () => {};
    HL.topic = { id: 'top_here' };
    var heldSkills = Promise.withResolvers();
    var reviewAfter = 0;
    var skillReads = 0;
    hlFetch = async (method, path) => {
      if (method === 'GET' && path === '/api/skills') { skillReads++; return heldSkills.promise; }
      if (method === 'GET' && path === '/api/mcp') return { host: [], external: [] };
      return null;
    };
  `);
  mountConsolePlugin(nav, 'skills');
  mountConsolePlugin(nav, 'mcp');
  nav.run("hlOpen('#skills/topic-tidy', function () { reviewAfter++; })");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(nav.run('skillReads'), 1);
  nav.run("go('mcp', { address: true })");
  assert.equal(nav.run('location.hash'), '#mcp');
  nav.run("heldSkills.resolve({ skills: [{ name: 'topic-tidy', origin: 'builtin', layer: 'plugin', plugin: '主题工具', description: 'Topic work', enabled: true }] })");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(nav.run('S.route'), 'mcp');
  assert.equal(nav.run('location.hash'), '#mcp');
  assert.equal(nav.run("VM['plugin:skills/page']().sel"), null);
  assert.equal(nav.run('reviewAfter'), 0);
});

test('a missing plugin item link only reports the missing link and never finishes the open callback', async () => {
  const nav = consoleNav(true);
  nav.run(`
    render = () => {};
    hlEnsure = () => {};
    HL.topic = { id: 'top_here' };
    getComputedStyle = () => ({ getPropertyValue: () => '100ms' });
    var reviewAfter = 0;
    hlFetch = async (method, path) => method === 'GET' && path === '/api/mcp' ? { host: [], external: [] } : null;
  `);
  mountConsolePlugin(nav, 'mcp');
  nav.run("hlOpen('#mcp/missing-for-review', function () { reviewAfter++; })");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(nav.run('S.route'), 'mcp');
  assert.equal(nav.run('reviewAfter'), 0);
  assert.equal(nav.run("TOAST_LOG[TOAST_LOG.length - 1]"), nav.run("tc('hl.boot.linkCannotOpen')"));
  assert.equal(nav.run("VM['plugin:mcp/page']().sel"), null);
});

test('member credentials come from the keys plugin provider and disappear without it', async () => {
  const nav = consoleNav(true);
  nav.run(`
    render = () => {};
    hlEnsure = () => {};
    getComputedStyle = () => ({ getPropertyValue: () => '#aabbcc' });
    document.documentElement = {};
    dialog = (spec) => { S.dialog = spec; };
    HL.members = [{ id: 'echo', kind: 'agent', name: 'Echo', handle: 'echo', adapter: 'echo', key: '', enabled: true, options: {} }];
    HLP.adapters = [{ name: 'echo', title: 'Echo', capabilities: { keys: ['openai'], account: false, command: 'echo' } }];
    var apiRequests = [];
    hlFetch = async (method, path) => {
      apiRequests.push([method, path]);
      if (method === 'GET' && path === '/api/adapters/echo/options') return [];
      if (method === 'GET' && path === '/api/keys') return [{ id: 'key_one', name: 'Work key', protocol: 'openai' }];
      return null;
    };
  `);

  await nav.run("(async () => { await A.hlMemberEdit({ id: 'echo' }); })()");
  assert.equal(nav.run("apiRequests.some((r) => r[1] === '/api/keys')"), false);
  assert.equal(nav.run("!!S.dialog.fields.find((f) => f.id === 'hl-m-key')"), true);
  assert.deepEqual(JSON.parse(nav.run("JSON.stringify(S.dialog.fields.find((f) => f.id === 'hl-m-key').options)") as string), [['', '使用本机默认账号']]);

  mountConsolePlugin(nav, 'keys');
  await nav.run("(async () => { await A.hlMemberEdit({ id: 'echo' }); })()");
  assert.equal(nav.run("apiRequests.some((r) => r[1] === '/api/keys')"), true);
  const keyField = JSON.parse(nav.run("JSON.stringify(S.dialog.fields.find((f) => f.id === 'hl-m-key'))") as string);
  assert.ok(keyField.options.some((option: [string, string]) => option[0] === 'key_one'));
});

test('member credentials wait only for the fragment that provides them', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js');
  nav.run(`
    render = () => {};
    var loads = [];
    var releaseOps;
    var opsHeld = new Promise(function (resolve) { releaseOps = resolve; });
    globalThis.__releaseOps = releaseOps;
    globalThis.__loads = loads;
    ENGINE_PARTS.pluginLoad = function (pk) {
      loads.push(pk);
      if (pk === 'ops') return opsHeld;
      if (pk === 'keys') return Promise.resolve({ components: { module: 'keys-module' } });
      return Promise.resolve({});
    };
    ENGINE_PARTS.pluginMount = async function (pk) {
      if (pk === 'keys') ENGINE_PARTS.memberCredentials = function () { return Promise.resolve([{ id: 'key_one' }]); };
    };
    hlPluginIndexApply([{ name: 'keys', state: 'started' }, { name: 'ops', state: 'started' }], {
      keys: { revision: 'test', provides: ['memberCredentials'] },
      ops: { revision: 'test' }
    });
    pdlPluginNeed('ops');
  `);

  const reading = nav.run('hlMemberCredentialsRead()') as Promise<Array<{ id: string }>>;
  const outcome = await Promise.race([
    reading.then((value) => ({ done: true, value }), () => ({ done: true, value: [] })),
    new Promise<{ done: boolean; value: Array<{ id: string }> }>((resolve) => setTimeout(() => resolve({ done: false, value: [] }), 120)),
  ]);
  assert.equal(outcome.done, true, 'a hanging non-provider fragment must not hold back credentials');
  assert.equal(outcome.value[0]?.id, 'key_one');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(__loads)') as string), ['ops', 'keys']);
  nav.run('__releaseOps({})');
});

test('the keys fragment stays out of startup and loads when member credentials are read', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js');
  nav.run(`
    render = () => {};
    var loads = [];
    var releaseKeys;
    var keysHeld = new Promise(function (resolve) { releaseKeys = resolve; });
    globalThis.__releaseKeys = releaseKeys;
    globalThis.__loads = loads;
    ENGINE_PARTS.pluginLoad = function (pk) {
      loads.push(pk);
      if (pk === 'keys') return keysHeld.then(function () { return { components: { module: 'keys-module' } }; });
      return Promise.resolve({});
    };
    ENGINE_PARTS.pluginMount = async function (pk) {
      if (pk === 'keys') ENGINE_PARTS.memberCredentials = function () { return Promise.resolve([{ id: 'key_lazy' }]); };
    };
    globalThis.__startupResult = hlPluginIndexApply([{ name: 'keys', state: 'started' }], {
      keys: { revision: 'test', provides: ['memberCredentials'] }
    });
  `);

  assert.equal(nav.run('__startupResult'), undefined, 'startup does not wait for a non-eager provider');
  assert.equal(nav.run('S.route'), 'chat');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(__loads)') as string), [], 'startup must not request the keys fragment');

  const reading = nav.run('hlMemberCredentialsRead()') as Promise<Array<{ id: string }>>;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(__loads)') as string), ['keys'], 'editing a member loads the declaring provider on demand');
  const early = await Promise.race([
    reading.then(() => 'done', () => 'done'),
    new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 30)),
  ]);
  assert.equal(early, 'pending', 'the credential read itself waits for its provider');
  nav.run('__releaseKeys()');
  assert.equal((await reading)[0]?.id, 'key_lazy');
});

test('member details show the owning person and keep their actions apart from agent controls', () => {
  const nav = consoleNav(true);
  nav.run(`
    hlEnsure = () => {};
    Object.assign(HL.owner, { name: 'Lang', handle: 'lang', avatarPath: '/api/owner/avatar/photo.png' });
    HL.members = [{ id: 'agent', kind: 'agent', name: 'Echo', handle: 'echo', adapter: 'echo', enabled: true, options: {} }];
  `);
  const detail = (id: string) => JSON.parse(nav.run(`openAddress('member-${id}'); JSON.stringify(VM.hlMembers())`) as string);
  const owner = detail('owner');
  assert.equal(owner.title, 'Lang');
  assert.deepEqual(owner.me, [{ id: 'owner', name: 'Lang', sub: '@lang' }]);
  assert.equal(owner.ownerDetail, true);
  assert.deepEqual(owner.members, []);
  const agent = detail('agent');
  assert.equal(agent.title, 'Echo');
  assert.deepEqual(agent.me, []);
  assert.equal(agent.members[0].id, 'agent');
  const missing = detail('missing');
  assert.equal(missing.empty, '这个成员已移除。');
  assert.deepEqual(missing.me, []);
  assert.deepEqual(missing.members, []);
});

test('plugin identities keep their authorship and delivery roles outside member settings', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js');
  nav.run(`
    hlEnsure = () => {};
    IO.port = { file: path => path };
    HL.members = [
      { id: 'agent', name: 'Echo', handle: 'echo', kind: 'agent', adapter: 'echo', options: {}, enabled: true, canReceive: true },
      { id: 'offline', name: 'Offline', handle: 'offline', kind: 'agent', adapter: 'echo', options: {}, enabled: false, canReceive: false },
      { id: 'bridge', name: 'Bridge notices', handle: 'bridge', kind: 'plugin', adapter: '', options: {}, enabled: true, canReceive: false, avatarPath: '/member-icons/bridge.svg' },
      { id: 'bridge:east', name: 'East', handle: 'east', kind: 'plugin', adapter: '', options: {}, enabled: true, canReceive: true },
      { id: 'bridge:west', name: 'West', handle: 'west', kind: 'plugin', adapter: '', options: {}, enabled: true, canReceive: true },
    ];
    HLP.adapters = [{ name: 'echo', title: 'Echo', capabilities: { command: 'echo-fixture' } }];
    openAddress('members');
  `);
  assert.equal(nav.run("VM.hlMembers().members.map(m => m.id).join(',')"), 'agent,offline');
  assert.equal(nav.run('VM.hlMembers().me[0].id'), 'owner');
  nav.run(`
    render = () => {};
    hlFetch = async (_method, path) => {
      if (path === '/api/adapters') return HLP.adapters;
      if (path === '/api/keys/accounts/local') return [{ key: 'echo', adapter: 'echo', adapterTitle: 'Echo', members: ['agent', 'offline'], rep: 'agent' }];
      return [];
    };
  `);
  mountConsolePlugin(nav, 'keys');
  await nav.run("A['plugin:keys/readQuotaAccounts']()");
  assert.equal(nav.run("VM['plugin:keys/page']().accounts.map(row => row.title).join(',')"), 'Echo');

  nav.run("openAddress('member-bridge:east?edit')");
  assert.equal(nav.run('VM.hlMembers().members.length'), 0);
  assert.equal(nav.run('S.dialog'), null);
  const author = (id: string) => nav.run(`whoAva({ kind: 'member', id: ${JSON.stringify(id)} }, { click: true })`) as string;
  assert.match(author('bridge'), /^<span .*data-kind="plugin" data-shape="square".*bridge\.svg.*aria-label="Bridge notices @bridge"/);
  assert.doesNotMatch(author('bridge:east'), /data-page="member"/);
  assert.match(author('agent'), /data-page="member" data-p="agent"/);
  assert.match(author('owner'), /data-page="member" data-p="owner"/);

  nav.run(`
    fixtureTopics([{ id: 'current', members: ['agent', 'bridge', 'bridge:east'] }]);
    HL.topic = { id: 'current', messages: [], live: {} };
  `);
  assert.equal(nav.run("hlMentionItems('').map(m => m.id).join(',')"), 'agent,bridge:east');

  // A plugin member that declares suggest: false stays out of the owner's @ candidates.
  nav.run(`
    HL.members.find(m => m.id === 'bridge:west').suggest = false;
    fixtureTopics([{ id: 'current', members: ['agent', 'bridge:east', 'bridge:west'] }]);
  `);
  assert.equal(nav.run("hlMentionItems('').map(m => m.id).join(',')"), 'agent,bridge:east');
  assert.equal(nav.run("hlMentionItems('west').length"), 0);
});

test('member settings group by client and configured model while mentions show the model in candidate order', () => {
  const nav = consoleNav(true);
  nav.run(`
    hlEnsure = () => {};
    const member = (name, adapter, model) => ({
      id: name, name, handle: name.toLowerCase(), adapter, kind: 'agent', options: { model }, enabled: true, canReceive: true,
    });
    HL.members = [
      member('Sprocket', 'devin', 'fusion-gemini'),
      member('Zed', 'agy', 'gemini-2'),
      member('Pollux', 'agy', 'gemini-10'),
      member('Dex', 'codex'),
      member('Castor', 'agy', 'gemini-2'),
      member('Default', 'agy', ' '),
    ];
    openAddress('members');
  `);
  assert.equal(nav.run("VM.hlMembers().members.map(m => m.id).join(',')"), 'Default,Castor,Zed,Pollux,Dex,Sprocket');

  nav.run("HU.pop = { kind: 'mention', q: '', i: 0 }");
  const mentions = JSON.parse(nav.run('JSON.stringify(VM.hlPop().items.map(({ title, handle, model }) => [title, handle, model]))'));
  assert.deepEqual(mentions, [
    ['Sprocket', '@sprocket', 'fusion-gemini'],
    ['Zed', '@zed', 'gemini-2'],
    ['Pollux', '@pollux', 'gemini-10'],
    ['Dex', '@dex', ''],
    ['Castor', '@castor', 'gemini-2'],
    ['Default', '@default', ''],
  ]);
});

test('a container breadcrumb returns to any ancestor with one leave check and leaves other containers alone', () => {
  const nav = consoleNav();
  nav.load('pdl/library/registry.js', 'pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/page.js');
  nav.run(
    "const a = navTop(main).id; navPushRaw(main, 'system', {}, 'First layer'); const b = navTop(main).id;"
  );
  nav.dirtyMain();
  nav.run(
    "navPushRaw(main, 'plugins', {}, 'Second layer'); navPushRaw(main, 'member', { p: 'id' }, 'Third layer'); const other = navTop('panel/a').id;"
  );
  const path = nav.run("engineBack(navBackOf(main), 'Fourth layer')") as string;
  assert.match(path, /aria-label="返回 Third layer"/);
  assert.match(path, /data-to-layer="[^"]+"[^>]*data-tip="First layer"/);
  assert.match(path, /data-to-layer="[^"]+"[^>]*data-tip="Second layer"/);
  assert.match(path, /aria-current="page"[^>]*>.*>成员<\/span>/);
  nav.run('A.back({ c: main, toLayer: b })');
  assert.deepEqual(nav.state()[2], ['chat', 'system']);
  assert.equal(nav.run("navTop('panel/a').id === other"), true);
  nav.run('A.back({ c: main, toLayer: a })');
  assert.equal(nav.run('!!S.popConfirm'), true);
  nav.run("A.close({ path: 's.popConfirm' })");
  assert.deepEqual(nav.state()[2], ['chat', 'system']);
  nav.run('A.back({ c: main, toLayer: a }); A.popDiscard()');
  assert.deepEqual(nav.state()[2], ['chat']);
  nav.run('navForward(main); navForward(main); navForward(main)');
  assert.deepEqual(nav.state()[2], ['chat', 'system', 'plugins', 'member']);
  assert.match(nav.run("engineBack(navBackOf(main))") as string, /First layer.*Second layer.*Third layer/);
  nav.run("navPushRaw(main, 'plugins', {}, 'Member pane', ['x'])");
  assert.equal(nav.run('navBackOf(main)'), null, 'a layer with an explicit close still uses that exit');
});

test('a full address opens the base page when that page has a cached detail open', () => {
  const nav = consoleNav();
  nav.click("hlOpen('#system')");
  const base = nav.run('navTop(main).id');
  nav.click("pdlOpenSpec({ page: 'member', p: 'member_here' })");
  assert.equal(nav.run('S.route'), 'member');
  nav.click("hlOpen('#plans')");
  nav.click("hlOpen('#system')");
  assert.deepEqual(nav.state(), ['settings', '#system', ['system']]);
  assert.equal(nav.run('navTop(main).id'), base);
});

test('repeated topic picks share the read and a delayed result cannot take back the channel', async () => {
  const nav = consoleNav();
  nav.run(`
    const reads = [], marked = [], shown = [], saved = [];
    let releaseEarlier;
    fixtureTopics([{ id: 'current', unreadCount: 0 }, { id: 'earlier', unreadCount: 1 }, { id: 'final', unreadCount: 1 }]);
    HL.topic = { id: 'current', text: 'current draft' };
    HL.mentions = [{ topicId: 'earlier' }, { topicId: 'final' }];
    function hlDraftFlush() { saved.push(HL.topic.text); }
    function hlFilesFor() {}
    function hlPanelApplyTopic() {}
    function hlPanelRemember() {}
    function hlEffectiveMain() { return 'chat'; }
    hlAboutRead = () => {};
    hlFetch = (method, path, body, signal) => {
      const [, , , id, part] = path.split('/');
      if (method === 'POST') { marked.push(id); return Promise.resolve({}); }
      reads.push({ id, part, signal });
      if (id === 'earlier' && part === 'draft') return new Promise(resolve => { releaseEarlier = resolve; });
      if (part === 'draft') return Promise.resolve({ text: id + ' draft' });
      if (part === 'state') return Promise.resolve({ unread: [{ topicId: id, messageId: id }], live: [] });
      return Promise.resolve([]);
    };
    hlSelectTopic('current', (topic, switched) => shown.push([topic.id, switched]));
    const earlier = hlSelectTopic('earlier', () => { shown.push('earlier'); hlViewChanged(); });
    const repeat = hlSelectTopic('earlier', () => { shown.push('repeated'); hlViewChanged(); });
    const final = hlSelectTopic('final', (topic, switched) => { go('chat', { p: topic.id }); shown.push([topic.id, switched]); hlViewChanged(); });
  `);
  assert.equal(nav.run('earlier === repeat'), true);
  assert.equal(nav.run('reads.filter(r => r.id === "current").length'), 0);
  assert.equal(nav.run('reads.filter(r => r.id === "earlier").length'), 4);
  assert.equal(nav.run('reads.filter(r => r.id === "earlier").every(r => r.signal.aborted)'), true);
  await nav.run('final');
  nav.run('releaseEarlier({ text: "earlier draft" })');
  assert.equal(await nav.run('earlier'), null);
  assert.equal(nav.run('JSON.stringify(shown)'), '[["current",false],["final",true]]');
  assert.equal(nav.run('JSON.stringify(marked)'), '["final"]');
  assert.equal(nav.run('JSON.stringify(saved)'), '["current draft"]');
  assert.equal(nav.run('HL.topic.text'), 'final draft');
  assert.equal(nav.run('HL.topic.unread[0].topicId'), 'final');

  nav.run("const later = hlSelectTopic('earlier', () => shown.push('earlier')); hlOpen('#system');");
  nav.run('releaseEarlier({ text: "earlier draft" })');
  assert.equal(await nav.run('later'), null);
  assert.equal(nav.run('HL.topic.text'), 'final draft');
  assert.equal(nav.run('S.route'), 'system');
});

test('topic opening is observed once and completes only after the target conversation gets a frame', async () => {
  const nav = consoleNav(true);
  nav.run(`
    const frames = new Map(), tasks = new Map(), reads = new Map(), observed = [];
    let next = 0;
    requestAnimationFrame = fn => { frames.set(++next, fn); return next; };
    globalThis.cancelAnimationFrame = id => frames.delete(id);
    setTimeout = (fn, ms) => { tasks.set(++next, { fn, ms }); return next; };
    clearTimeout = id => tasks.delete(id);
    const frame = () => { const pending = [...frames.values()]; frames.clear(); pending.forEach(fn => fn()); };
    const afterPaint = () => {
      for (const [id, task] of tasks) if (task.ms === 0) { tasks.delete(id); task.fn(); }
    };
    globalThis.reportError = error => { throw error; };
    globalThis.performance = { now: () => 50 };
    HL.topic = { id: 'old' };
    hlEffectiveMain = () => 'chat';
    hlOpenTopic = (id, signal) => {
      const read = Promise.withResolvers();
      reads.set(id, () => read.resolve(signal.aborted ? null : (HL.topic = { id })));
      return read.promise;
    };
    const mount = () => { HL_READING_STREAM = { topic: HL.topic, el: { isConnected: true } }; };
    ENGINE_PARTS.measurements = { 'topic.open': (attrs, run) => run().then(() => observed.push(attrs)) };
    const select = id => hlSelectTopic(id, () => {});
    ACT_CLICK_AT = 20;
    const canceled = select('canceled'), repeated = select('canceled'), shown = select('shown');
    ACT_CLICK_AT = null;
    reads.get('canceled')();
    reads.get('shown')();
  `);
  assert.equal(nav.run('canceled === repeated'), true);
  assert.equal(await nav.run('canceled'), null);
  assert.equal((await nav.run('shown')).id, 'shown', 'navigation completes without waiting for the diagnostic frame');
  nav.run('frame(); afterPaint();');
  assert.equal(nav.run('observed.length'), 1, 'the requests alone do not complete the observation');

  nav.run('mount(); frame();');
  assert.equal(nav.run('observed.length'), 1, 'wait for the task after the animation frame');
  nav.run('afterPaint();');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(observed)')), [
    { topicId: 'canceled', inputWaitMs: 30, outcome: 'canceled' },
    { topicId: 'shown', inputWaitMs: 30, paint: 'frame' },
  ]);
  await nav.run("select('shown')");
  assert.equal(nav.run('observed.length'), 2, 'reselecting the visible topic does not start an observation');

  nav.run("const replaced = select('replaced'); reads.get('replaced')();");
  await nav.run('replaced');
  nav.run("mount(); frame(); HL.topic = { id: 'other' }; afterPaint();");
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(observed.at(-1))')), { topicId: 'replaced', paint: 'unshown' });
  assert.equal(nav.run('frames.size + tasks.size'), 0);
});

test('a topic paints before its auxiliary reads and late summaries preserve newer events', async () => {
  const nav = consoleNav();
  nav.run(`
    const frames = [], tasks = [], detailReads = [], turnReads = [], shown = [];
    const responses = new Map();
    requestAnimationFrame = fn => { frames.push(fn); };
    setTimeout = fn => { tasks.push(fn); };
    const frame = () => { frames.shift()(); tasks.shift()(); };
    fixtureTopics(['first', 'second', 'third'].map(id => ({ id })));
    function hlDraftFlush() {}
    function hlFilesFor() {}
    function hlPanelApplyTopic() {}
    function hlPanelRemember() {}
    hlAboutRead = id => detailReads.push('about:' + id);
    hlParticipantsRead = topic => detailReads.push('participants:' + topic.id);
    hlDrawSoon = () => {};
    hlFetch = async (method, path) => {
      const [, , , id, part] = path.split('/');
      if (part === 'turns?summary=true') {
        turnReads.push(id);
        const response = Promise.withResolvers();
        responses.set(id, response);
        return response.promise;
      }
      if (part === 'view') return { exists: false, canUndo: false };
      if (part === 'draft') return { revision: 4, text: id + ' draft' };
      if (part === 'state') return { unread: [], live: id === 'first' ? [{ turnId: 'settled', messageId: 'silent', parts: [] }] : [] };
      return [];
    };
    const open = id => hlSelectTopic(id, topic => shown.push(topic.id));
  `);
  await nav.run("open('first')");
  assert.equal(nav.run('HL.topic.text'), 'first draft');
  assert.equal(nav.run('shown[0]'), 'first');
  assert.equal(nav.run('turnReads.length'), 0);
  assert.equal(nav.run('detailReads.length'), 0);
  nav.run(`
    frame();
    HL.topic.turns.active = { id: 'active', endedAt: 30, status: 'completed' };
    responses.get('first').resolve([{ id: 'active', endedAt: null }, { id: 'settled', endedAt: 20 }]);
  `);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(detailReads)')), ['about:first', 'participants:first']);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(nav.run('HL.topic.turns.active.endedAt'), 30);
  assert.equal(nav.run('HL.topic.turns.settled.endedAt'), 20);
  assert.equal(nav.run('HL.topic.live.silent'), undefined);

  await nav.run("open('second')");
  nav.run('frame(); const previous = HL.topic;');
  await nav.run("open('third')");
  nav.run("responses.get('second').resolve([{ id: 'old', endedAt: 15 }]);");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(nav.run('HL.topic.id'), 'third');
  assert.equal(nav.run('HL.topic.turns.old || previous.turns.old'), undefined);
});

function messageNavigation(folding?: { at: number; tail: number }) {
  const nav = consoleNav(true);
  nav.load('pdl/library/tabs.js');
  mountConsolePlugin(nav, 'inbox');
  nav.run(`
    const scrolled = [], hints = [];
    const historyMessage = (seq, extra) => ({
      id: 'msg_' + seq, seq, createdAt: seq, from: { kind: 'member', id: 'owner' }, thread: null, ...extra
    });
    const channel = (id, messages = []) => ({
      id, messages, before: messages[0]?.seq, more: messages.length >= 50,
      live: {}, turns: {}, unread: [], attach: [], text: '草稿', openFloors: new Set(), expandedRetries: new Set()
    });
    fixtureTopics(['top_here', 'top_other'].map(id => ({ id, title: id, archivedAt: null })));
    HL.topic = channel('top_here');
    hlFilesFor = hlAboutRead = () => {};
    hlFetch = async (_, path) => { throw new Error('Unexpected request: ' + path); };
    toast = text => hints.push(text);
    render = keep => RENDER_AFTER.forEach(fn => fn(keep));
    scrollToMessage = (mid, done) => {
      const item = VM.hlChat().items.find(m => m.mid === mid);
      scrolled.push([HL.topic.id, mid, item?.kind]);
      done(!!item, item);
    };
  `);
  if (folding) {
    const config = { groups: [{ scope: 'settings', fields: [
      { key: 'chat.floorFoldAt', value: folding.at },
      { key: 'chat.floorTail', value: folding.tail },
    ] }] };
    nav.run('hlConfigApply(' + JSON.stringify(config) + ')');
  }
  return nav;
}

test('a fixed message address reveals conversation, a folded floor and the original of a retry before scrolling', async () => {
  const { run, state } = messageNavigation({ at: 1, tail: 0 });
  run(`
    HL.topic.messages = [
      historyMessage(1), historyMessage(2, { thread: 'msg_1', status: 'failed' }),
      historyMessage(3, { thread: 'msg_1', retryOf: 'msg_2' })
    ];
    HL.topic.openFloors.delete('msg_1');
    S.panelWide = true;
    
    A['plugin:inbox/go']({ a: '#chat-top_here/msg_2' });
  `);
  await run('Promise.resolve()');
  assert.equal(run('HL.topic.openFloors.has("msg_1")'), true);
  assert.equal(run('HL.topic.expandedRetries.has("msg_2")'), true);
  assert.equal(run('S.panelWide'), false);
  assert.equal(run('JSON.stringify(scrolled.map(row => row.slice(0, 2)))'), '[["top_here","msg_2"]]');
  assert.notEqual(run('scrolled[0][2]'), 'retried');
  assert.equal(run('hints.length'), 0);
  assert.deepEqual(state(), ['workspace', '#chat-top_here/msg_2', ['chat']]);
  run("A.hlRunTurnOpen({ mid: 'msg_3' })");
  assert.deepEqual(state(), ['workspace', '#chat-top_here/msg_2', ['chat']], 'the trajectory opens beside the address');
  await run("A.msgJump({ mid: 'msg_2' })");
  assert.deepEqual(state(), ['workspace', '#chat-top_here/msg_2', ['chat']]);
  await run("A.hlTopic({ id: 'top_here' })");
  assert.deepEqual(state(), ['workspace', '#chat-top_here', ['chat']]);
});

test('inbox navigation acknowledges only the opened item and leaves an unavailable target waiting', async () => {
  const { run } = messageNavigation();
  run(`
    HL.topic.messages = [historyMessage(1), historyMessage(2, { thread: 'msg_1' })];
    const acknowledgements = [];
    hlFetch = async (method, path, body) => {
      if (method === 'GET' && path.endsWith('/locate')) return { status: 'missing' };
      acknowledgements.push([method, path, body]);
    };
    A['plugin:inbox/go']({ a: 'chat-top_here/msg_missing', notice: 'notice_missing', at: 1 });
  `);
  await run('Promise.resolve()');
  assert.equal(run('acknowledgements.length'), 0);
  assert.equal(run('hints.length'), 1);
  run("A['plugin:inbox/go']({ a: 'chat-top_here/msg_2', topic: 'top_here', mid: 'msg_2' });");
  await run('Promise.resolve()');
  assert.equal(run('JSON.stringify(acknowledgements)'), '[["POST","/api/topics/top_here/read",{"messageId":"msg_2"}]]');
  run("A['plugin:inbox/go']({ a: 'chat-top_here/msg_1', notice: 'notice_found', at: 2 });");
  await run('Promise.resolve()');
  assert.equal(run('JSON.stringify(acknowledgements[1])'), '["DELETE","/api/notices/notice_found?at=2",null]');
});

test('the inbox reads everything at once through one host operation and leaves notices alone', async () => {
  const nav = messageNavigation();
  const { run } = nav;
  run(`
    const calls = [];
    const notice = { id: 'notice_1', from: { kind: 'system', id: 'host' }, text: '提醒', at: 1 };
    hlFetch = async (method, path) => {
      if (method === 'POST') calls.push([method, path]);
      if (path === '/api/inbox/read') return { read: 3 };
      if (path === '/api/notices') return [notice];
      return [];
    };
  `);
  inboxEvent(nav, 'inbox.changed', [{ topicId: 'top_here', messageId: 'msg_1', from: { kind: 'member', id: 'owner' } }]);
  inboxEvent(nav, 'notices.changed');
  await flushConsolePromises();
  assert.equal(run("VM['plugin:inbox/drawer']().hasUnread"), true);
  assert.equal(run("VM['plugin:inbox/drawer']().manyNotices"), false);
  assert.equal(run("VM['plugin:inbox/drawer']().hasFooter"), true);
  await run("A['plugin:inbox/readAll']()");
  assert.equal(run('JSON.stringify(calls)'), '[["POST","/api/inbox/read"]]');
  assert.equal(run('hints[0]'), '已把 3 条标为已读');
});

test('rendered and source HTML locators share the file opening path', async () => {
  const nav = consoleNav(true);
  const resource = 'res:ref/ref_project/demo/index.html';
  const preview = '/p/top_here/ref_project/demo/index.html';
  nav.run(`
    const routes = [];
    HL.topic = { id: 'top_here' };
    fixtureTopics([HL.topic]);
    S.route = 'chat';
    hlFetch = (_method, url) => {
      if (url.endsWith('/roots')) return Promise.resolve([]);
      const { view } = JSON.parse(new URL(url, location.origin).searchParams.get('locator'));
      const source = { url: '/works/view.html', frame: true };
      return Promise.resolve({ title: 'index.html', reveal: true, open: view === 'source'
        ? source : { ...source, previewUrl: ${JSON.stringify(preview)} } });
    };
    render = () => {};
  `);
  mountConsolePlugin(nav, 'works');
  nav.run(`
    HL_RESOURCE_PROVIDER.provider.openResourceFile = (source, open) => routes.push([source, open.previewUrl || open.url]);
  `);
  const locator = { text: 'Term', prefix: 'Second ', suffix: ' only' };
  const previewLocator = { ...locator, view: 'preview' };
  const sourceLocator = { ...locator, view: 'source' };
  await nav.run(`hlOpenSelectionSource('top_here', ${JSON.stringify({ resource, locator })})`);
  await nav.run(`hlOpenSelectionSource('top_here', ${JSON.stringify({ resource, locator: previewLocator })})`);
  await nav.run(`hlOpenSelectionSource('top_here', ${JSON.stringify({ resource, locator: sourceLocator })})`);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(routes)') as string), [
    [{ resource, locator }, preview],
    [{ resource, locator: previewLocator }, preview],
    [{ resource, locator: sourceLocator }, '/works/view.html'],
  ]);
  nav.run(`
    routes.length = 0;
    let releaseOlder;
    hlFetch = (_method, url) => {
      if (url.endsWith('/roots')) return Promise.resolve([]);
      const { view } = JSON.parse(new URL(url, location.origin).searchParams.get('locator'));
      const source = { url: '/works/view.html', frame: true };
      if (!view) return new Promise((resolve) => {
        releaseOlder = () => resolve({ title: 'index.html', reveal: true, open: { ...source, previewUrl: ${JSON.stringify(preview)} } });
      });
      return Promise.resolve({ title: 'index.html', reveal: true, open: source });
    };
    HL_RESOURCE_PROVIDER.provider.openResourceFile = (_source, open) => routes.push(open.previewUrl || open.url);
  `);
  const older = nav.run(`hlOpenSelectionSource('top_here', ${JSON.stringify({ resource, locator })})`);
  const newer = nav.run(`hlOpenSelectionSource('top_here', ${JSON.stringify({ resource, locator: sourceLocator })})`);
  await newer;
  nav.run('releaseOlder()');
  await older;
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(routes)') as string), ['/works/view.html']);
});

test('directory-opened HTML preview is reused for annotation navigation', async () => {
  const nav = consoleNav(true);
  nav.run(`
    HL.topic = { id: 'top_here' };
    fixtureTopics([HL.topic]);
    S.route = 'chat';
    S.panel = 'chat';
    hlEffectiveMain = () => 'files';
    render = () => {};
    ENGINE_PARTS.tabVisible = () => [];
    const path = '0:artifacts/demo.html';
    const resource = 'res:topic/top_here/artifacts/demo.html';
    const src = '/p/top_here/0/artifacts/demo.html';
    globalThis.testState = { path, resource, src, fileRequests: [], messages: [], afters: 0 };
    let loadHandler;
    document.addEventListener = (type, callback) => { if (type === 'load') loadHandler = callback; };
    hlFetch = (_method, url) => {
      if (url.endsWith('/roots')) return Promise.resolve([{ root: '0', name: '主题目录', dir: '/t' }]);
      if (url.includes('/works/resource?')) return Promise.resolve({ resource, reveal: true, open: { url: '/works/view.html', frame: true, previewUrl: src } });
      if (url.includes('/preview-source')) return Promise.resolve({ resource, path: src, title: 'demo.html' });
      if (url.includes('/file?')) {
        const q = new URL(url, location.origin).searchParams;
        testState.fileRequests.push(q.get('resource') || q.get('root') + ':' + q.get('path'));
        return Promise.resolve({ path: 'artifacts/demo.html', resource, kind: 'text', renderer: 'html', url: src });
      }
      return Promise.resolve([]);
    };
  `);
  mountConsolePlugin(nav, 'works');
  nav.run(`
    const messages = testState.messages;
    const frameKey = 'file:top_here:' + testState.path + ':0';
    const frame = {
      src: new URL(testState.src, location.origin).href,
      dataset: { frameKey },
      isConnected: true,
      closest: () => null,
      getClientRects: () => [{}],
      matches: (selector) => selector === 'iframe[data-frame-key]',
      contentWindow: { postMessage(_message, _origin, transfer) { frame.port2 = transfer?.[0]; } },
    };
    document.querySelector = (selector) => selector.startsWith('iframe[data-frame-key=') ? frame : selector.startsWith('[data-document-frame=') ? {} : null;
    document.querySelectorAll = () => [];
    hlFrameVisible = () => true;
    MessageChannel = function () {
      const port1 = {
        onmessage: null,
        close() {},
        postMessage(message) {
          messages.push(message);
          if (message.type === 'preview.goto') queueMicrotask(() => port1.onmessage?.({ data: { channel: 'hostlet-frame/v1', type: 'preview.located', id: message.id, found: true } }));
        },
      };
      const port2 = { close() {}, postMessage() {} };
      testState.channel = { port1, port2 };
      return testState.channel;
    };
    testState.frame = frame;
    testState.loadHandler = loadHandler;
  `);
  await nav.run(`A['plugin:works/hlFileOpen']({ p: testState.path, here: true }); VM['plugin:works/hlFiles'](); Promise.resolve()`);
  await flushConsolePromises();
  assert.equal(nav.run('JSON.stringify(testState.fileRequests)'), '["0:artifacts/demo.html"]');
  nav.run(`
    testState.loadHandler({ target: testState.frame });
    testState.channel.port1.onmessage({ data: { channel: 'hostlet-frame/v1', type: 'preview.ready', ticket: 'ticket', href: testState.frame.src } });
  `);
  await flushConsolePromises();
  await flushConsolePromises();
  const locator = { text: 'Term', prefix: 'A ', suffix: ' B' };
  await nav.run(`hlOpenSelectionSource('top_here', { resource: testState.resource, locator: ${JSON.stringify(locator)} }, { after: () => testState.afters++ })`);
  await flushConsolePromises();
  const gotos = JSON.parse(nav.run(`JSON.stringify(testState.messages.filter(m => m.type === 'preview.goto'))`) as string);
  assert.deepEqual(gotos.map((message: { locator: unknown }) => message.locator), [locator]);
  assert.equal(nav.run('testState.afters'), 1);
  assert.equal(nav.run('JSON.stringify(testState.fileRequests)'), '["0:artifacts/demo.html"]');
  const file = JSON.parse(nav.run(`JSON.stringify((() => { const file = VM['plugin:works/hlFiles']().file; return { key: file.key, frameKey: file.frameKey, canGoBack: file.canGoBack }; })())`) as string);
  assert.deepEqual(file, { key: '0:artifacts/demo.html', frameKey: 'file:top_here:0:artifacts/demo.html:0', canGoBack: false });
});

test('plugin resource openers keep their route and stale plugin loads cannot overtake HTML preview navigation', async () => {
  const nav = consoleNav(true);
  const pluginSource = { resource: 'res:dataset/top_here/ds_9' };
  const htmlSource = { resource: 'res:ref/ref_project/demo/index.html', locator: { text: 'Term' } };
  nav.run(`
    const opened = [], resolved = [];
    const topic = { id: 'top_here' };
    HL.topic = topic;
    S.route = 'chat';
    A.hlTopic = ({ after }) => after();
    hlDocumentFor = () => null;
    const loadDataset = () => HL_RESOURCE_KINDS.set('dataset', { plugin: 'dataset', open(_topic, source) { opened.push(['dataset', source.resource]); } });
    const declareDataset = () => HL_RESOURCE_KINDS.set('dataset', { plugin: 'dataset' });
    declareDataset();
    pdlPluginNeed = () => Promise.resolve().then(loadDataset);
    hlResourceProvider = () => ({
      resolveResource(_topic, { resource }) {
        resolved.push(resource);
        return Promise.resolve({ title: 'Index', reveal: true, open: { previewUrl: '/p/top_here/ref_project/demo/index.html' } });
      },
      openResourceFile(source) { opened.push(['preview', source.resource]); },
    });
  `);
  await nav.run(`hlOpenSelectionSource('top_here', ${JSON.stringify(pluginSource)})`);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify({ opened, resolved })') as string), { opened: [['dataset', pluginSource.resource]], resolved: [] });
  nav.run(`
    declareDataset();
    opened.length = 0;
    let releaseDataset;
    pdlPluginNeed = () => new Promise((resolve) => { releaseDataset = () => { loadDataset(); resolve(); }; });
  `);
  const stale = nav.run(`hlOpenSelectionSource('top_here', ${JSON.stringify(pluginSource)})`);
  await nav.run(`hlOpenSelectionSource('top_here', ${JSON.stringify(htmlSource)})`);
  nav.run('releaseDataset()');
  await stale;
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify({ opened, resolved })') as string), {
    opened: [['preview', htmlSource.resource]], resolved: [htmlSource.resource],
  });
});

test('quoting a message passage saves its reply target with the draft without replacing explicit destinations', async () => {
  const nav = messageNavigation();
  nav.load('pdl/engine/platform.js');
  const { run } = nav;
  run(`
    S.route = 'chat';
    HL.topic.messages = [historyMessage(1), historyMessage(2, { thread: 'msg_1' }), historyMessage(3)];
    HL.topic.draft = { revision: 0 };
    let refId = 0;
    PLATFORM.uuid = () => 'ref_' + ++refId;
    render = () => {};
    const writes = [];
    hlFetch = async (method, path, body) => {
      if (method !== 'PUT' || path !== '/api/topics/top_here/draft') throw Error('Unexpected request: ' + path);
      writes.push(body);
      return { ...body, revision: body.revision + 1 };
    };
    const quotePassage = (target, sourceTopicId = HL.topic.id, surface = 'message') => A.composeQuote({
      topicId: HL.topic.id, sourceTopicId, kind: 'selection', label: 'Passage', excerpt: 'Selected text', source: { surface, target }
    });
  `);
  const edit = async (action: string) => {
    await run(`${action}; hlDraftWrites.get('top_here')`);
    return JSON.parse(run('JSON.stringify(writes.at(-1))'));
  };
  const saved = await edit("quotePassage('msg_2')");
  assert.equal(run('JSON.stringify(HU.floor)'), '{"thread":"msg_1","mid":"msg_2"}');
  assert.equal(run('writes.length'), 1);
  assert.equal(saved.replyTo, 'msg_2');
  assert.equal(saved.text, '草稿');
  assert.equal(saved.refs[0].excerpt, 'Selected text');

  assert.equal((await edit("quotePassage('msg_3')")).replyTo, 'msg_2');
  const cleared = await edit('A.hlFloorClear()');
  assert.equal(cleared.replyTo, null);
  assert.equal(cleared.refs.length, 2);
  assert.equal((await edit("quotePassage('msg_3', 'top_other')")).replyTo, null);
  assert.equal((await edit("quotePassage('msg_3', 'top_here', 'files')")).replyTo, null);
  assert.equal((await edit("quotePassage('msg_missing')")).replyTo, null);
  await edit("A.hlQuote({ mid: 'msg_1' })");
  const explicit = await edit("quotePassage('msg_2')");
  assert.equal(explicit.replyTo, null);
  assert.equal(explicit.quote, 'msg_1');
  await edit('A.hlQuoteClear()');
  assert.equal((await edit("quotePassage('msg_3')")).replyTo, 'msg_3');
});

test('a sent selection link reaches the real message inside a folded floor with its original locator', async () => {
  const { run, state } = messageNavigation({ at: 1, tail: 0 });
  run(`
    HL.topic.messages = [historyMessage(1), historyMessage(2, { thread: 'msg_1' })];
    HL.topic.openFloors.delete('msg_1');
    const landings = [], locator = { text: '原摘录', range: { start: 6, end: 9, fingerprint: 'original' } };
    hlLandSelection = (item, range) => { landings.push([item.mid, range]); return true; };
    hlOpen(hlSelectionAddress('top_here', { surface: 'message', target: 'msg_2', locator }));
  `);
  await run('Promise.resolve()');
  assert.equal(run('HL.topic.openFloors.has("msg_1")'), true);
  assert.deepEqual(JSON.parse(run('JSON.stringify(landings)')), [
    ['msg_2', { text: '原摘录', range: { start: 6, end: 9, fingerprint: 'original' } }],
  ]);
  assert.deepEqual(state(), ['workspace', '#chat-top_here/msg_2', ['chat']]);
});

test('a fixed message address loads the whole gap to recent history in bounded batches and keeps the floor root', async () => {
  const { run } = messageNavigation({ at: 1, tail: 0 });
  run(`
    const history = Array.from({ length: 320 }, (_, i) => historyMessage(i + 1, i === 250 ? { thread: 'msg_9' } : {}));
    HL.topic = channel('top_here', history.slice(-50));
    HL.topic.openFloors.delete('msg_9');
    const bounds = [];
    hlFetch = async (_, path) => {
      if (path.endsWith('/msg_251/locate')) return { status: 'ok', id: 'msg_251', thread: 'msg_9', seq: 251, threadSeq: 9, floorSeq: 251 };
      const from = Number(/from=(\\d+)/.exec(path)[1]), before = Number(/before=(\\d+)/.exec(path)[1]);
      bounds.push([from, before]);
      const slice = history.filter(m => from <= m.seq && m.seq < before).slice(0, 200);
      if (slice.some(m => m.id === 'msg_251') && !slice.some(m => m.id === 'msg_9')) slice.unshift(history[8]);
      return slice;
    };
  `);
  await run("A.msgJump({ mid: 'msg_251' })");
  assert.equal(run('JSON.stringify(bounds)'), '[[246,271]]');
  assert.equal(run('HL.topic.before'), 246);
  assert.equal(run('HL.topic.more'), true);
  assert.equal(run('HL.topic.messages.some(m => m.id === "msg_9")'), true);
  assert.equal(run('HL.topic.messages.some(m => m.id === "msg_251")'), true);
  assert.equal(run('HL.topic.openFloors.has("msg_9")'), true);
  assert.equal(run('scrolled[0][1]'), 'msg_251');
  assert.equal(run('hints.length'), 0);
});

test('resuming an old reading position lands on the folded floor head without re-opening it, keeps visible anchors at their offset, and explicit jumps still expand', async () => {
  const { run, state } = messageNavigation({ at: 1, tail: 0 });
  run(`
    const requests = [], offsets = [];
    HL.topic = channel('top_here', [historyMessage(100)]);
    HL.topic.before = 100;
    navHash();
    hlFetch = async (_, path) => {
      requests.push(path);
      return path.endsWith('/locate')
        ? { status: 'ok', id: 'msg_9', seq: 9, threadSeq: 4 }
        : [historyMessage(4), historyMessage(9, { thread: 'msg_4' })];
    };
    scrollToMessage = (mid, done, tries, opts) => {
      offsets.push([mid, opts.off]);
      done(true);
    };
  `);
  await run("hlJumpToMessage(HL.topic, 'msg_9', { off: -31.5 })");
  assert.equal(run('requests.length'), 2);
  assert.equal(run('requests[0]'), '/api/topics/top_here/messages/msg_9/locate');
  assert.equal(run('HL.topic.openFloors.has("msg_4")'), false, 'automatic reading restore does not re-open a folded floor');
  assert.equal(run('JSON.stringify(offsets)'), '[["msg_4",0]]', 'folded floor reply anchor lands on its visible head');
  assert.equal(run('HL.topic.addressMid'), undefined);
  assert.equal(state()[1], '#chat-top_here');

  // When a reply is visible under current config (e.g. floorTail keeps it), reading restore preserves the exact reply and offset.
  run(`
    HLP.config = { groups: [{ scope: 'settings', fields: [
      { key: 'chat.floorFoldAt', value: 1 },
      { key: 'chat.floorTail', value: 1 },
    ] }] };
    offsets.length = 0;
  `);
  await run("hlJumpToMessage(HL.topic, 'msg_9', { off: -31.5 })");
  assert.equal(run('HL.topic.openFloors.has("msg_4")'), false);
  assert.equal(run('JSON.stringify(offsets)'), '[["msg_9",-31.5]]');

  // When the floor head was deleted and replies are folded, automatic restore lands on the deleted-head summary row.
  run(`
    HLP.config = { groups: [{ scope: 'settings', fields: [
      { key: 'chat.floorFoldAt', value: 1 },
      { key: 'chat.floorTail', value: 0 },
    ] }] };
    HL.topic.messages = [historyMessage(9, { thread: 'msg_4', threadDeleted: true }), historyMessage(100)];
    offsets.length = 0;
  `);
  await run("hlJumpToMessage(HL.topic, 'msg_9', { off: -20 })");
  assert.equal(run('HL.topic.openFloors.has("msg_4")'), false);
  assert.equal(run('JSON.stringify(offsets)'), '[["deleted-head:msg_4",0]]');

  // An explicit message jump (no off) still expands the folded floor and claims the message address.
  run(`
    HL.topic.messages = [historyMessage(4), historyMessage(9, { thread: 'msg_4' }), historyMessage(100)];
    offsets.length = 0;
  `);
  await run("hlJumpToMessage(HL.topic, 'msg_9')");
  assert.equal(run('HL.topic.openFloors.has("msg_4")'), true);
  assert.equal(run('JSON.stringify(offsets)'), '[["msg_9",null]]');
  assert.equal(run('HL.topic.addressMid'), 'msg_9');
  assert.equal(state()[1], '#chat-top_here/msg_9');
});

test('returning or reloading after scrolling inside an expanded floor re-folds the floor and lands on its head', async () => {
  const { run } = messageNavigation();
  run(`
    const restored = [];
    const el = { clientHeight: 600, isConnected: true };
    streamRoot = () => el;
    streamScrollTo = () => {};
    let currentAnchor = { mid: 'msg_4', off: -16 };
    streamReadingPosition = () => currentAnchor;
    scrollToMessage = (mid, done, tries, opts) => {
      restored.push([HL.topic.id, mid, opts?.off ?? null]);
      done(true);
    };
    const replies = [1, 2, 3, 4, 5, 6, 7].map(i => historyMessage(i + 1, { thread: 'msg_1', replyTo: 'msg_1' }));
    const floorMessages = [historyMessage(1), ...replies];
    const openPlain = (id, messages) => {
      const next = channel(id, messages);
      next.closedFloors = new Set();
      next.foldSeq = messages.reduce((n, m) => Math.max(n, m.seq || 0), 0);
      HL.topic = next;
      S.thread = id;
      RENDER_BEFORE.forEach(fn => fn());
      render();
    };
    openPlain('top_here', floorMessages);
  `);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const folded = ['msg_1', 'floor:omit:msg_1:0', 'msg_7', 'msg_8'];
  assert.deepEqual(JSON.parse(run('JSON.stringify(VM.hlStream().items.map(i => i.mid))')), folded);

  // Expand floor, scroll to reply #3 (msg_4), switch away to another topic and return.
  run("A.hlFloorToggle({ mid: 'msg_1' }); currentAnchor = { mid: 'msg_4', off: -16 };");
  assert.equal(run('VM.hlStream().items.length'), 8);
  run("openPlain('top_other', [historyMessage(10)]);");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(JSON.parse(run("JSON.stringify(store.get('reading-message:top_here', null))")), { mid: 'msg_4', off: -16 });
  run("restored.length = 0; openPlain('top_here', floorMessages);");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(run('HL.topic.openFloors.size'), 0, 'returning from another topic keeps the floor folded');
  assert.deepEqual(JSON.parse(run('JSON.stringify(VM.hlStream().items.map(i => i.mid))')), folded);
  assert.deepEqual(JSON.parse(run('JSON.stringify(restored)')), [['top_here', 'msg_1', 0]]);

  // Simulate reload when persisted reading anchor points to reply #5 (msg_6).
  run("store.set('reading-message:top_here', { mid: 'msg_6', off: -24 }); HL_READING_STREAM = null; restored.length = 0; openPlain('top_here', floorMessages);");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(run('HL.topic.openFloors.size'), 0, 'reloading on a plain topic URL keeps the floor folded');
  assert.deepEqual(JSON.parse(run('JSON.stringify(VM.hlStream().items.map(i => i.mid))')), folded);
  assert.deepEqual(JSON.parse(run('JSON.stringify(restored)')), [['top_here', 'msg_1', 0]]);
});

test('an explicit jump supersedes a pending automatic reading restore in the same conversation', async () => {
  const { run, state } = messageNavigation();
  run(`
    HL.topic = channel('top_here', [historyMessage(100)]);
    let releaseLocate, restoreSignal;
    hlFetch = (_, path, body, signal) => {
      if (!path.endsWith('/msg_8/locate')) throw new Error('Unexpected request: ' + path);
      restoreSignal = signal;
      return new Promise(resolve => { releaseLocate = resolve; });
    };
    const restore = hlJumpToMessage(HL.topic, 'msg_8', { off: 40 });
    A.msgJump({ mid: 'msg_100' });
  `);
  assert.equal(run('restoreSignal.aborted'), true);
  run("releaseLocate({ status: 'ok', id: 'msg_8', seq: 8 });");
  await run('restore');
  assert.equal(run('scrolled.length'), 1);
  assert.equal(run('scrolled[0][1]'), 'msg_100');
  assert.equal(state()[1], '#chat-top_here/msg_100');
});

test('a delayed message range cannot take over after a new cross-topic message jump', async () => {
  const { run, state } = messageNavigation();
  run(`
    let releaseRange, oldSignal;
    const old = HL.topic;
    old.messages = [historyMessage(300)]; old.before = 300;
    hlFetch = async (_, path, body, signal) => {
      if (path.endsWith('/locate')) return { status: 'ok', id: 'msg_2', seq: 2, thread: null, threadSeq: null };
      if (path.includes('from=')) {
        oldSignal = signal;
        return new Promise(resolve => { releaseRange = resolve; });
      }
      if (path.endsWith('/messages?view=floors&summary=true')) return [historyMessage(5)];
      if (path.endsWith('/state')) return { unread: [], live: [] };
      if (path.endsWith('/draft')) return { text: '' };
      return [];
    };
    const stale = A.msgJump({ mid: 'msg_2' });
  `);
  await run('Promise.resolve()');
  assert.equal(run('typeof releaseRange'), 'function');
  run("A.msgJump({ t: 'top_other', mid: 'msg_5' });");
  assert.equal(run('oldSignal.aborted'), true);
  await run('HL_TOPIC_OPEN.promise');
  run('releaseRange([historyMessage(2)]);');
  await run('stale');
  assert.deepEqual(state(), ['workspace', '#chat-top_other/msg_5', ['chat']]);
  assert.equal(run('scrolled.length'), 1);
  assert.equal(run('JSON.stringify(scrolled[0].slice(0, 2))'), '["top_other","msg_5"]');
  assert.equal(run('JSON.stringify(old.messages.map(m => m.seq))'), '[300]');
  assert.equal(run('hints.length'), 0);
});

test('leaving the conversation cancels a pending location and its scroll', async () => {
  const { run, state } = messageNavigation();
  run(`
    let release, signal;
    hlFetch = (_, path, body, s) => path.endsWith('&detail=true') ? Promise.resolve([]) : new Promise(resolve => { release = resolve; signal = s; });
    const fromChat = A.msgJump({ mid: 'msg_1' });
    A['plugin:inbox/go']({ a: 'system' });
  `);
  run("release({ status: 'deleted' });");
  await run('fromChat');
  assert.equal(run('signal.aborted'), true);
  assert.equal(run('hints.length + scrolled.length'), 0);
  assert.deepEqual(state(), ['settings', '#system', ['system']]);
});

test('a second landed emphasis replaces the first without being cleared by the first timer', () => {
  const { run } = consoleNav();
  const res = run(`(() => {
    const timers = new Map(); let nextId = 1;
    setTimeout = (fn) => { const id = nextId++; timers.set(id, fn); return id; };
    clearTimeout = (id) => { timers.delete(id); };
    MS_CACHE['--dur-emph'] = 1400;
    const makeEl = () => {
      const cls = new Set();
      return {
        offsetWidth: 0,
        parentElement: null,
        classList: { add: c => cls.add(c), remove: c => cls.delete(c), has: c => cls.has(c) },
      };
    };
    const a = makeEl(), b = makeEl();
    document.querySelectorAll = (sel) => sel === '.emph' ? [a, b].filter(x => x.classList.has('emph')) : [];
    land(a, 'msg_1', 'emph');
    const firstTimers = Array.from(timers.keys());
    land(b, 'msg_2', 'emph');
    const afterSecond = [a.classList.has('emph'), b.classList.has('emph'), landed('msg_1'), landed('msg_2'), firstTimers.every(id => !timers.has(id))];
    const active = Array.from(timers.values());
    active.forEach(fn => fn());
    const afterExpire = [a.classList.has('emph'), b.classList.has('emph'), landed('msg_2')];
    return JSON.stringify({ afterSecond, afterExpire });
  })()`);
  assert.deepEqual(JSON.parse(res), {
    afterSecond: [false, true, false, true, true],
    afterExpire: [false, false, false],
  });
});

test('topic tree fold state persists across reloads via store and restores on load', () => {
  const nav = topicNav();
  nav.load('pdl/library/rows.js');
  nav.run(`
    const mem = new Map();
    localStorage.getItem = k => mem.has(k) ? mem.get(k) : null;
    localStorage.setItem = (k, v) => mem.set(k, String(v));
    onTreeFold('hl-tree', hlTopicFoldsSave);
    addTopic('root');
    addTopic('child', { parentId: 'root' });
    addTopic('leaf', { parentId: 'child' });
    A.hlTopicFoldAll({ v: 'expand' }); hlNavFollow();
  `);
  assert.deepEqual(nav.value('Object.keys(hlTopicFoldsLoad()).sort()'), ['root', 'root/child']);
  nav.run(`
    foldTree({ l: 'hl-tree', p: 'root/child' }, null);
  `);
  assert.deepEqual(nav.value('Object.keys(hlTopicFoldsLoad()).sort()'), ['root']);
  nav.run(`A.hlTopicFoldAll({ v: 'collapse' });`);
  assert.deepEqual(nav.value('Object.keys(hlTopicFoldsLoad())'), []);
  nav.run(`hlRevealTopic('leaf');`);
  assert.deepEqual(nav.value('Object.keys(hlTopicFoldsLoad()).sort()'), ['root', 'root/child']);
});

test('collapsing a topic forgets every open path beneath it, and a moved branch starts closed', () => {
  const prefs = new Map<string, string>();
  // rows.js loads before the console app, as in index.html, so the real fold callback is registered.
  const nav = topicNav(prefs, ['pdl/library/rows.js']);
  nav.run(`
    addTopic('root'); addTopic('child', { parentId: 'root' }); addTopic('leaf', { parentId: 'child' });
    addTopic('other'); addTopic('moved', { parentId: 'other' }); addTopic('deep', { parentId: 'moved' });
    globalThis.openFolds = () => Object.keys(hlTopicFolds()).filter(k => hlTopicFolds()[k]).sort();
    A.hlTopicFoldAll({ v: 'expand' }); hlNavFollow();
  `);
  const saved = () => Object.keys(JSON.parse(prefs.get('pdl:topicFolds') ?? '{}')).sort();
  assert.deepEqual(nav.value('openFolds()'), ['other', 'other/moved', 'root', 'root/child']);
  nav.run(`foldTree({ l: 'hl-tree', p: 'root' }, null);`);
  assert.deepEqual(nav.value('openFolds()'), ['other', 'other/moved'], 'memory forgets the collapsed branch');
  assert.deepEqual(saved(), ['other', 'other/moved'], 'storage forgets the collapsed branch');
  nav.run(`foldTree({ l: 'hl-tree', p: 'root' }, null);`);
  assert.deepEqual(nav.value('openFolds()'), ['other', 'other/moved', 'root'], 'reopening starts from the first level');
  assert.equal(nav.value("treeFoldIsOpen('hl-tree', hlTopicKey('child'))"), false);

  // Moving an open branch gives it new paths that were never opened.
  nav.run(`foldTree({ l: 'hl-tree', p: 'root' }, null); hlRememberTopic(Object.assign({}, hlTopic('moved'), { parentId: 'root' }));`);
  assert.equal(nav.value("hlTopicKey('moved')"), 'root/moved');
  nav.run(`foldTree({ l: 'hl-tree', p: 'root' }, null);`);
  assert.equal(nav.value("treeFoldIsOpen('hl-tree', hlTopicKey('moved'))"), false, 'the moved branch is closed under its new parent');
  // What was remembered under its old path goes when that parent is collapsed.
  nav.run(`foldTree({ l: 'hl-tree', p: 'other' }, null);`);
  assert.deepEqual(nav.value('openFolds()'), ['root']);
});

test('a row action stays above its fading status when fully revealed', () => {
  const nav = consoleNav();
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/rows.js');
  const html = nav.run(`lrow({ layout: 'tree', title: 'Topic', aside: ['Just now'],
    acts: [{ label: 'More', icon: 'more', act: 'menu' }] })`) as string;
  assert.match(html, /class="lr-aside-d swap-d".*class="lr-acts swap".*data-act="menu"/);
  assert.match(read('pdl/library/css/rows.css'), /\.lr-aside\s*>\s*\.lr-acts\.swap\s*\{[^}]*z-index:\s*0\s*;/);
});

test('chat header keeps search and the trajectory keeps every turn', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/identity.js', 'pdl/library/rows.js', 'pdl/library/label-search.js');
  nav.run(`
    HL.owner = { id: 'owner', name: '我', handle: 'me', kind: 'person' };
    HL.members = [
      { id: 'agy', name: 'Gemini', handle: 'agy', enabled: true, kind: 'agent' },
      { id: 'codex', name: 'Codex', handle: 'codex', enabled: true, kind: 'agent' },
      { id: 'devin', name: 'Devin', handle: 'devin', enabled: false, kind: 'agent' },
    ];
    fixtureTopics([{ id: 'top_1', title: '测试主题', archivedAt: null, pinned: false, tags: [] }]);
    HL.topic = {
      id: 'top_1',
      messages: [
        { id: 'm1', seq: 1, createdAt: 1, from: { kind: 'member', id: 'owner' }, content: '请检查搜索逻辑', parts: [], thread: null },
        { id: 'm2', seq: 2, createdAt: 2, from: { kind: 'member', id: 'agy' }, to: ['owner'], content: '我来排查搜索与轨迹过滤', parts: [{ type: 'text', text: '我来排查搜索与轨迹过滤' }], read: ['m1'], thread: null },
        { id: 'm3', seq: 3, createdAt: 3, from: { kind: 'member', id: 'codex' }, content: '@me 已修复侧栏折叠持久化', parts: [{ type: 'text', text: '已修复侧栏折叠持久化' }], read: ['m1'], thread: null },
      ],
      live: {}, turns: {
        t2: { id: 't2', replyId: 'm2', memberId: 'agy', startedAt: 2, endedAt: 3, inputText: '请检查搜索逻辑' },
        t3: { id: 't3', replyId: 'm3', memberId: 'codex', startedAt: 3, endedAt: 4, inputText: '侧栏折叠' },
      },
      unread: [], attach: [], text: '', openFloors: new Set(), expandedRetries: new Set(),
      participants: [
        { memberId: 'agy', enabled: true, eligible: true, adopted: false, state: 'ended', sessionId: 's1', turnCount: 1, unreadCount: 0, usage: null },
        { memberId: 'codex', enabled: true, eligible: true, adopted: false, state: 'sealed', sessionId: null, turnCount: 1, unreadCount: 0, usage: null },
        { memberId: 'devin', enabled: false, eligible: true, adopted: false, state: 'ended', sessionId: null, turnCount: 0, unreadCount: 0, usage: null },
      ],
    };
    A.hlChatSearchToggle();
  `);
  const header = (pdl.views['topic.header'].blocks.find((b: { variant?: string }) => b.variant === 'head') as { items: Array<Record<string, any>> }).items;
  assert.equal(header.some((i) => i.who), false, 'the avatar stack is gone');
  assert.ok(header.some((i) => i.act === 'hlChatSearchToggle'), 'the search sits in the header row');
  assert.ok(header.some((i) => i.type === 'more'), 'and is aligned with the more menu');
  assert.ok(header.some((i) => i.act === 'hlNavShow' && i.when === '$.navHidden'), 'the hidden column opens from the header');
  assert.equal((pdl.views['view.stream'].blocks[0] as { head?: unknown }).head, undefined, 'the conversation has no header row of its own');
  assert.equal(pdl.views['ws.run'].blocks.some((b: { text?: string }) => b.text === '参与成员'), false);

  assert.equal(nav.run("labelSearchValue('chat').conds[0].id"), 'topic', 'the search starts on the current topic');
  assert.deepEqual(JSON.parse(nav.run("JSON.stringify(VM.hlSearch().searchBar.labelSearch.scopes)")), ['topic', 'subtree', 'all'], 'the finder offers subtopics, not parents');
  nav.run("A.labelSearchPick({ key: 'chat', type: 'scope', id: 'subtree' }); labelSearchValue('chat').q = 'needle'");
  assert.equal(nav.run("labelSearchScopeLabel('subtree')"), '当前主题及子主题');
  assert.equal(nav.run('hlChatFindKey()'), 'topicId=top_1&scope=subtree&q=needle');
  nav.run("A.labelSearchPick({ key: 'chat', type: 'scope', id: 'topic' }); labelSearchValue('chat').q = ''");
  assert.ok(nav.run("VM.hlSearch().searchBar.labelSearch.types[0].values.some(v => v.id === 'agy')"), 'members are condition values');
  const shown = () => JSON.parse(nav.run('JSON.stringify(VM.hlChat().items.map(m => m.mid))'));
  nav.run(`A.labelSearchPick({ key: 'chat', type: 'member', id: 'agy' })`);
  assert.equal(nav.run("hlChatLabelCond('member')"), 'agy');
  assert.deepEqual(shown(), ['m1', 'm2', 'm3'], 'a member condition never breaks a floor apart');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(VM.hlChat().traj.map(g => g.mid))')), ['m2', 'm3'], 'the trajectory keeps every turn');
  nav.run(`A.labelSearchRemove({ key: 'chat', type: 'member' }); A.labelSearchPick({ key: 'chat', type: 'scope', id: 'all' })`);
  assert.equal(nav.run("hlChatSearchScope()"), 'all');
  assert.deepEqual(shown(), ['m1', 'm2', 'm3']);
  nav.run('A.hlChatSearchClose()');
});

test('the generic label search starts on the current topic and adds, switches and removes conditions', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/identity.js', 'pdl/library/page.js', 'pdl/library/rows.js', 'pdl/library/overlays.js');
  const props = `{ key: 'ls', placeholder: 'Find', types: [{ id: 'status', label: '状态', icon: 'meta', values: [{ id: 'open', label: 'Open' }] }] }`;
  const html = () => nav.run(`PDL_COMPONENTS.labelSearch(${props})`) as string;
  const menu = () => nav.run("labelSearchValue('ls').menu()") as string;
  assert.match(html(), /当前主题/);
  assert.doesNotMatch(html(), /label-search-menu|data-i="plus"/);
  assert.equal(pdl.popups.labelSearch.at, 'trigger');
  assert.equal(pdl.popups.labelSearch.drag, false);
  assert.deepEqual(JSON.parse(nav.run("JSON.stringify(labelSearchValue('ls').conds)")), [{ type: 'scope', id: 'topic' }]);
  assert.match(menu(), /范围/);
  assert.match(menu(), /状态/);
  nav.run("A.labelSearchType({ key: 'ls', type: 'status' })");
  assert.match(menu(), /Open/);
  nav.run("A.labelSearchPick({ key: 'ls', type: 'status', id: 'open' })");
  assert.deepEqual(JSON.parse(nav.run("JSON.stringify(labelSearchValue('ls').conds)")), [{ type: 'scope', id: 'topic' }, { type: 'status', id: 'open' }]);
  assert.match(html(), /Open/);
  nav.run("A.labelSearchRemove({ key: 'ls', type: 'scope' })");
  assert.deepEqual(JSON.parse(nav.run("JSON.stringify(labelSearchValue('ls').conds)")), [{ type: 'status', id: 'open' }]);
  nav.run("A.labelSearchPick({ key: 'ls', type: 'scope', id: 'lineage' }); A.labelSearchPick({ key: 'ls', type: 'scope', id: 'all' })");
  assert.deepEqual(JSON.parse(nav.run("JSON.stringify(labelSearchValue('ls').conds)")), [{ type: 'status', id: 'open' }], 'removing the scope searches every topic');
  nav.run("labelSearchClear('ls')");
});

test('the generic label search holds several values of one type, dates and a change callback', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/identity.js', 'pdl/library/rows.js', 'pdl/library/label-search.js');
  nav.run('A.changed = function () { globalThis.__changed = (globalThis.__changed || 0) + 1; };');
  const props = `{ key: 'ls2', placeholder: 'Find', scope: false, change: 'changed', types: [
    { id: 'kind', label: '类型', icon: 'tag', multiple: true, values: [{ id: 'note', label: 'Note' }, { id: 'file', label: 'File' }] },
    { id: 'since', label: '时间', icon: 'clock', date: true, values: [{ id: 'today', label: 'Today', days: 0 }] } ] }`;
  nav.run(`PDL_COMPONENTS.labelSearch(${props})`);
  nav.run("A.labelSearchPick({ key: 'ls2', type: 'kind', id: 'note', multi: '1' })");
  nav.run("A.labelSearchPick({ key: 'ls2', type: 'kind', id: 'file', multi: '1' })");
  assert.deepEqual(JSON.parse(nav.run("JSON.stringify(labelSearchValue('ls2').conds)")),
    [{ type: 'kind', id: 'note' }, { type: 'kind', id: 'file' }], 'one type keeps several values');
  nav.run("A.labelSearchRemove({ key: 'ls2', type: 'kind', id: 'note' })");
  assert.deepEqual(JSON.parse(nav.run("JSON.stringify(labelSearchValue('ls2').conds)")), [{ type: 'kind', id: 'file' }],
    'removing a chip takes only that value');
  const today = nav.run('labelSearchDaysAgo(0)');
  nav.run(`A.labelSearchPick({ key: 'ls2', type: 'since', id: 'today', since: '${today}' })`);
  assert.deepEqual(JSON.parse(nav.run("JSON.stringify(labelSearchValue('ls2').conds.at(-1))")), { type: 'since', id: 'today', since: today });
  nav.run("INPUTS.hlLabelSearchDate({ target: { value: '2026-11-01', dataset: { key: 'ls2', type: 'since' } } })");
  assert.deepEqual(JSON.parse(nav.run("JSON.stringify(labelSearchValue('ls2').conds.at(-1))")),
    { type: 'since', id: '2026-11-01', since: '2026-11-01' }, 'a picked date replaces the preset');
  assert.equal(nav.run('globalThis.__changed'), 5, 'picking and removing conditions tells the owner');
  nav.run("labelSearchClear('ls2')");
});

test('signal tabs keep independent label searches and reuse the inbox read as conditions change', () => {
  const nav = consoleNav(true);
  const fragment = JSON.parse(readPlugin('signals/console/pdl.json'));
  const factory = readPlugin('signals/console/view.mjs').replace('export default ', '');
  assert.ok(fragment.views['signals.inbox'].blocks.some((b: { use?: string; props?: string }) => b.use === 'labelSearch' && b.props === '$.search'));
  nav.run(`
    render = () => {};
    fixtureTopics([{ id: 'top_signals', title: 'Signals' }, { id: 'top_parent', title: 'Parent' }]);
    HL.topic = fixtureTopicAt(0);
    PDL_PLUGIN_REQ.signals = ${JSON.stringify(fragment.requests)};
    const workbench = (${factory})({
      t: key => key, key: action => 'plugin:signals/' + action,
      topic: () => HL.topic, members: () => HL.members || [],
      pluginState: id => (S.plug.signals ||= Object.create(null))[id] ||= Object.create(null),
      topicViewSpec: hlTopicViewSpec,
      search: { value: labelSearchValue, clear: labelSearchClear, pick: A.labelSearchPick },
      pluginData: spec => VM.plugin('signals', spec),
      pluginEnabled: plugOn,
      render: () => render(true),
    }).models.workbench;
    const itemsKey = workbench().search.key;
    const inboxRead = [...PLUG_CACHE.values()][0];
    inboxRead.value = {
      items: [{ id: 'item_1', itemTopicId: 'top_parent', itemTopicTitle: 'Parent', title: 'Review', at: Date.now() }],
      sources: [], detail: [], sourceOptions: [{ id: 'src_1', name: 'Review feed', topicId: 'top_parent', topicTitle: 'Parent' }],
    };
  `);
  const query = () => JSON.parse(nav.run('JSON.stringify(inboxRead.query)'));
  assert.deepEqual(query(), { topicId: 'top_signals', scope: 'topic', filter: 'all', q: '' });
  nav.run(`
    A.labelSearchRemove({ key: itemsKey, type: 'scope' });
    A.labelSearchPick({ key: itemsKey, type: 'source', id: 'src_1' });
    A.labelSearchPick({ key: itemsKey, type: 'state', id: 'marked' });
    labelSearchValue(itemsKey).q = ' review ';
  `);
  assert.equal(nav.run('workbench().groups[0].items[0].topicLabel'), 'Parent');
  assert.equal(nav.run('workbench().search.types[0].values[0].sub'), 'Parent');
  assert.deepEqual(query(), { topicId: 'top_signals', scope: 'all', filter: 'marked', source: 'src_1', q: 'review' });
  assert.equal(nav.run('PLUG_CACHE.size'), 1);

  nav.run("S.plug.signals.top_signals.tab = 'sources'");
  assert.equal(nav.run('workbench().search.types.length'), 0);
  assert.notEqual(nav.run('workbench().search.key'), nav.run('itemsKey'));
  assert.deepEqual(query(), { topicId: 'top_signals', scope: 'topic', filter: 'all', q: '', manage: true });
  nav.run("S.plug.signals.top_signals.tab = 'items'; workbench()");
  assert.deepEqual(query(), { topicId: 'top_signals', scope: 'all', filter: 'marked', source: 'src_1', q: 'review' });
  assert.equal(nav.run('PLUG_CACHE.size'), 1);

  nav.run(`
    HL.topic = { id: 'top_inbox', title: '信号', view: { main: 'signals.inbox', args: { defaultScope: 'all' } } };
    fixtureTopicAdd(HL.topic);
    const inbox = workbench();
    const globalRead = [...PLUG_CACHE.values()].at(-1);
  `);
  assert.equal(nav.run('inbox.allTopics'), true);
  assert.equal(nav.run('labelSearchValue(inbox.search.key).conds.length'), 0);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalRead.query)')), { topicId: 'top_inbox', scope: 'all', filter: 'all', q: '' });
  nav.run("S.plug.signals.top_inbox.tab = 'sources'; workbench()");
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalRead.query)')), { topicId: 'top_inbox', scope: 'all', filter: 'all', q: '', manage: true });
});

test('plugin reads without their own invalidation list also refresh on appended messages', async () => {
  const nav = consoleNav();
  nav.run(`
    HL.topic = { id: 'top_here' };
    PDL_PLUGIN_REQ.board = { tasks: { path: 'tasks' } };
    let version = 0;
    const requests = [];
    hlFetch = async (_method, path) => { requests.push(path); return { version }; };
    const model = () => VM.plugin('board', { board: 'tasks' }, {}).board;
    model();
    __paintPlugins();
  `);
  await nav.run('new Promise(resolve => setTimeout(resolve, 20))');
  const state = () => JSON.parse(nav.run(`JSON.stringify({
    events: [...PLUG_CACHE.values()][0].events,
    requests: requests.length,
    dirty: [...PLUG_CACHE.values()][0].dirty,
  })`));
  assert.deepEqual(state(), { events: ['topic.updated', 'message.appended'], requests: 1, dirty: false });
  nav.run("plugInvalidate('message.appended', { message: { topicId: 'top_other', id: 'm1' } })");
  assert.equal(state().dirty, false, 'another topic\'s message does not invalidate this read');
  nav.run("plugInvalidate('message.appended', { message: { topicId: 'top_here', id: 'm2' } })");
  assert.equal(state().dirty, true);
  nav.run('version = 1; __paintPlugins()');
  await nav.run('new Promise(resolve => setTimeout(resolve, 20))');
  assert.deepEqual(state(), { events: ['topic.updated', 'message.appended'], requests: 2, dirty: false });
});

test('the file tree carries no refresh button, roots caption or empty hint', () => {
  const text = JSON.stringify(worksPdl.views['ws.files']);
  assert.doesNotMatch(text, /hlFilesRefresh/);
  assert.doesNotMatch(text, /rootsLabel/);
  assert.doesNotMatch(text, /hl\.files\.pick/);
});

test('the rendered project tree exposes the actions granted to each row', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/page.js',
    'pdl/library/identity.js', 'pdl/library/blocks.js', 'pdl/library/rows.js');
  nav.run(`
    hlFetch = async () => [];
    render = () => {};
  `);
  mountConsolePlugin(nav, 'works');
  nav.run(`
    const files = PDL_VIEWS['ws.files'].blocks.find(b => b.type === 'panes').panes[0].blocks[0];
    const ops = node => {
      const vm = { tree: { '': [{ path: '0:artifacts/sample', name: 'sample', hasActions: true, ...node }] } };
      const html = PDL_BLOCKS.tree(files, vm, vm);
      const key = html.match(/data-menu="([^"]+)"/)[1];
      return JSON.stringify(menuItems(key).map(item => item.data.op));
    };
  `);
  assert.equal(nav.run('ops({ dir: true, canEdit: true, canMkdir: true, revealLabel: "在访达中打开" })'), '["copy","reveal","rename","mkdir","remove"]');
  assert.equal(nav.run('ops({ canEdit: true, revealLabel: "在访达中显示" })'), '["copy","reveal","rename","remove"]');
  assert.equal(nav.run('ops({ dir: true, canMkdir: true, revealLabel: "在访达中打开" })'), '["copy","reveal","mkdir"]');
  assert.equal(nav.run('ops({ revealLabel: "在访达中显示" })'), '["copy","reveal"]');
});

test('file tree rows expose platform-appropriate reveal labels and post to /reveal for roots, folders and files', async () => {
  const nav = consoleNav(true);
  nav.run(`
    const topic = { id: 'top_rev', title: 't', archivedAt: null, view: null };
    fixtureTopics([topic]);
    HL.topic = { id: topic.id, text: '' };
    globalThis.__reveals = [];
    hlFetch = async (method, url, body) => {
      if (method === 'POST' && url === '/api/topics/top_rev/reveal') {
        globalThis.__reveals.push(body);
        return {};
      }
      if (url.endsWith('/roots')) {
        return [
          { root: '0', name: '主题目录', dir: '/topics/top_rev' },
          { root: 'ref_proj', name: '/proj', dir: '/proj' },
        ];
      }
      if (url.includes('/files?')) {
        const q = new URLSearchParams(url.slice(url.indexOf('?') + 1));
        if (q.get('root') === '0' && q.get('dir') === '') {
          return [
            { name: 'tmp', path: 'tmp', fullPath: '/topics/top_rev/tmp', dir: true },
            { name: 'summary.md', path: 'summary.md', fullPath: '/topics/top_rev/summary.md', dir: false, size: 12 },
          ];
        }
        return [];
      }
      return [];
    };
    render = () => {};
  `);
  mountConsolePlugin(nav, 'works');
  nav.run("foldTreeEnsure('hl-files')['0:'] = true; VM['plugin:works/hlFiles']();");
  await flushConsolePromises();

  const macModel = JSON.parse(nav.run("JSON.stringify(VM['plugin:works/hlFiles']().tree)") as string) as Record<string, Array<{ path: string; revealLabel: string }>>;
  assert.equal(macModel[''].find((r) => r.path === '0:')?.revealLabel, '在访达中打开');
  assert.equal(macModel[''].find((r) => r.path === 'ref_proj:')?.revealLabel, '在访达中打开');
  assert.equal(macModel['0:'].find((r) => r.path === '0:tmp')?.revealLabel, '在访达中打开');
  assert.equal(macModel['0:'].find((r) => r.path === '0:summary.md')?.revealLabel, '在访达中显示');

  await nav.run("A['plugin:works/hlFileTreeAction']({ op: 'reveal', k: '0:' })");
  await nav.run("A['plugin:works/hlFileTreeAction']({ op: 'reveal', k: 'ref_proj:' })");
  await nav.run("A['plugin:works/hlFileTreeAction']({ op: 'reveal', k: '0:tmp' })");
  await nav.run("A['plugin:works/hlFileTreeAction']({ op: 'reveal', k: '0:summary.md' })");
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalThis.__reveals)') as string), [
    { root: '0', path: '' },
    { root: 'ref_proj', path: '' },
    { root: '0', path: 'tmp' },
    { root: '0', path: 'summary.md' },
  ]);

  // Non-Mac platforms use generic file manager wording for both folders and files.
  nav.run("navigator.platform = 'Win32';");
  const winModel = JSON.parse(nav.run("JSON.stringify(VM['plugin:works/hlFiles']().tree)") as string) as Record<string, Array<{ path: string; revealLabel: string }>>;
  assert.equal(winModel['0:'].find((r) => r.path === '0:tmp')?.revealLabel, '在文件系统中打开');
  assert.equal(winModel['0:'].find((r) => r.path === '0:summary.md')?.revealLabel, '在文件系统中打开');
});

test('the finder rejects old responses, pages results and keeps them during fixed-address navigation', async () => {
  const { run, load, state } = messageNavigation();
  load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/identity.js', 'pdl/library/page.js', 'pdl/library/blocks.js', 'pdl/library/rows.js', 'pdl/library/overlays.js', 'pdl/library/shell.js');
  assert.equal(pdl.popups['hl.search'].view, 'hl.search');
  assert.equal(pdl.popups['hl.search'].drag, true);
  assert.equal(pdl.views['page.topic'].blocks.some((b: { id?: string }) => b.id === 'hl.search'), false);
  run(`
    Object.assign(PDL_POPUPS, pdl.popups);
    const first = historyMessage(1, { content: 'Original context' });
    const second = historyMessage(2, { content: 'Another context' });
    pdlReads('who', { member: id => hlWho(hlIdentity(id)) });
    HL.topic = channel('top_here', [first]);
    HL.topic.participants = [];
    const reads = [];
    const hit = (message, topicId) => ({ ...message, topicId, excerpt: { before: '<tag> ', match: 'needle', after: ' text' } });
    const firstHit = hit(first, 'top_here'), secondHit = hit(second, 'top_other');
    hlFetch = async (_, path, body, signal) => {
      if (path.startsWith('/api/messages/search?')) {
        const params = Object.fromEntries(new URLSearchParams(path.slice(path.indexOf('?') + 1)));
        return new Promise(resolve => reads.push({ params, signal, resolve }));
      }
      if (path.endsWith('/messages?view=floors&summary=true')) return path.includes('top_other') ? [second] : [first];
      if (path.endsWith('/state')) return { unread: [], live: [] };
      if (path.endsWith('/draft')) return { text: '草稿' };
      return [];
    };
    const startRead = () => { clearTimeout(HL_CHAT_FIND.timer); return hlChatFindRead(HL_CHAT_FIND); };
    const searchHtml = () => {
      const model = VM.hlSearch();
      return pvBlocks(pdl.views['hl.search'].blocks, model, model);
    };
    A.hlChatSearchToggle();
    INPUTS.hlLabelSearch({ target: { dataset: { key: 'chat' }, value: 'old' } });
    const old = startRead();
  `);
  assert.equal(run('reads[0].params.topicId'), 'top_here');
  assert.match(run('searchHtml()'), /label-search/);
  assert.match(run('searchHtml()'), /class="float-head" data-pop-handle/);
  assert.match(run('searchHtml()'), /当前主题/);
  run(`
    INPUTS.hlLabelSearch({ target: { dataset: { key: 'chat' }, value: 'needle' } });
    A.labelSearchPick({ key: 'chat', type: 'scope', id: 'all' });
    const latest = startRead();
    reads[1].resolve({ hits: [firstHit, secondHit], more: true });
  `);
  await run('latest');
  assert.equal(run('reads[0].signal.aborted'), true);
  assert.equal(run('reads[1].params.topicId'), undefined);
  run('reads[0].resolve({ hits: [], more: false })');
  await run('old');
  assert.match(run('searchHtml()'), /&lt;tag&gt; <mark>needle<\/mark> text/);
  assert.match(run('searchHtml()'), /top_other/);

  run('A.hlChatFindMore()');
  assert.equal(run('reads[2].params.beforeAt'), '2');
  assert.equal(run('reads[2].params.beforeId'), 'msg_2');
  run('reads[2].resolve({ hits: [], more: false })');
  await run('Promise.resolve().then(() => Promise.resolve())');
  for (const [tid, mid] of [['top_other', 'msg_2'], ['top_here', 'msg_1']]) {
    run(`A.hlChatFindGo({ tid: '${tid}', mid: '${mid}' })`);
    await run('HL_TOPIC_OPEN.promise');
    assert.deepEqual(state(), ['workspace', `#chat-${tid}/${mid}`, ['chat']]);
    assert.equal(run('HL.topic.text'), '草稿');
    assert.equal(run('JSON.stringify([labelSearchValue("chat").q, hlChatSearchScope(), hlChatFindModel().hits.length, reads.length])'), '["needle","all",2,3]');
  }

  assert.equal(run('S.popOrder = ["hl.search"]; popEsc()'), true);
  assert.equal(run('VM.hlSearch()'), null);
  assert.equal(run('HL_CHAT_FIND'), null);
  assert.deepEqual(state(), ['workspace', '#chat-top_here/msg_1', ['chat']]);
  run('A.hlChatSearchToggle()');
  assert.equal(run('VM.hlSearch().searchBar.scope'), 'topic');
  run("A.labelSearchPick({ key: 'chat', type: 'scope', id: 'all' })");
  assert.equal(run('hlChatSearchScope()'), 'all');
  run("A.labelSearchPick({ key: 'chat', type: 'scope', id: 'topic' })");
  assert.equal(run('VM.hlSearch().searchBar.scope'), 'topic');
  run('A.hlChatSearchClose()');
  assert.equal(run('VM.hlSearch()'), null);
});

test('current conversation finder adds a visible streaming reply and keeps one hit when it settles', async () => {
  const { run, load, state } = messageNavigation();
  load('pdl/library/label-search.js');
  run(`
    HL.members = [{ id: 'bluejay', name: 'Harbor Verifier', handle: 'bluejay' }];
    HL.topic.participants = [];
    const reads = [];
    const pending = {
      messageId: 'msg_live', memberId: 'bluejay', startedAt: 10, read: [],
      parts: [{ type: 'thinking', text: 'running needle' }, { type: 'text', text: 'A visible reply' }]
    };
    const saved = historyMessage(10, {
      id: pending.messageId, topicId: 'top_here', from: { kind: 'member', id: 'bluejay' }, content: 'A running needle', to: []
    });
    const old = {
      id: 'msg_old', topicId: 'top_here', createdAt: 1, from: saved.from,
      excerpt: { before: '', match: 'running needle', after: '' }
    };
    hlFetch = async (_, path) => {
      const params = Object.fromEntries(new URLSearchParams(path.slice(path.indexOf('?') + 1)));
      reads.push(params);
      if (params.beforeId) return { hits: [], more: false };
      return { hits: [old], more: true };
    };
    const find = () => { clearTimeout(HL_CHAT_FIND.timer); return hlChatFindRead(HL_CHAT_FIND); };
    const ids = () => hlChatFindModel().hits.map(hit => hit.id).join(',');
    HL.topic.live[pending.messageId] = pending;
    A.hlChatSearchToggle();
    INPUTS.hlLabelSearch({ target: { dataset: { key: 'chat' }, value: 'running needle' } });
  `);
  await run('find()');
  assert.equal(run('ids()'), 'msg_old');
  run(`pending.parts[1].text = 'A running needle';`);
  assert.equal(run('ids()'), 'msg_live,msg_old');
  assert.equal(run('hlChatFindModel().hits[0].excerpt.match'), 'running needle');
  await run(`A.hlChatFindGo({ tid: 'top_here', mid: 'msg_live' })`);
  assert.deepEqual(state(), ['workspace', '#chat-top_here/msg_live', ['chat']]);
  assert.equal(run('scrolled[0][1]'), 'msg_live');
  run(`
    hlChatFindSettled(saved);
    delete HL.topic.live[pending.messageId];
    HL.topic.messages.push(saved);
  `);
  assert.equal(run('ids()'), 'msg_live,msg_old');
  run('A.hlChatFindMore()');
  assert.equal(run('reads[1].beforeId'), 'msg_old');
  await run('Promise.resolve()');
  run(`HL_CHAT_FIND.hits.unshift({ ...hlChatFindModel().hits[0] });`);
  assert.equal(run('ids()'), 'msg_live,msg_old');
  run("A.labelSearchPick({ key: 'chat', type: 'scope', id: 'all' })");
  await run('find()');
  assert.equal(run('ids()'), 'msg_old');
});

test('conversation finder shows subtopic hits whose topic is not cached yet and opens them', async () => {
  const { run, load, state } = messageNavigation();
  load('pdl/library/label-search.js');
  run(`
    const reads = [], drawn = [];
    hlDrawSoon = () => drawn.push(1);
    const deep = { id: 'top_deep', title: '孙主题', parentId: 'top_here', archivedAt: null, pinned: false, tags: [] };
    hlFetch = async (method, path, body) => {
      if (path === '/api/topics/navigation') { reads.push(body); return { treeVersion: HL_NAV.treeVersion, items: [{ topic: deep, hasChildren: false }] }; }
      if (path.startsWith('/api/messages/search?')) {
        reads.push(Object.fromEntries(new URLSearchParams(path.slice(path.indexOf('?') + 1))));
        return { hits: [{ id: 'msg_deep', topicId: 'top_deep', createdAt: 5, from: { kind: 'member', id: 'owner' }, excerpt: { before: '', match: 'needle', after: '' } }], more: false };
      }
      if (path.endsWith('/messages?view=floors&summary=true')) return [historyMessage(5, { id: 'msg_deep', content: 'deep needle' })];
      if (path.endsWith('/state')) return { unread: [], live: [] };
      if (path.endsWith('/draft')) return { text: '' };
      return [];
    };
    const find = () => { clearTimeout(HL_CHAT_FIND.timer); return hlChatFindRead(HL_CHAT_FIND); };
    const ids = () => hlChatFindModel().hits.map(hit => hit.id).join(',');
    A.hlChatSearchToggle();
    A.labelSearchPick({ key: 'chat', type: 'scope', id: 'subtree' });
    INPUTS.hlLabelSearch({ target: { dataset: { key: 'chat' }, value: 'needle' } });
  `);
  await run('find()');
  assert.equal(run('reads[0].scope'), 'subtree');
  assert.equal(run('hlTopic("top_deep")'), undefined, 'the subtopic is not cached before the hit asks for it');
  assert.equal(run('ids()'), '', 'an uncached topic waits for its lookup');
  await run('new Promise(r => setTimeout(r, 0))');
  assert.deepEqual(JSON.parse(run('JSON.stringify(reads[1])')), { view: 'lookup', ids: ['top_deep'] });
  assert.ok(run('drawn.length') > 0, 'the finder repaints once the topic arrives');
  assert.equal(run('ids()'), 'msg_deep');
  run(`A.hlChatFindGo({ tid: 'top_deep', mid: 'msg_deep' })`);
  await run('HL_TOPIC_OPEN.promise');
  assert.deepEqual(state(), ['workspace', '#chat-top_deep/msg_deep', ['chat']]);
  assert.equal(run('HL.topic.id'), 'top_deep');
});

test('earlier messages expose idle and loading states and deduplicate concurrent reads', async () => {
  const nav = consoleNav(true);
  nav.run(`
    fixtureTopics([{ id: 'top_1', title: '长对话', archivedAt: null, pinned: false, tags: [] }]);
    HL.topic = {
      id: 'top_1', before: 51, more: true, messages: [], live: {}, turns: {}, unread: [], attach: [], text: '',
      openFloors: new Set(), expandedRetries: new Set(),
    };
    let release, calls = 0;
    hlFetch = () => { calls++; return new Promise(r => { release = r; }); };
    render = () => {};
  `);
  assert.equal(nav.run('VM.hlChat().earlier.loading'), false);
  assert.equal(pdl.views['view.stream'].blocks[0].body[0].use, 'hlEarlier');

  nav.run('A.hlEarlier(); A.hlEarlier();');
  assert.equal(nav.run('calls'), 1);
  assert.equal(nav.run('VM.hlChat().earlier.loading'), true);

  nav.run('release([{ id: "m1", seq: 1, createdAt: 1, from: { kind: "member", id: "owner" }, content: "旧消息", parts: [], thread: null }]);');
  await nav.run('Promise.resolve().then(() => Promise.resolve())');
  assert.equal(nav.run('HL.topic.more'), false);
  assert.equal(nav.run('HL.topic.earlierLoading'), false);
  assert.equal(nav.run('VM.hlChat().earlier'), null);
});

test('fixed addresses distinguish a deleted message from an unrelated or unknown message', async () => {
  const { run } = messageNavigation();
  run(`
    HL_DELETED.add('msg_wrong_topic');
    hlFetch = async (_, path) => ({ status: path.endsWith('/msg_deleted/locate') ? 'deleted' : 'missing' });
  `);
  await run("A.msgJump({ mid: 'msg_deleted' })");
  await run("A.msgJump({ mid: 'msg_wrong_topic' })");
  await run("A.msgJump({ mid: 'msg_unknown' })");
  assert.equal(run('JSON.stringify(hints)'), '["这条消息已删除","这个主题里没有这条消息","这个主题里没有这条消息"]');
  assert.equal(run('scrolled.length'), 0);
});

function consoleTrajectory(withMessageFrame = false, withCards = false) {
  const nav = consoleNav(true);
  if (withMessageFrame) nav.load('pdl/engine/pdl-doc.js', 'pdl/library/icons.js', 'pdl/library/message.js');
  if (withCards) mountConsolePlugin(nav, 'cards');
  mountConsolePlugin(nav, 'inbox');
  nav.run(`
    hlFetch = async () => [];
    fixtureTopics(['here', 'empty'].map(id => ({ id, title: id, archivedAt: null })));
    HL.members = [{ id: 'helper', name: '帮手', handle: 'helper', adapter: 'echo', enabled: true, canReceive: true }];
    const first = { id: 'first', createdAt: 1, from: { kind: 'member', id: 'helper' },
      parts: [{ type: 'thinking', text: '先想一下' }, { type: 'tool', name: 'echo', input: '输入', output: '输出' }] };
    const second = { id: 'second', createdAt: 2, from: first.from, parts: [{ type: 'thinking', text: '另一轮' }] };
    HL.topic = { id: 'here', messages: [first, second], live: {}, unread: [], attach: [], text: '草稿',
      turns: {
        first: { replyId: 'first', memberId: 'helper', sessionId: 's-one', startedAt: 1, inputText: '收到一' },
        second: { replyId: 'second', memberId: 'helper', sessionId: 's-two', startedAt: 2, inputText: '收到二' },
      },
      participants: [{ memberId: 'helper', enabled: true, eligible: true, state: 'ended', sessionId: null, turnCount: 2, unreadCount: 0,
        sessions: [{ sessionId: 's-one', firstAt: 1, lastAt: 1, kind: 'previous', reason: 'sealed', turnCount: 1 }, { sessionId: 's-two', firstAt: 2, lastAt: 2, kind: 'current', turnCount: 1 }] }] };
    const chat = () => VM.hlChat();
    const selection = () => JSON.stringify(chat().traj.flatMap(g => g.items.filter(r => r.cur).map(r => r.key)));
    const scope = () => JSON.stringify(chat().traj.map(g => g.mid));
  `);
  return nav.run;
}

test('plugin members use notice avatars unless they declare a conversational persona', async () => {
  const run = consoleTrajectory(true);
  run(`
    globalThis.CSS = { supports: () => true };
    PDL_WHO.member = { hover: 'member-card', at: 'author' };
    WHO_DATA.live = () => 'streaming';
    HL.members[0].kind = 'agent';
    HL.members.push(
      { id: 'background', kind: 'plugin', name: '后台任务', handle: 'background', color: '#7762a4', icon: 'terminal', canReceive: true },
      { id: 'bare', kind: 'plugin', name: 'Bare', handle: 'bare', canReceive: false },
      { id: 'account:east', kind: 'plugin', name: 'East office', handle: 'east', persona: true, canReceive: false }
    );
    const noticeSender = { kind: 'member', id: 'background' };
    const personaSender = { kind: 'member', id: 'account:east' };
    const noticeList = [
      { id: 'notice', from: noticeSender, text: '后台任务结束', at: 1 },
      { id: 'persona', from: personaSender, text: 'East replied', at: 2 }
    ];
    hlFetch = async (method, path) => path === '/api/notices' ? noticeList : [];
    PLUG_INDEX.get('inbox').ui.events['notices.changed']();
    const renderAuthor = from => msgFrame({ frame: 'msg', mid: 'posted', from, body: '<pre>output</pre>' });
    const inboxAvatar = sender => who(VM['plugin:inbox/drawer']().groups.find(g => g.key === 'notices').items.find(item => item.who === sender.id).who, 'avatar');
  `);
  await flushConsolePromises();

  const notice = run('renderAuthor(noticeSender)');
  assert.match(notice, /avatar av-l" data-kind="plugin" data-shape="square"[^>]*>\s*<svg[^>]*data-i="terminal"/);
  assert.match(run("who({ kind: 'member', id: 'bare' }, 'avatar')"), /data-kind="plugin"[^>]*>\s*<svg[^>]*data-i="robot"/);
  assert.match(notice, /class="msg-name">后台任务<\/b><span class="h">@background<\/span>/);
  assert.match(notice, /--av-bg:var\(--bg-raised\);--av-ink:#7762a4;--c:#7762a4/);
  assert.doesNotMatch(notice, /data-live=|data-status=|data-hover=/);
  assert.match(run('inboxAvatar(noticeSender)'), /data-kind="plugin" data-shape="square"[^>]*aria-label="后台任务 @background"/);
  assert.equal(run("WHO_DATA.handleWho('@background').id"), 'background');

  const persona = run('renderAuthor(personaSender)');
  assert.match(persona, /data-kind="member" data-shape="round"/);
  assert.match(persona, /class="msg-name"[^>]*>East office<\/b><span class="h">@east<\/span>/);
  assert.match(run('inboxAvatar(personaSender)'), /data-kind="member" data-shape="round"[^>]*aria-label="East office @east"/);

  const member = run('renderAuthor(first.from)');
  assert.match(member, /data-kind="member" data-shape="round" data-live="helper" data-turn="posted" data-status="streaming"/);
  assert.match(member, /data-hover="member-card"/);
  assert.match(member, /data-act="open" data-page="member" data-p="helper"/);

  run(`
    const readIdentity = WHO_DATA.member;
    WHO_DATA.member = id => ({ ...readIdentity(id), profile: true, avatarPath: '/avatars/plugin.svg' });
  `);
  const withProfile = run('renderAuthor(noticeSender)');
  assert.match(withProfile, /data-kind="plugin" data-shape="square" data-img/);
  assert.match(withProfile, /data-act="open" data-page="member" data-p="background"/);
});

test('sent mentions render as ordinary text in new and older messages', () => {
  const run = consoleTrajectory(true);
  run(`
    const owner = { kind: 'member', id: 'owner' };
    const renderText = (content) => hlMdMsg({ from: owner, content });
  `);
  const text = '**请看** @helper';
  const current = run(`renderText(${JSON.stringify(text)})`);
  assert.match(current, /<b>请看<\/b>.*@helper/);
  assert.doesNotMatch(current, /<button|<img|hl-mention-ref/);
  assert.equal(run(`renderText(${JSON.stringify(text + '\u2063')})`), current);
});

test('agent output emphasizes leading handles without expanding @all', () => {
  const run = consoleTrajectory(true);
  run("const memberText = (content) => hlMdMsg({ from: first.from, content });");
  const job = run("hlMdMsg({ from: { kind: 'member', id: 'background' }, content: '@helper 触发了后台命令\\n\\n备注：验证 @helper\\n\\n后台命令运行中：`echo @helper`' })");
  assert.match(job, /<p><span class="mention" style="--mention-c:[^"]+">@helper<\/span> 触发了后台命令<\/p>/);
  assert.match(job, /备注：验证 <span class="mention hl-mention-pass"/);
  assert.match(job, /<code>echo @helper<\/code>/);
  const all = run("memberText('@all @helper 请看')");
  assert.match(all, /@all <span class="mention hl-mention-pass"(?: [^>]*)?>@helper<\/span>/);
  const named = run("memberText('> @helper 请参考 @helper\\n@helper 请看')");
  assert.equal([...named.matchAll(/class="mention"/g)].length, 2);
  assert.equal([...named.matchAll(/class="mention hl-mention-pass"/g)].length, 1);
});

test('a refreshed topic can render member messages while the mention module is unavailable', () => {
  const run = consoleTrajectory(true);
  run(`
    const peer = { ...HL.members[0], id: 'peer', handle: 'peer' };
    HL.members.push(peer);
    HL.topic.messages = [{ ...first, to: ['peer'] }];
    HL.topic.participants.push({ memberId: 'peer' });
  `);
  assert.ok(run("hlMentionItems('all').some(item => item.group?.length === 2)"));
  run('hlMentionSyntax = undefined');
  const html = run("hlMdMsg({ from: first.from, content: '**历史消息** @helper' })");
  assert.match(html, /<b>历史消息<\/b>.*@helper/);
  assert.ok(run("hlMentionItems('hel').some(item => item.id === 'helper')"));
  assert.ok(run("hlMentionItems('all').every(item => !item.group)"));
});

test('the message footer and trajectory describe the recorded model after member settings change', () => {
  const run = consoleTrajectory();
  run(`
    const reply = (live) => hlItem({ m: first, turn: live }, new Map(), false);
    const footer = (live) => reply(live).foot;
    const detailModel = (live) => hlTrajectory([{ m: first, turn: live }]).groups[0].about.find(item => item[0] === '模型')[1];
    HL.members[0].options = { model: 'changed-after-execution' };
    HL.topic.turns.first = { model: 'hostlet/saved', usage: { model: 'old-usage' } };
  `);
  assert.match(run('footer()'), /^saved\b/);
  assert.equal(run('detailModel()'), 'saved');
  run('HL.topic.turns.first.model = null');
  assert.match(run('footer()'), /^old-usage\b/);
  assert.equal(run('detailModel()'), 'old-usage');
  run('HL.topic.turns.first.usage = null');
  assert.doesNotMatch(run('footer()'), /changed-after-execution/);
  assert.equal(run('detailModel()'), '');
  assert.match(run("footer({ model: 'rerouted', parts: [] })"), /^rerouted\b/);
  assert.equal(run("detailModel({ model: 'rerouted', parts: [] })"), 'rerouted');
  run("delete HL.topic.turns.first; first.model = 'saved-by-attempt'; first.modelMismatch = 'configured';");
  assert.match(run('footer()'), /^saved-by-attempt\b/);
  assert.equal(run('detailModel()'), 'saved-by-attempt');
  assert.equal(run('reply().modelWarning'), '配置模型为 configured，本轮实际使用 saved-by-attempt');
  assert.doesNotMatch(run('footer({ parts: [] })'), /saved-by-attempt/);
  assert.equal(run('reply({ parts: [] }).modelWarning'), '');
});

test('the trajectory starts with a list and closes an explicitly selected step by its row or detail button', () => {
  const run = consoleTrajectory();
  assert.equal(run('scope()'), '["first","second"]');
  assert.equal(run('chat().trajDetail.none'), true);
  assert.equal(run('selection()'), '[]');

  run("A.hlTrajPick({ k: 'first:p0' })");
  assert.equal(run('selection()'), '["first:p0"]');
  assert.equal(run('chat().trajDetail.md'), '先想一下');
  run("A.hlTrajPick({ k: 'first:p1' })");
  assert.equal(run('selection()'), '["first:p1"]');
  assert.equal(run('chat().trajDetail.output'), '输出');
  run("A.hlTrajPick({ k: 'first:p1' })");
  assert.equal(run('chat().trajDetail.none'), true);
  run("A.hlTrajPick({ k: 'second:p0' }); A.hlTrajClose()");
  assert.equal(run('chat().trajDetail.none'), true);
});

test('a late trace read only locates the most recently requested turn and never overrides a user selection', async () => {
  const run = consoleTrajectory();
  run(`
    const trace = Promise.withResolvers(), frames = [], hits = [];
    HL.topic.turns.second.sessionId = 's-one';
    hlFetch = () => trace.promise;
    requestAnimationFrame = fn => frames.push(fn);
    locateNode = (attr, id, options) => hits.push([attr, id, options.at]);
  `);
  const first = run("A.hlRunTurnOpen({ mid: 'first' })");
  const second = run("A.hlRunTurnOpen({ mid: 'second' })");
  run('trace.resolve([])');
  await Promise.all([first, second]);
  assert.equal(run('chat().traj.find(g => g.cur).id'), 'second');
  run('frames.splice(0).forEach(f => f())');
  assert.equal(run('JSON.stringify(hits)'), '[["list-current","hl-traj","start"]]');
  await run("A.hlRunTurnOpen({ mid: 'first' })");
  run("A.hlTrajPick({ k: 'first:p0' }); frames.splice(0).forEach(f => f())");
  assert.equal(run('hits.length'), 1);
  assert.equal(run('chat().trajDetail.md'), '先想一下');
});

test('a turn address opens the list and only an explicit step address opens the corresponding detail', async () => {
  const run = consoleTrajectory();
  run(`
    A.hlTopic = ({ after }) => after();
    const turn = { ...HL.topic.turns.first, id: 'first' };
    hlFetch = async () => [turn];
    hlOpen('chat-here?turn=first');
  `);
  await settlePanel();
  assert.equal(run('chat().traj[0].cur'), true);
  assert.equal(run('chat().trajDetail.none'), true);
  run("hlOpen('chat-here?turn=first&step=p1')");
  await settlePanel();
  assert.equal(run('selection()'), '["first:p1"]');
  assert.equal(run('chat().trajDetail.output'), '输出');
  run("hlOpen('chat-here?turn=first&step=in')");
  await settlePanel();
  assert.equal(run('chat().trajDetail.pre'), '收到一');
});

test('a turn without a stored reply keeps its selection while its steps load and pages back for nothing', async () => {
  const run = consoleTrajectory();
  run(`
    let resolveDetail;
    const pages = [];
    HL.topic.more = true;
    HL.topic.turns.old = { id: 'old', replyId: 'gone', memberId: 'helper', sessionId: 's-one', startedAt: 0, endedAt: 1, status: 'completed', anchor: 'first', inputPreview: '旧的一轮' };
    hlFetch = (_method, url) => {
      if (url.includes('detail=true')) return new Promise(done => { resolveDetail = done; });
      if (url.includes('/messages')) pages.push(url);
      return Promise.resolve([]);
    };
    hlEarlier = async () => { pages.push('earlier'); };
  `);
  const opening = run("A.hlRunTurnOpen({ mid: 'gone', turnId: 'old' })");
  const key = "hlSessKey('helper','session:s-one')";
  assert.equal(run('HU.trajTarget[' + key + ']'), 'old');
  assert.ok(JSON.parse(run('scope()')).includes('gone'), 'the turn is listed before its steps arrive');
  assert.equal(run('HU.trajTarget[' + key + ']'), 'old', 'the selection survives a model pass without steps');
  run(`resolveDetail([{ id: 'old', replyId: 'gone', memberId: 'helper', sessionId: 's-one', startedAt: 0, endedAt: 1, status: 'completed', anchor: 'first',
    trace: { parts: [{ type: 'thinking', text: '旧的想法' }], read: ['first'], delivered: ['first'] } }])`);
  await opening;
  assert.equal(run('HU.trajTarget[' + key + ']'), 'old');
  assert.equal(run('chat().traj.find(g => g.cur).id'), 'old');
  assert.equal(run('chat().trajDetail.none'), true);
  assert.equal(run('JSON.stringify(pages)'), '[]', 'no page is fetched for a reply that was never stored');
  assert.equal(run("chat().traj.find(g => g.mid === 'gone').go"), 'chat-here/first');
});

test('the execution entry opens a whole session, locates the chosen turn, and follows the topic', async () => {
  const run = consoleTrajectory();
  run("A.hlRunTurnOpen({ mid: 'first' })");
  assert.equal(run('scope()'), '["first"]', 'the session has this one turn');
  assert.equal(run("chat().traj[0].go"), 'chat-here/first', 'its heading can go back to the message');
  assert.match(run('chat().trajFocus'), /帮手/);
  assert.equal(run("HU.trajTarget[hlSessKey('helper','session:s-one')]"), 'first');
  assert.equal(run('chat().traj[0].cur'), true);
  assert.equal(run('chat().trajDetail.none'), true);
  assert.equal(run('selection()'), '[]');
  run("A.hlTrajPick({ k: 'first:in' })");
  assert.match(run('chat().trajDetail.pre'), /收到一/);
  run("A.hlRunTurnOpen({ mid: 'first' })");
  assert.equal(run('chat().trajDetail.none'), true, 'opening the same turn again closes the detail');

  run("A.hlRunTurnOpen({ mid: 'second' })");
  assert.equal(run('scope()'), '["second"]');
  assert.equal(run('chat().traj[0].cur'), true);
  assert.equal(run('chat().trajDetail.none'), true);

  run("A.hlRunSessionOpen({ m: 'helper', s: 'session:s-one' })");
  assert.equal(run('scope()'), '["first"]');
  assert.equal(run('chat().traj[0].cur'), false);
  assert.equal(run('chat().trajDetail.none'), true, 'a session opened without a turn has no record picked');
  run("A.hlTrajPick({ k: 'first:p0' })");
  assert.equal(run('chat().trajDetail.md'), '先想一下');

  run(`
    A.hlRunTurnOpen({ mid: 'first' }); A.hlTrajPick({ k: 'first:p0' });
    hlFetch = (_method, url) => Promise.resolve(
      url.endsWith('/state') ? { live: [], unread: [] } : url.endsWith('/draft') ? { text: '空主题草稿' } : []);
    hlFilesFor = hlAboutRead = () => {};
  `);
  await run("hlOpenTopic('empty')");
  assert.equal(run('HU.trajFocus'), '');
  assert.equal(run('HU.trajPick'), '');
  assert.equal(run('HU.runSessionKey'), '', 'a run session belongs to its topic');
  assert.equal(run('HU.runSessionTopic'), '');
  assert.deepEqual(JSON.parse(run('JSON.stringify(HU.trajTarget)')), {});
  assert.equal(run('chat().trajNone'), true);
  assert.equal(run('chat().fresh'), true);
  assert.equal(run('chat().input.value'), '空主题草稿');
});

test('a run session from another topic is not shown after the topic changes', async () => {
  const run = consoleTrajectory();
  run("A.hlRunSessionOpen({ m: 'helper', s: 'session:s-one' })");
  assert.equal(run('VM.hlRun().sessionPane'), true);
  assert.equal(run('HU.runSessionTopic'), 'here');
  run(`
    hlFetch = (_method, url) => Promise.resolve(url.endsWith('/state') ? { live: [], unread: [] } : url.endsWith('/draft') ? { text: '' } : []);
    hlFilesFor = hlAboutRead = () => {};
  `);
  await run("hlOpenTopic('empty')");
  assert.equal(run('HU.runSessionKey'), '');
  assert.equal(run('HU.runSessionTopic'), '');
  assert.equal(run('VM.hlRun().sessionPane'), false);
  // Even a stale key left behind is not used on another topic.
  run("HU.runSessionKey = hlSessKey('helper', 'session:s-one')");
  assert.equal(run('VM.hlRun().sessionPane'), false);
});

test('the conversation keeps draft, quote, attachment and floor while a turn detail is open', () => {
  const run = consoleTrajectory();
  run(`
    HU.quote = 'first';
    HL.topic.attach = [{ path: 'attachments/note.txt', name: 'note.txt', size: 10 }];
    S.panel = 'run';
    A.hlRunTurnOpen({ mid: 'first' }); A.hlTrajPick({ k: 'first:p1' });
  `);
  assert.equal(run('chat().id'), 'here');
  assert.equal(run('chat().input.value'), '草稿');
  assert.equal(run('chat().hasQuote'), true);
  assert.equal(run('chat().attach.items[0].path'), 'attachments/note.txt');
  run("HU.quote = ''; HU.floor = { thread: 'second', mid: 'second' };");
  assert.equal(run('chat().input.value'), '草稿');
  assert.equal(run('chat().hasFloor'), true);
  assert.equal(run('chat().attach.items[0].path'), 'attachments/note.txt');
  assert.equal(run("chat().items.find(x => x.mid === 'second').reply"), undefined);
  assert.equal(run('S.panel'), 'run');
  assert.equal(run('HU.trajFocus'), run("hlSessKey('helper','session:s-one')"));
  assert.equal(run('HU.trajPick'), 'first:p1');
});

function listenForTurnEvents(run: ReturnType<typeof consoleTrajectory>) {
  run(`
    const listeners = new Map();
    class EventSource {
      addEventListener(name, fn) { listeners.set(name, (listeners.get(name) || []).concat(fn)); }
    }
    const emit = (name, payload) => listeners.get(name).forEach(fn => fn({ data: JSON.stringify(payload) }));
    function setInterval() {}
    function hlSchedChanged() {}
    function hlPlansChanged() {}
    hlDrawSoon = () => {};
    hlFetch = () => Promise.resolve([]);
    hlListen();
  `);
}

function inboxNewsEvents() {
  const run = consoleTrajectory(false, true);
  listenForTurnEvents(run);
  run(`
    const floor = { ...first, content: '旧楼' };
    const tail = { ...second, content: '最新一楼' };
    HL.topic.messages = [floor, tail];
    HL.topic.openFloors = new Set();
    HL.members.push({ id: 'other', name: '同事', enabled: true });
    let seq = 2;
    const append = (id, fields = {}) => {
      const message = { id, topicId: 'here', seq: ++seq, createdAt: seq, from: first.from,
        thread: floor.id, replyTo: floor.id, to: [], content: id, parts: [], ...fields };
      emit('message.appended', { message });
      return message;
    };
    const revise = (message, part, fields = {}) => emit('message.changed', { message: { ...message, parts: [part], ...fields } });
    const receipt = (messageId, topicId = 'here', fields = {}) => ({
      messageId, topicId, from: first.from, excerpt: messageId, content: messageId, mentioned: true, ...fields
    });
    const news = (topic = HL.topic) => hlNewsItems(topic, id => hlIdentity(id)?.name || id);
    const newsTargets = (topic) => JSON.stringify(news(topic).map(n => n.args.a));
    const inboxChanged = list => PLUG_INDEX.get('inbox').ui.events['inbox.changed'](list);
  `);
  return run;
}

test('composer news uses only the current topic while it has inbox items, including in an older floor', () => {
  const run = inboxNewsEvents();
  run(`
    append('self-progress');
    append('other-recipient', { to: ['other'], content: '@me 只是正文' });
    append('old-floor', { to: ['owner'] });
    append('visible-at-tail', { thread: tail.id, to: ['owner'] });
    const choice = { type: 'card', kind: 'choice.test', state: 'pending', rev: 0, title: '请确认', options: [] };
    const pending = append('choice-card', { to: ['owner'], parts: [choice] });
    const current = ['old-floor', 'visible-at-tail', 'choice-card'].map(id => receipt(id));
    const others = ['a', 'b', 'c', 'd', 'e'].map(id => receipt(id, 'elsewhere'));
    inboxChanged([...current, ...others]);
  `);
  assert.equal(run('newsTargets()'), '["chat-here/choice-card","chat-here/old-floor","chat-here/visible-at-tail"]');
  assert.equal(run('news({id:"elsewhere"}).length'), 5);
  assert.match(run('news()[1].text'), /帮手 @你/);
  run("inboxChanged(current.filter(m => m.messageId !== 'old-floor'))");
  assert.equal(run('newsTargets()'), '["chat-here/choice-card","chat-here/visible-at-tail"]');
  run("inboxChanged(others); revise(pending, { ...choice, state: 'closed', rev: 1 })");
  assert.equal(run('newsTargets()'), '["chat-elsewhere/a","chat-elsewhere/b","chat-elsewhere/c","chat-elsewhere/d","chat-elsewhere/e"]');
  run("inboxChanged(others.concat(receipt('new-item', 'here', { mentioned: false })))");
  assert.equal(run('newsTargets()'), '["chat-here/new-item"]');
  assert.doesNotMatch(run('news()[0].text'), /@你/);
});

test('dismissing a composer hint leaves the card waiting in the inbox through revisions', () => {
  const run = inboxNewsEvents();
  run(`
    const choice = { type: 'card', kind: 'choice.test', state: 'pending', rev: 0, title: '请确认', options: [] };
    append('someone-elses-card', { to: ['owner'], parts: [{ ...choice, to: ['guest'] }] });
    const pending = append('choice-card', { from: { kind: 'member', id: 'fixture' }, to: ['owner'], parts: [choice] });
    inboxChanged([receipt('elsewhere-message', 'elsewhere')]);
  `);
  assert.equal(run('newsTargets()'), '["chat-here/choice-card"]');

  run(`
    A.hlNewsDismiss(news()[0].dismissArgs);
    revise(pending, { ...choice, title: '更新后的问题', rev: 1 });
  `);
  assert.equal(run('newsTargets()'), '["chat-elsewhere/elsewhere-message"]');
  assert.equal(run('hlAttentionItems()[0].key'), 'c:choice-card');
  run("revise(pending, { ...choice, state: 'answered', rev: 2 }, { to: ['owner', 'helper'] }); revise(pending, choice)");
  assert.equal(run("hlAttentionItems().some(item => item.key === 'c:choice-card')"), false, 'an older revision does not revive the answered card');
});

test('composer news and inbox project running permission cards under the same ask identity', () => {
  const run = inboxNewsEvents();
  run(`
    const turn = { topicId: 'here', messageId: 'live', memberId: 'helper', thread: floor.id, replyTo: floor.id, parts: [], startedAt: 3 };
    emit('turn.started', { turn });
    const permission = { type: 'card', kind: 'choice.ask', ask: 'ask', to: ['owner'], state: 'pending', rev: 0, title: '请确认权限' };
    const live = { id: turn.messageId, topicId: turn.topicId, seq: null, createdAt: 3, from: first.from,
      thread: turn.thread, replyTo: turn.replyTo, to: [], status: 'processing', content: '' };
    revise(live, permission);
  `);
  assert.equal(run('newsTargets()'), '["chat-here/live"]');
  assert.equal(run('news()[0].dismissArgs.k'), 'c:live:ask');
  assert.equal(run('hlAttentionItems()[0].key'), 'c:live:ask');
  run("revise(live, { ...permission, state: 'answered', rev: 1 })");
  assert.equal(run('newsTargets()'), '[]');
  run("append('live', { to: ['owner'], status: 'completed', content: '请查收结果', parts: HL.topic.live.live.parts }); inboxChanged([receipt('live', 'here', { excerpt: '请查收结果' })])");
  assert.equal(run('newsTargets()'), '["chat-here/live"]');
  assert.match(run('news()[0].tip'), /请查收结果/);
});

test('turn events and deletion keep an existing selection by key and leave a missing step unselected', () => {
  const run = consoleTrajectory();
  listenForTurnEvents(run);
  run(`
    const turn = { topicId: 'here', messageId: 'live', memberId: 'helper', parts: [], startedAt: 3 };
    const stream = (index, update) => emit('turn.stream', { topicId: 'here', messageId: 'live', index, ...update });
    
    emit('turn.started', { turn });
    stream(0, { part: { type: 'text', text: '正在回复' } });
  `);
  assert.equal(run('chat().trajDetail.none'), true);
  run("A.hlTrajPick({ k: 'live:p0' }); stream(0, { delta: '，再补一句' })");
  assert.equal(run('selection()'), '["live:p0"]');
  assert.equal(run('chat().trajDetail.md'), '正在回复，再补一句');

  run("stream(1, { part: { type: 'thinking', text: '下一步' } }); stream(0, { part: { type: 'text', text: ' ' } })");
  assert.equal(run('chat().trajDetail.none'), true);
  run("stream(0, { delta: '回复恢复' })");
  assert.equal(run('selection()'), '[]');

  run(`
    A.hlRunTurnOpen({ mid: 'live' }); A.hlTrajPick({ k: 'live:p1' });
    const message = { id: 'live', topicId: 'here', createdAt: 3, from: first.from, status: 'completed', parts: HL.topic.live.live.parts };
    emit('message.appended', { message });
    emit('turn.ended', { turn: { ...turn, replyId: 'live', endedAt: 4, usage: { outputTokens: 7 } } });
  `);
  assert.equal(run('selection()'), '["live:p1"]');
  assert.equal(run("chat().trajDetail.kv.find(x => x.k === '用量').v"), '输出 7');
  run("emit('message.deleted', { id: 'first', topicId: 'here' })");
  assert.equal(run('selection()'), '["live:p1"]');
  run("emit('message.deleted', { id: 'live', topicId: 'here' })");
  assert.equal(run('scope()'), '[]');
  assert.equal(run('chat().trajDetail.none'), true);
  assert.equal(run('HU.trajFocus'), run("hlSessKey('helper','unknown')"));
  assert.equal(run('HU.trajPick'), '');
});

test('settling a silent turn moves its trajectory and read receipt to the independent message', async () => {
  const run = consoleTrajectory();
  listenForTurnEvents(run);
  run(`
    const original = { id: 'asked', topicId: 'here', from: { kind: 'member', id: 'owner' }, to: ['helper'], createdAt: 3, content: '请单独答复', parts: [] };
    const posted = { id: 'posted', topicId: 'here', from: first.from, to: ['owner'], createdAt: 5, content: '独立答复正文', parts: [], read: ['asked'], replyTo: 'asked' };
    const live = { messageId: 'live', turnId: 'turn-1', topicId: 'here', memberId: 'helper', parts: [], read: [], startedAt: 4 };
    const running = { id: live.turnId, topicId: 'here', memberId: 'helper', replyId: live.messageId, status: 'running', startedAt: 4 };
    const completed = { ...running, replyId: 'posted', status: 'completed', inputText: '请单独答复', endedAt: 1004, usage: { model: '测试模型', inputTokens: 11, outputTokens: 2 } };
    emit('message.appended', { message: original });
    emit('turn.started', { turn: live });
    emit('message.appended', { message: posted });
    HL.topic.turns[running.id] = running;
    const pending = Promise.withResolvers();
    hlFetch = (_method, path) => path.includes('/turns?') ? pending.promise : Promise.resolve([]);
    const read = hlRunSessionTurnsRead(HL.topic, 'helper', { sessionId: null, turnCount: 1 }, 0);
    A.hlRunTurnOpen({ mid: 'live' });
    emit('turn.ended', { turn: completed, discardedReplyId: 'live', message: { ...posted, turnId: 'turn-1', status: 'completed',
      parts: [{ type: 'thinking', text: '先想一下' }, { type: 'tool', name: 'post_message', status: 'done' }] } });
  `);
  await run('pending.resolve([running]); read');
  assert.equal(run('HU.trajFocus'), run("hlSessKey('helper','unknown')"));
  assert.equal(run('HL.topic.live.live'), undefined);
  assert.equal(run("HL.topic.turns['turn-1'].replyId"), 'posted');
  assert.equal(run("HL.topic.turns['turn-1'].status"), 'completed');
  assert.equal(run('chat().traj[0].items.map(x => x.kind).join()'), 'context,think,tool,say');
  assert.equal(run('chat().traj[0].items.at(-1).text'), '独立答复正文');
  run("");
  assert.equal(run("chat().items.find(x => x.mid === 'asked').delivery[0].open.args.mid"), 'posted');
  assert.match(run("chat().items.find(x => x.mid === 'posted').segs[0].html"), /独立答复正文/);
  assert.match(run("chat().items.find(x => x.mid === 'posted').foot"), /测试模型.*用时/);
  assert.equal(run("chat().items.find(x => x.mid === 'posted').steps"), '2 步');
  assert.match(run("chat().items.find(x => x.mid === 'posted').usage"), /输入 11.*输出 2/);
  assert.equal(run("chat().items.some(x => x.mid === 'live')"), false);

  await run(`
    const settledMessage = HL.topic.messages.find(m => m.id === 'posted');
    hlFetch = (_method, path) => Promise.resolve({ messages: [original, settledMessage], state: { live: [live], unread: [] }, turns: [completed], draft: { text: '' }, view: { exists: false, canUndo: false } }[path.split('?')[0].split('/').at(-1)]);
    hlFilesFor = hlAboutRead = hlParticipantsRead = () => {};
    hlOpenTopic('here');
  `);
  assert.equal(run('Object.keys(HL.topic.live).length'), 0, 'a state snapshot from before settlement does not restore the placeholder');
});

test('a standalone silent turn keeps its empty reply and the same step target from streaming through settlement', async () => {
  const run = consoleTrajectory();
  listenForTurnEvents(run);
  run(`
    const original = { id: 'asked', topicId: 'here', from: { kind: 'member', id: 'owner' }, to: ['helper'], createdAt: 3, content: 'FYI', parts: [] };
    const live = { messageId: 'quiet', turnId: 'turn-quiet', topicId: 'here', memberId: 'helper', parts: [], read: ['asked'], startedAt: 4 };
    const completed = { id: live.turnId, replyId: live.messageId, topicId: 'here', memberId: 'helper', status: 'completed', startedAt: 4, endedAt: 1004,
      inputText: 'FYI', usage: { outputTokens: 8 }, trace: { read: ['asked'], parts: [{ type: 'tool', name: 'topic_read', status: 'done' }] } };
    emit('message.appended', { message: original });
    emit('turn.started', { turn: live });
    const quiet = () => chat().items.find(x => x.mid === 'quiet');
    HL.topic.live.quiet.parts = completed.trace.parts;
    const typing = quiet();
    A.hlRunTurnOpen({ mid: typing.mid, turnId: typing.turnId });
    const posted = { id: 'quiet', topicId: 'here', seq: 2, from: first.from, createdAt: 1004, content: '', to: [],
      read: ['asked'], status: 'completed', parts: [], steps: { count: 1 }, turnId: live.turnId };
    emit('message.appended', { message: posted });
    emit('turn.ended', { turn: completed, message: posted });
  `);
  assert.equal(run('HL.topic.live.quiet'), undefined);
  assert.equal(run("HL.topic.turns['turn-quiet'].status"), 'completed');
  assert.equal(run('HU.trajFocus'), run("hlSessKey('helper','unknown')"));
  assert.equal(run('chat().traj[0].items.map(x => x.kind).join()'), 'context,tool');
  assert.equal(run('chat().traj[0].cur'), true);
  assert.equal(run('chat().trajDetail.none'), true);
  assert.equal(run('typing.steps'), '1 步');
  assert.equal(run('typing.turnId'), 'turn-quiet');
  assert.equal(run("chat().items.filter(x => x.mid === 'quiet').length"), 1);
  assert.equal(run('quiet().kind'), 'peer');
  assert.equal(run('quiet().steps'), '1 步');
  assert.equal(run('quiet().segs[0].status.text'), '(No Text Content)');
  assert.equal(run('quiet().text'), '');
  assert.equal(run("chat().items.find(x => x.mid === 'asked').delivery[0].state"), 'read');
  assert.equal(run('hlRunTurn(HL.topic, completed, posted).title'), '(No Text Content)');
  assert.equal(run('hlRunTurn(HL.topic, completed, posted).go'), 'chat-here/quiet');

  await run(`
    HL.topic.more = true;
    hlEarlier = () => { throw Error('the reply is already loaded'); };
    A.hlRunTurnOpen({ mid: quiet().mid, turnId: quiet().turnId });
  `);
  assert.equal(run('chat().traj[0].mid'), 'quiet');
});

test('a turn attached to a choice card preserves its post layout', () => {
  const run = consoleTrajectory(false, true);
  run(String.raw`
    const card = { type: 'card', kind: 'choice', title: '要哪一个', options: [{ id: '1', label: '甲' }], state: 'pending' };
    const step = { type: 'tool', status: 'done', name: 'hostlet' };
    const choice = { ...first, id: 'choice', turnId: 'turn-1', to: ['owner'], content: '二选一', parts: [card, step] };
    HL.topic.messages.push(choice);
  `);
  assert.equal(run("chat().items.find(x => x.mid === 'choice').card.title"), '要哪一个');
  assert.equal(run("chat().items.find(x => x.mid === 'choice').segs.length"), 0);
});

test('stored references link receipts and incoming posts independently of their text and keep the attached trace', () => {
  const run = consoleTrajectory(true);
  run(String.raw`
    WHO_DATA.member = id => hlWho(hlMember(id));
    const ref = { type: 'reference', dir: 'out', title: '目标', address: 'chat-other/msg_task', recipients: ['帮手'], summary: '核对 <日程> 执行结果' };
    const emptyRef = { type: 'reference', dir: 'out', title: '目标', address: 'chat-other/msg_task', recipients: ['帮手'], summary: '' };
    const incomingBody = '目标主题完整的内容。\n\n另一段详情。';
    const step = { type: 'tool', status: 'done', name: 'post_to_topic' };
    const fresh = { ...first, id: 'fresh', content: '', parts: [ref] };
    const empty = { ...fresh, id: 'empty', content: '', parts: [emptyRef] };
    const settled = { ...fresh, id: 'settled', turnId: 'turn-2', status: 'completed', parts: [ref, step] };
    const incoming = { ...first, id: 'incoming', content: incomingBody, parts: [{ type: 'reference', dir: 'in', title: '来源', address: 'chat-first' }] };
    const literal = { ...first, id: 'literal', content: '→ 发到了主题 [目标](#chat-other/msg_task)，叫了 帮手：\n\n原样显示', parts: [] };
    HL.topic.messages.push(fresh, empty, settled, incoming, literal);
    HL.topic.turns['turn-2'] = { id: 'turn-2', replyId: 'settled', startedAt: 1, endedAt: 1001, inputText: '交办任务', usage: { model: '测试模型', inputTokens: 25, outputTokens: 0 } };
    const post = id => chat().items.find(x => x.mid === id);
    const frame = id => {
      const p = post(id);
      return msgFrame({ frame: 'msg', mid: id, from: p.from, time: p.time, via: p.via,
        body: p.segs.map(s => s.via ? '<div class="msg-via-block">' + msgVia(s.via) + '</div>' : (s.html || '')).join('') + '<div>' + h([p.foot, p.steps, p.usage].filter(Boolean).join(' · ')) + '</div>', acts: '<div class="stream-message-actions"></div>' });
    };
    let opened = '';
    hlOpen = address => { opened = address; };
  `);
  for (const id of ['fresh', 'empty', 'settled']) {
    assert.equal(run(`post('${id}').via`), null);
    assert.equal(run(`post('${id}').segs.length`), 1);
    assert.equal(run(`post('${id}').segs[0].via.dir`), 'out');
    assert.match(run(`frame('${id}')`), /class="msg-via-block"/);
    assert.match(run(`frame('${id}')`), /<button[^>]+class="msg-via"[^>]+data-dir="out"[^>]+data-act="hlGo"[^>]+data-a="chat-other\/msg_task"/);
  }
  assert.match(run("frame('fresh')"), /class="msg-via-sum">核对 &lt;日程&gt; 执行结果/);
  assert.doesNotMatch(run("frame('empty')"), /class="msg-via-sum"/);
  assert.equal(run("post('literal').via"), null);
  assert.match(run("frame('literal')"), /原样显示/);
  run("A.hlGo({ a: 'chat-other/msg_task' })");
  assert.equal(run('opened'), 'chat-other/msg_task');
  assert.match(run("frame('settled')"), /测试模型.*用时.*1 步.*输入 25.*输出 0/);
  assert.equal(run("post('incoming').via.dir"), 'in');
  assert.equal(run("post('incoming').text === incomingBody"), true);
  assert.match(run("frame('incoming')"), /peer-bubble[\s\S]*目标主题完整的内容。.*另一段详情。/);
  assert.doesNotMatch(run("frame('incoming')"), /msg-via-sum/);
  run("A.hlGo(post('incoming').via.args)");
  assert.equal(run('opened'), 'chat-first');
  assert.equal(run("chat().traj.find(x => x.mid === 'settled').items.map(x => x.kind).join()"), 'context,say,tool');
  assert.equal(run("chat().traj.find(x => x.mid === 'settled').items[1].text"), '核对 <日程> 执行结果');
});

test('the trajectory is its own workbench view, and the conversation header holds only the search', () => {
  const run = consoleTrajectory();
  const chat = pdl.views['view.stream'].blocks[0] as {
    head?: unknown;
    body: Array<{ type: string; when?: string | string[] }>;
  };
  assert.equal(chat.body.some((b) => b.when?.includes('$.trace')), false, 'the stream no longer has a trace mode');
  assert.equal(chat.head, undefined, 'the conversation has no header row of its own');
  const handles = (pdl.views['page.topic'].blocks as Array<Record<string, any>>).filter((b) => b.use === 'edgeHandle');
  assert.deepEqual(handles.map((h) => h.props.side), ['end'], 'only the workbench keeps an edge handle');
  const items = (pdl.views['topic.header'].blocks.find((b: { variant?: string }) => b.variant === 'head') as { items: Array<Record<string, any>> }).items;
  assert.equal(items.some((c) => c.type === 'seg'), false);
  assert.equal(items.some((c) => c.who), false, 'the avatar stack is gone');
  assert.ok(items.some((c) => c.act === 'hlChatSearchToggle'));
  assert.ok(items.some((c) => c.type === 'more'), 'the search sits on the more-menu row');

  const traj = pdl.views['view.trajectory'];
  assert.equal(traj.vm, 'hlTraj');
  const [list, split, empty] = traj.blocks;
  assert.deepEqual(list.blocks, [{ $frag: 'trajList' }]);
  assert.equal(list.when?.length, 2);
  assert.deepEqual(split.left, [{ $frag: 'trajList' }]);
  assert.equal(split.variant, undefined);
  assert.equal(split.picked, '!$.trajDetail.none');
  assert.deepEqual({ ...split.back, label: tZh(split.back.label) }, { act: 'hlTrajClose', label: '轨迹列表', args: { mid: '$.trajMid' } });
  const head = split.right?.[0] as any;
  assert.deepEqual({ ...head, actions: head.actions.map((a: any) => ({ ...a, label: tZh(a.label), args: a.args ?? null })) }, {
    type: 'head', variant: 'detail', title: '$.trajDetail.title',
    actions: [
      { type: 'button', iconOnly: true, icon: 'jump', label: '定位到这条回复', act: 'hlGo', args: { a: '$.trajDetail.go' }, when: '$.trajDetail.go' },
      { type: 'button', iconOnly: true, icon: 'close', label: '收起详情', act: 'hlTrajClose', args: { mid: '$.trajMid' } },
    ],
  });
  assert.equal(empty.type, 'empty');
  assert.equal(empty.when, '$.trajNone');
  assert.equal(pdl.frags.trajList[1].row.act, 'hlTrajPick');
  assert.deepEqual(pdl.frags.trajList[1].row.args, { k: '@key', mid: '$.trajMid' });
  assert.equal(pdl.frags.trajList[0].items.length, 2, 'the title and a grow; no show-all for a turn tab');

  run("A.hlTrajPick({ k: 'first:p0' })");
  assert.equal(run("VM.hlTraj().trajDetail.go"), 'chat-here/first');
  run("A.hlTrajPick({ k: 'first:p0' })");
});

function runPanel(withSchedule = false) {
  const nav = consoleNav(true);
  mountConsolePlugin(nav, 'inbox');
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/rows.js', 'pdl/library/tabs.js');
  if (withSchedule) nav.run(readPlugin('schedule/console/view.mjs').replace('export default function', 'function mountSchedule'));
  nav.run(`const mountBackground = (() => {\n${readPlugin('background/console/view.mjs').replace('export default ', 'return ')}\n})();`);
  nav.run(`const mountCards = (() => {\n${readPlugin('cards/console/view.mjs').replace('export default ', 'return ')}\n})();`);
  nav.run(`
    document.visibilityState = 'hidden';
    const requests = [], replies = new Map(), handlers = new Map();
    const topicPath = (id, part) => '/api/topics/' + id + '/' + part;
    const jobsPath = (id, before) => '/api/jobs?topic=' + id + '&history=true&limit=21' + (before ? '&before=' + before : '');
    const tasksPath = (id) => '/api/schedule/tasks?topic=' + id;
    const quotaPath = (id) => '/api/adapters/echo/quota/state?member=' + id;
    const participant = (id, extra) => Object.assign({
      memberId: id, enabled: true, eligible: true, adopted: false, state: 'ended', sessionId: null,
      instance: null, turnCount: 0, unreadCount: 0, usage: null, sessions: [],
    }, extra);
    const member = (id, extra) => Object.assign({ id, name: id, handle: id, adapter: 'echo', options: {}, enabled: true, canReceive: true, kind: 'agent' }, extra);
    const reply = (path, value) => replies.set(path, () => value);
    const unavailable = (path, status = 404) => replies.set(path, () => Promise.reject(Object.assign(new Error(String(status)), { status })));
    const requested = (path) => requests.filter(r => r.path === path).length;
    hlFetch = (method, path, body) => {
      requests.push({ method, path, body });
      const make = replies.get(path);
      if (make) return Promise.resolve(make());
      if (path.endsWith('/state')) return Promise.resolve({ live: [], unread: [] });
      if (path.endsWith('/draft')) return Promise.resolve({ text: '' });
      return Promise.resolve([]);
    };
    hlFilesFor = hlDrawSoon = () => {};
    hlWorkbenchSourceRegion = () => null;
    function setInterval() {}
    class EventSource {
      addEventListener(name, fn) {
        if (!handlers.has(name)) handlers.set(name, []);
        handlers.get(name).push(fn);
      }
      removeEventListener(name, fn) {
        const list = handlers.get(name);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      }
    }
    function emit(name, data) { for (const fn of (handlers.get(name) || []).slice()) fn({ data: JSON.stringify(data) }); }
    function showPanel(key, pair = null) {
      S.panel = key;
      NAV.st.panel = key ? [{ f: key }] : [];
      navTabs('panel').split = pair;
      hlRunViewChanged();
      PLUG_INDEX.forEach(reg => reg.ui?.update?.());
      schedule?.update();
    }
    function expand(id) {
      foldRow({ l: hlRunMembersId(HL.topic), k: 'm:' + id });
      hlRunViewChanged();
    }
    function toggleSession(id, sessionId) {
      A.hlRunSessionToggle({ m: id, s: hlRunSessionKey(sessionId) });
      hlRunViewChanged();
    }
    const vm = () => VM.hlRun();
    const bgRun = () => VM['plugin:background/run']();
    const bgComposer = () => VM['plugin:background/composer']().items;
    const rows = (id) => vm().members.find(m => m.id === id);
    const session = (id, sessionId) => rows(id).sessions.find(s => s.sessionKey === hlRunSessionKey(sessionId));
    fixtureTopics(['first', 'second'].map(id => ({ id, title: id, tags: [], archivedAt: null, unreadCount: 0 })));
    hlListen();
    const bgFrag = ${readPlugin('background/console/pdl.json')};
    S.plugins.background = { installed: true, on: true };
    const bgReg = { name: 'background', revision: 'test', routes: [] };
    PLUG_INDEX.set('background', bgReg);
    PDL_PLUGIN_FRAGS.background = bgFrag;
    PDL_PLUGIN_LOADED.background = Promise.resolve();
    defineI18nPack(bgFrag.ns || 'background', bgFrag.i18n);
    hlPluginBind('background', bgReg, { default: mountBackground });
    const cardsFrag = ${readPlugin('cards/console/pdl.json')};
    S.plugins.cards = { installed: true, on: true };
    const cardsReg = { name: 'cards', revision: 'test', icon: '', routes: [] };
    PLUG_INDEX.set('cards', cardsReg);
    PDL_PLUGIN_FRAGS.cards = cardsFrag;
    PDL_PLUGIN_LOADED.cards = Promise.resolve();
    defineI18nPack(cardsFrag.ns || 'cards', cardsFrag.i18n);
    hlPluginBind('cards', cardsReg, { default: mountCards });
    const schedFrag = ${withSchedule ? readPlugin('schedule/console/pdl.json') : 'null'};
    if (schedFrag) {
      S.plugins.schedule = { installed: true, on: true };
      const schedReg = { name: 'schedule', revision: 'test', routes: [] };
      PLUG_INDEX.set('schedule', schedReg);
      PDL_PLUGIN_FRAGS.schedule = schedFrag;
      PDL_PLUGIN_LOADED.schedule = Promise.resolve();
      defineI18nPack(schedFrag.ns || 'schedule', schedFrag.i18n);
      hlPluginBind('schedule', schedReg, { default: mountSchedule });
    }
    const schedule = ${withSchedule} ? PLUG_INDEX.get('schedule').ui : null;
  `);
  return { ...nav, json: (source: string) => JSON.parse(nav.run('JSON.stringify(' + source + ')')) };
}

test('opening a session reads its steps and choosing the input row reads just that prompt', async () => {
  const { run } = runPanel();
  await run(`
    HL.members = [member('a')];
    const input = '/api/topics/first/turns/turn-one/input';
    const sessionKey = hlSessKey('a', 'session:s');
    const tracePath = hlTurnSessionPath({ id: 'first' }, 'a', 's') + '&detail=true';
    const body = { id: 'msg-one', from: { kind: 'member', id: 'a' }, content: '结果', seq: 1, createdAt: 2,
      parts: [{ type: 'text', text: '结果' }], turnId: 'turn-one' };
    const turn = { id: 'turn-one', replyId: body.id, memberId: 'a', sessionId: 's', startedAt: 1, endedAt: 2,
      status: 'completed', inputPreview: '输入摘录' };
    const trace = { ...turn, trace: { read: [], parts: [{ type: 'tool', name: 'echo', output: '工具完整结果' }] } };
    reply(topicPath('first', 'messages?view=floors&summary=true'), [body]);
    reply(topicPath('first', 'turns?summary=true'), [turn]);
    reply(tracePath, [trace]);
    reply(input, { inputText: '输入完整原文' });
    hlOpenTopic('first');
  `);
  await settlePanel();
  assert.equal(run('requested(tracePath) + requested(input)'), 0);
  run("A.hlRunTurnOpen({ mid: body.id, turnId: turn.id })");
  await settlePanel();
  assert.equal(run('VM.hlRun().hasTrajDetail'), false);
  assert.equal(run('VM.hlRun().traj.find(g => g.cur).id'), 'turn-one');
  assert.equal(run('requested(tracePath)'), 1);
  assert.equal(run('requested(input)'), 0);
  run("A.hlTrajPick({ mid: sessionKey, k: 'turn-one:p0' })");
  assert.equal(run('hlSessModel(sessionKey).trajDetail.output'), '工具完整结果');
  await run(`
    const refreshedTrace = Promise.withResolvers();
    reply(tracePath, refreshedTrace.promise);
    reply(topicPath('first', 'state?from=1&view=floors&summary=true'), {
      live: [], unread: [], messages: [body], turns: [turn], through: 1,
    });
    hlResyncTopic();
  `);
  assert.equal(run('requested(tracePath)'), 2);
  assert.equal(run('hlSessModel(sessionKey).trajDetail.output'), '工具完整结果');
  run('refreshedTrace.resolve([trace])');
  run("A.hlTrajPick({ mid: sessionKey, k: 'turn-one:in' })");
  await settlePanel();
  assert.equal(run('requested(input)'), 1);
  assert.equal(run('hlSessModel(sessionKey).trajDetail.pre'), '输入完整原文');
});

const settlePanel = () => new Promise<void>((resolve) => setImmediate(resolve));

test('execution context gauge renders plugin-supplied threshold marks and refreshes on member and plugin changes', async () => {
  const { run, json } = runPanel();
  await run(`
    HL.members = [member('a'), member('b')];
    const usage = { contextUsed: 120, contextSize: 200 };
    const mark = (at) => at == null ? undefined : { at, note: '（到 ' + at + '% 提醒记录进度）' };
    reply(topicPath('first', 'participants'), [
      participant('a', { usage, contextMark: mark(85) }),
      participant('b', { usage, contextMark: mark(85) }),
    ]);
    hlOpenTopic('first');
  `);
  await settlePanel();
  const gauge = (id: string) => json(`[rows('${id}').gauge.at, rows('${id}').gauge.tip, rows('${id}').gauge.aria,
    rows('${id}').kv.find(row => row.k === tc('hl.msg.kvContext')).v]`);
  const checks = (at: number | null) => {
    const hint = at == null ? '' : `（到 ${at}% 提醒记录进度）`;
    const tip = '上下文 60% · 120 / 200' + hint;
    return [at, tip, tip, '120 / 200' + hint];
  };
  assert.deepEqual(gauge('a'), checks(85));

  for (const [at, event] of [
    [50, "emit('members.changed', { id: 'a' })"],
    [50.5, "emit('members.changed', { id: 'a' })"],
    [null, "emit('members.changed', { id: 'a' })"],
    [70, "emit('plugin.changed', { name: 'handoff', kind: 'reloaded' })"],
    [null, "emit('plugin.changed', { name: 'handoff', kind: 'disabled' })"],
  ] as const) {
    run(`reply('/api/members', [member('a'), member('b')]);
         reply(topicPath('first', 'participants'), [
           participant('a', { usage: { contextUsed: 120, contextSize: 200 }, ${at == null ? '' : `contextMark: { at: ${at}, note: '（到 ${at}% 提醒记录进度）' }`} }),
           participant('b', { usage: { contextUsed: 120, contextSize: 200 }, contextMark: { at: 85, note: '（到 85% 提醒记录进度）' } }),
         ]);
         ${event};`);
    await settlePanel();
    assert.deepEqual(gauge('a'), checks(at));
    assert.deepEqual(gauge('b'), checks(85));
  }
});

test('console loads and reconnects inbox and cards purely over SSE without GET /api/inbox or GET /api/cards', async () => {
  const nav = runPanel();
  const { run, json } = nav;
  mountConsolePlugin(nav, 'cards');
  mountConsolePlugin(nav, 'inbox');
  run(`
    const inboxFrag = ${readPlugin('inbox/console/pdl.json')};
    reply('/api/members', []);
    reply('/api/config', { entries: [] });
    reply('/api/owner', { id: 'owner', kind: 'person', name: 'Owner', handle: 'me', enabled: true });
    reply('/api/drafts', []);
    reply('/api/notices', []);
    reply('/api/notices/muted', []);
    reply('/api/i18n', null);
    reply('/api/instances', []);
    reply('/api/plugins', [{ name: 'cards', state: 'started' }, { name: 'inbox', state: 'started' }]);
    reply('/api/console/pdl', { cards: Object.assign({ revision: 'test' }, cardsFrag), inbox: Object.assign({ revision: 'test' }, inboxFrag) });
    reply('/api/topics/navigation', { epoch: 'e1', treeVersion: 1, ancestors: [], pages: [{ parent: '', items: [], next: null }], total: 0, archiveCount: 0 });
  `);
  await run('hlLoadShared()');
  run(`
    emit('open', {});
    emit('console.pdl.changed', { plugin: 'cards' });
    emit('channel.updated', { topicId: 'first', ownerUnread: 1 });
  `);
  await settlePanel();
  assert.equal(run("requested('/api/inbox')"), 0);
  assert.equal(run("requested('/api/cards')"), 0);

  run(`
    const card = {
      id: 'msg_card_1', topicId: 'first', seq: 1, from: { kind: 'system', id: 'tester' }, to: ['owner'],
      replyTo: null, thread: null, attachments: [], content: 'Choose', status: null, turnId: null, retryOf: null, note: null, read: [], createdAt: 1,
      parts: [{ type: 'card', kind: 'choice', title: 'Pick one', rev: 0, state: 'pending', options: [{ id: '1', label: 'A' }] }],
    };
    const mention = { topicId: 'first', messageId: 'msg_inb_1', from: { kind: 'member', id: 'ann' }, mentioned: true, excerpt: 'hi', content: '@me hi', createdAt: 2 };
    emit('cards.changed', [card]);
    emit('inbox.changed', [mention, { ...mention, messageId: card.id }]);
  `);
  assert.deepEqual(json('hlAttentionItems().map(c => c.messageId)'), ['msg_card_1', 'msg_inb_1']);
  assert.deepEqual(json("VM['plugin:inbox/drawer']().groups.find(g => g.key === 'mentions').items.map(m => m.replyTo)"), ['msg_inb_1']);
  assert.equal(run("VM['plugin:inbox/drawer']().groups[0].items[0]?.deleteMid"), 'msg_card_1');
  assert.equal(run("BADGES[pdlEntry('plugin:inbox/open').badge]()"), 2);

  // Reconnecting after plugins were disabled while offline clears stale state without any GET.
  run("reply('/api/plugins', []); reply('/api/console/pdl', {}); emit('open', {})");
  await settlePanel();
  assert.deepEqual(json('hlAttentionItems()'), []);
  assert.equal(run("typeof VM['plugin:inbox/drawer']"), 'undefined');
  assert.equal(run("pdlEntry('plugin:inbox/open') == null"), true);
  assert.equal(run("requested('/api/inbox')"), 0);
  assert.equal(run("requested('/api/cards')"), 0);
  assert.equal(run("typeof hlOptionalList"), 'undefined');
  assert.equal(run("typeof hlCardsRead"), 'undefined');
  assert.equal(run("typeof hlCard"), 'undefined');
  assert.equal(run("typeof HLC"), 'undefined');
});

test('extension events refresh the installed list and the affected topic configuration', async () => {
  const nav = runPanel();
  const { run, json } = nav;
  mountConsolePlugin(nav, 'skills');
  mountConsolePlugin(nav, 'mcp');
  const fragments = Object.fromEntries(['skills', 'mcp'].map((id) => [id, { ...JSON.parse(readPlugin(id + '/console/pdl.json')), revision: 'test' }]));
  run(`
    const about = [];
    hlAboutRead = id => about.push(id);
    fixtureTopicAt(1).parentId = 'first';
    HL.topic = { id: 'second' };
    reply('/api/plugins', [{ name: 'skills', state: 'started' }, { name: 'mcp', state: 'started' }]);
    reply('/api/console/pdl', ${JSON.stringify(fragments)});
    reply('/api/mcp', { host: [], external: [] });
    reply('/api/skills', { skills: [] });
    go('mcp');
  `);
  await settlePanel();
  const beforeMcpReads = run("requested('/api/mcp')") as number;
  run(`
    emit('plugin.changed', { name: 'backend-only', kind: 'installed' });
    emit('mcp.changed', { name: 'docs', kind: 'added' });
    emit('skills.changed', { name: 'handbook', topicId: 'first', kind: 'selected' });
    emit('mcp.changed', { name: 'other', topicId: 'unrelated', kind: 'selected' });
  `);
  await settlePanel();
  assert.equal(run("requested('/api/plugins')"), 1);
  assert.equal(run("requested('/api/mcp')"), (beforeMcpReads as number) + 1);
  assert.deepEqual(json('about'), ['second', 'second'], 'only changes in the open topic or its sources refresh it');
});

test('topic plugin switches hide registered views and keep blocked skill controls inactive', async () => {
  const nav = runPanel();
  nav.load('pdl/engine/pdl-doc.js');
  nav.run(`
    fixtureTopics([
      { id: 'parent', title: 'Parent', archivedAt: null, deletedAt: null, caps: { 'view:route': true } },
      { id: 'child', title: 'Child', parentId: 'parent', archivedAt: null, deletedAt: null, caps: {} },
      { id: 'elsewhere', title: 'Elsewhere', archivedAt: null, deletedAt: null, caps: { 'view:route': true } },
    ]);
    HL.topic = { id: 'child', text: '' };
    const routeId = 'travel.route';
    hlPluginIndexApply([{ name: 'travel', state: 'started' }], {
      travel: { revision: 'test', topicViews: [{
        id: routeId, title: 'Route', places: ['main', 'panel'], cap: 'view:route', pluginCap: 'plugin:travel',
      }], views: { [routeId]: {} } },
    });
    const viewAvailability = (id) => [hlMainViewAllowed(routeId, id), hlPanelViewAllowed(routeId, id)];
    const switchId = 'plugin:travel';
    const caps = (on, own) => [
      { id: switchId, title: 'Travel', group: '插件', on, own },
      { id: 'skill:travel', title: 'travel', group: 'Skill', on, own: true, blockedByPlugin: !on },
    ];
    const capRow = (id, group) => {
      HU.capTab = group;
      return VM.hlTopicConfig().capGroups[0].items.find(item => item.id === id);
    };
    reply('/api/topics/child/about', { path: [{ id: 'parent' }, { id: 'child' }] });
    reply('/api/topics/child/caps', caps(false, null));
  `);
  assert.deepEqual(nav.json("viewAvailability('child')"), [true, true]);
  nav.run(`
    emit('topic.updated', {
      topic: { ...hlTopic('parent'), caps: { 'view:route': true, [switchId]: false } },
      capsChanged: [{ id: switchId, on: false }],
    });
  `);
  await settlePanel();
  assert.equal(nav.run("requested('/api/topics/child/caps')"), 1);
  assert.deepEqual(nav.json("viewAvailability('child')"), [false, false]);
  assert.deepEqual(nav.json("viewAvailability('elsewhere')"), [true, true]);
  assert.deepEqual(nav.json("capRow(switchId, 'g:插件')"), {
    id: 'plugin:travel', title: 'Travel', sub: '沿用上级', on: false, reset: false, blocked: false,
  });
  assert.deepEqual(nav.json("capRow('skill:travel', 'g:Skill')"), {
    id: 'skill:travel', title: 'travel', sub: '所属插件已在本主题关闭', on: false, reset: false, blocked: true,
  });
  nav.run("A.hlCapToggle({ id: 'skill:travel' });");
  assert.equal(nav.run("requests.some(r => r.method === 'PUT')"), false);
  nav.run(`
    hlRememberTopic({ ...hlTopic('child'), caps: { [switchId]: true } });
    HL.about.caps = caps(true, true);
  `);
  assert.deepEqual(nav.json("viewAvailability('child')"), [true, true]);
  nav.run("hlRememberTopic({ ...hlTopic('child'), caps: { [switchId]: true, 'view:route': false } });");
  assert.deepEqual(nav.json("viewAvailability('child')"), [false, false]);
  assert.equal(nav.run("capRow(switchId, 'g:插件').sub"), '本主题设置');
  assert.equal(nav.run("capRow(switchId, 'g:插件').reset"), true);
  await nav.run("A.hlCapReset({ id: switchId });");
  assert.deepEqual(nav.json("requests.find(r => r.method === 'PUT').body"), { id: 'plugin:travel', on: null });
});

test('the restart plugin declares its waiting inserts and the shell stays generic', () => {
  const fragment = JSON.parse(readPlugin('ops/console/pdl.json'));
  assert.deepEqual(fragment.inserts.slice(-2).map((insert: { id: string; anchor: string; at: string }) => [insert.id, insert.anchor, insert.at]), [
    ['composer-waiting', 'composer.lanes', 'after'],
    ['delivery-notice', 'main.chat', 'inside'],
  ]);
  assert.equal(fragment.popups['restart.waiting'].at, 'center');
  assert.equal(fragment.views['restart.waiting'].blocks[0].title, 't:ops.waitList');
  assert.ok(readPlugin('ops/plugin.yaml').includes('console: console/'));

  const pages = read('app/pages.js');
  const api = read('app/api.js');
  const plugins = read('app/plugins.js');
  const theme = JSON.stringify(pdl);
  for (const [name, source] of [['pages', pages], ['api', api], ['plugins', plugins], ['theme', theme]] as const) {
    assert.equal(source.includes('hlRestartDeliveryPending'), false, name);
    assert.equal(source.includes('hlRestartWaiting'), false, name);
    assert.equal(source.includes('restart.changed'), false, name);
    assert.equal(source.includes('hl.restart.'), false, name);
    assert.equal(source.includes('/api/host/restart'), false, name);
  }
});

test('the restart console fragment reads its status once and waits on restart events', async () => {
  const { run } = runPanel();
  run(readPlugin('ops/console/view.mjs').split('export default function')[0] + '\nconst mountRestart = restartView;');
  await run(`
    globalThis.fetch = async () => ({ status: 404 });
    const restartReads = () => requests.filter(r => r.method === 'GET' && r.path === '/api/host/restart').length;
    const restartFragment = ${readPlugin('ops/console/pdl.json')};
    defineI18nPack('ops', restartFragment.i18n);
    const restartMember = (id, extra) => Object.assign({ id, name: id, handle: id, adapter: 'echo', options: {}, enabled: true, canReceive: true, kind: 'agent' }, extra);
    const restart = mountRestart({
      key(name) { return 'plugin:ops/' + name; },
      request: hlFetch,
      io: hlIo,
      signal: new AbortController().signal,
      t: function (k) { return 't:' + k; },
      tText: function (k) { return 't:' + k; },
      dialog(spec) { return dialog(spec); },
      fail: hlFail,
      shown: () => false,
      render: () => render(true),
      vm: vmRead,
      owner: () => HL.owner,
      topic: hlPluginTopicSnapshot,
      topicById: hlTopic,
      toast: toast,
      closePop: popClose,
    });
    for (const [id, model] of Object.entries(restart.models)) VM['plugin:ops/' + id] = model;
    for (const [id, act] of Object.entries(restart.actions)) A['plugin:ops/' + id] = act;
    for (const [event, listen] of Object.entries(restart.events)) plugEvents.addEventListener(event, e => listen(JSON.parse(e.data)));
    const path = topicPath('first', 'state');
    const pending = { messageId: 'older-owner-message', memberId: 'agy', from: { kind: 'member', id: 'owner' } };
    const memberMessage = { messageId: 'member-message', memberId: 'agy', from: { kind: 'member', id: 'astra' } };
    const saved = [pending, memberMessage];
    const shows = () => !!VM['plugin:ops/delivery']()?.show;
    HL.members = [restartMember('agy')];
    reply('/api/host/restart', { supervised: true, checking: false, waiting: null });
    reply(path, { live: [], unread: saved });
    reply(path + '?from=1&view=floors&summary=true', { live: [], unread: saved, messages: [], through: 0, turns: [] });
    hlOpenTopic('first');
  `);
  await settlePanel();
  assert.equal(run('restartReads()'), 1, 'mounting reads the restart status once');

  run("emit('restart.changed', { waiting: { holding: false } })");
  await settlePanel();
  assert.equal(run('shows()'), false, 'waiting for an idle moment does not pause delivery');
  assert.equal(run("!!VM['plugin:ops/composer']()"), false);
  assert.equal(run('restartReads()'), 1);

  run("emit('restart.changed', { waiting: { holding: true, detail: { text: '等成员停下', actions: [] } } })");
  await settlePanel();
  assert.equal(run('shows()'), true, 'the unread sender is known even when the message is outside the loaded history');
  assert.equal(run("!!VM['plugin:ops/composer']()"), true);
  run("hlTopic('first').members = ['someone-else']");
  assert.equal(run('shows()'), false, 'a recipient outside the topic list cannot take the message');
  run("hlTopic('first').members = []; HL.members[0].enabled = HL.members[0].canReceive = false");
  assert.equal(run('shows()'), false, 'a disabled recipient cannot take the message');
  run(`
    HL.members[0].enabled = HL.members[0].canReceive = true;
    const turn = { topicId: 'first', messageId: 'reply', memberId: 'agy', startedAt: 1000, parts: [] };
    emit('turn.started', { turn });
  `);
  assert.equal(run('shows()'), false, 'the running turn already explains activity in the topic');
  run("delete HL.topic.live.reply; emit('message.deleted', { topicId: 'first', id: pending.messageId })");
  assert.equal(run('shows()'), false, 'another member\'s unread message is insufficient');

  run(`
    const next = { ...pending, messageId: 'next-owner-message' };
    reply(path, { live: [], unread: [next] });
    reply(path + '?from=1&view=floors&summary=true', { live: [], unread: [next], messages: [], through: 0, turns: [] });
    emit('channel.updated', { topicId: 'first', ownerUnread: 0 });
  `);
  await settlePanel();
  assert.equal(run('shows()'), true);
  run("emit('open', {})");
  await settlePanel();
  assert.equal(run('shows()'), true, 'the mounted fragment does not re-read or reset the status when the stream reconnects');
  assert.equal(run('restartReads()'), 1);
  run("emit('restart.changed', { waiting: null })");
  assert.equal(run('shows()'), false, 'clearing the status removes the hold');
  assert.equal(run("!!VM['plugin:ops/composer']()"), false);
});

async function restartRacePanel() {
  const panel = runPanel();
  const { run } = panel;
  run(readPlugin('ops/console/view.mjs').split('export default function')[0] + '\nconst mountRestart = restartView;');
  await run(`
    globalThis.fetch = async () => ({ status: 404 });
    const restartFragment = ${readPlugin('ops/console/pdl.json')};
    defineI18nPack('ops', restartFragment.i18n);
    const restartGet = Promise.withResolvers();
    const restart = mountRestart({
      key(name) { return 'plugin:ops/' + name; },
      request: hlFetch,
      io: hlIo,
      signal: new AbortController().signal,
      t: function (k) { return 't:' + k; },
      tText: tcText,
      dialog(spec) { return dialog(spec); },
      fail: hlFail,
      shown: () => false,
      render: () => render(true),
      vm: vmRead,
      owner: () => HL.owner,
      topic: hlPluginTopicSnapshot,
      topicById: hlTopic,
      toast: toast,
      closePop: popClose,
    });
    for (const [id, model] of Object.entries(restart.models)) VM['plugin:ops/' + id] = model;
    for (const [event, listen] of Object.entries(restart.events)) plugEvents.addEventListener(event, e => listen(JSON.parse(e.data)));
    const path = topicPath('first', 'state');
    const pending = { messageId: 'owner-message', memberId: 'agy', from: { kind: 'member', id: 'owner' } };
    const saved = [pending];
    const raceMember = { id: 'agy', name: 'agy', handle: 'agy', adapter: 'echo', options: {}, enabled: true, canReceive: true, kind: 'agent' };
    const shows = () => !!VM['plugin:ops/delivery']()?.show;
    const button = () => !!VM['plugin:ops/composer']();
    HL.members = [raceMember];
    replies.set('/api/host/restart', () => restartGet.promise);
    reply(path, { live: [], unread: saved });
    reply(path + '?from=1&view=floors&summary=true', { live: [], unread: saved, messages: [], through: 0, turns: [] });
    hlOpenTopic('first');
  `);
  await settlePanel();
  return panel;
}

test('a restart event delivered before the initial status read is not overwritten by an empty reply', async () => {
  const { run } = await restartRacePanel();
  run("emit('restart.changed', { waiting: { holding: true, detail: { text: '等成员停下', actions: [] } } })");
  await settlePanel();
  assert.equal(run('button()'), true);
  assert.equal(run('shows()'), true);
  run("restartGet.resolve({ supervised: true, checking: false, waiting: null })");
  await settlePanel();
  await settlePanel();
  assert.equal(run('button()'), true, 'the late empty GET does not hide the button');
  assert.equal(run('shows()'), true, 'the late empty GET does not hide the delivery notice');
});

test('a restart clear delivered before the initial status read is not overwritten by an old waiting reply', async () => {
  const { run } = await restartRacePanel();
  run("emit('restart.changed', { waiting: null })");
  await settlePanel();
  assert.equal(run('button()'), false);
  assert.equal(run('shows()'), false);
  run("restartGet.resolve({ supervised: true, checking: false, waiting: { holding: true, detail: { text: '旧状态', actions: [] } } })");
  await settlePanel();
  await settlePanel();
  assert.equal(run('button()'), false, 'the late old GET does not restore the button');
  assert.equal(run('shows()'), false, 'the late old GET does not restore the delivery notice');
});

test('the restart waiting dialog follows the waiting detail and its actions call the restart operation', async () => {
  const { run } = runPanel();
  run(readPlugin('ops/console/view.mjs').split('export default function')[0] + '\nconst mountRestart = restartView;');
  await run(`
    const restartFragment = ${readPlugin('ops/console/pdl.json')};
    defineI18nPack('ops', restartFragment.i18n);
    const restartClosed = [];
    popClose = key => restartClosed.push(key);
    const restart = mountRestart({
      key(name) { return 'plugin:ops/' + name; },
      request: hlFetch,
      io: hlIo,
      signal: new AbortController().signal,
      t: function (k) { return 't:' + k; },
      tText: tcText,
      dialog(spec) { return dialog(spec); },
      fail: hlFail,
      shown: () => false,
      render: () => render(true),
      vm: vmRead,
      owner: () => HL.owner,
      topic: hlPluginTopicSnapshot,
      topicById: hlTopic,
      toast: toast,
      closePop: popClose,
    });
    for (const [id, model] of Object.entries(restart.models)) VM['plugin:ops/' + id] = model;
    for (const [id, act] of Object.entries(restart.actions)) A['plugin:ops/' + id] = act;
    for (const [event, listen] of Object.entries(restart.events)) plugEvents.addEventListener(event, e => listen(JSON.parse(e.data)));
    reply('/api/host/restart', { supervised: true, checking: false, waiting: null });
    reply('DELETE /api/host/restart', { ok: true });
    reply('POST /api/host/restart/choose', { ok: true });
  `);
  await settlePanel();
  run(`
    emit('restart.changed', { waiting: { phase: 'pending', holding: false, detail: {
      text: '待重启', actions: [{ label: '稍后', method: 'POST', path: '/api/host/restart/choose', body: { choice: 'later' } }],
    } } });
    const laterAction = VM['plugin:ops/waiting']().actions[0];
    A['plugin:ops/act'](laterAction);
  `);
  await settlePanel();
  assert.equal(run("requests.some(r => r.method === 'POST' && r.path === '/api/host/restart/choose')"), true);
  run("emit('restart.changed', { waiting: { phase: 'snoozed', holding: false, detail: null } })");
  assert.equal(run("VM['plugin:ops/composer']()"), null, 'snoozing hides the composer entry');
  assert.equal(run("VM['plugin:ops/waiting']()"), null, 'snoozing clears the wait list');
  assert.deepEqual(run('JSON.stringify(restartClosed)'), JSON.stringify(['restart.waiting']));
  run(`
    emit('restart.changed', { waiting: { holding: false, detail: {
      text: '**成员都停下后会重启**\\n\\n- ann 在「one」里的回合\\n- 人 · 改好了',
      actions: [
        { label: '取消', method: 'DELETE', path: '/api/host/restart' },
        { label: '不等，现在重启', method: 'POST', path: '/api/host/restart', body: { force: true }, danger: true,
          confirm: { title: '不等，现在重启？', ok: '现在重启', text: '宿主将立即重启。' } },
      ],
    } } })
  `);
  assert.equal(run("VM['plugin:ops/waiting']().text"), '**成员都停下后会重启**\n\n- ann 在「one」里的回合\n- 人 · 改好了');
  assert.equal(run("JSON.stringify(VM['plugin:ops/waiting']().actions.map(action => [action.label, action.danger]))"), JSON.stringify([['取消', false], ['不等，现在重启', true]]));
  run("A['plugin:ops/act'](VM['plugin:ops/waiting']().actions[0])");
  await settlePanel();
  assert.equal(run("requests.some(r => r.method === 'DELETE' && r.path === '/api/host/restart')"), true);
  run("A['plugin:ops/act'](VM['plugin:ops/waiting']().actions[1])");
  assert.equal(run("JSON.stringify([S.dialog.title, S.dialog.ok, S.dialog.danger])"), JSON.stringify(['不等，现在重启？', '现在重启', true]), 'dangerous choices ask first');
  run("emit('restart.changed', { waiting: null })");
  assert.equal(run('JSON.stringify(restartClosed)'), JSON.stringify(['restart.waiting', 'restart.waiting']), 'clearing the restart closes the waiting dialog');
});

test('execution reads topic-scoped background commands and schedules only while its tab or split pane is open', async () => {
  const { run, json } = runPanel(true);
  await run(`
    reply(jobsPath('second'), [
      { id: 'running', status: 'running', topicId: 'second', memberId: 'a', command: 'wait', runningFor: '12s' },
      { id: 'complete', status: 'completed', topicId: 'second', memberId: 'a', command: 'finish', code: 0, durationMs: 4000,
        messageId: 'job-reply', address: 'chat-second/job-reply' },
      { id: 'interrupted', status: 'failed', topicId: 'second', memberId: 'a', command: 'prepare', error: '宿主重启，命令中断' },
    ]);
    const task = { id: 'due', topicId: 'second', op: 'instances.job_start', about: 'Build', args: { topicId: 'second' }, enabled: true, when: { kind: 'once' }, next: Date.now() };
    reply(tasksPath('second'), [task, { ...task, id: 'off', enabled: false }, { ...task, id: 'elsewhere', topicId: 'first' }]);
    (async () => {
      await hlOpenTopic('first');
      showPanel('overview');
      await hlOpenTopic('second');
      hlRunViewChanged();
      emit('background.changed', { topicId: 'second' });
      emit('schedule.changed', {});
    })();
  `);
  assert.deepEqual(json("requests.filter(r => r.path.startsWith('/api/jobs') || r.path.startsWith('/api/schedule/tasks'))"), []);
  run("showPanel('overview', { left: 'overview', right: 'run' }); hlRunViewChanged()");
  await settlePanel();
  assert.equal(run("requested(jobsPath('second'))"), 1);
  assert.equal(run("requested(tasksPath('second'))"), 1);
  assert.deepEqual(json('bgRun().jobs.map(j => [j.id, j.tone, j.canStop, j.go])'), [
    ['running', 'run', true, ''], ['complete', 'ok', false, 'chat-second/job-reply'], ['interrupted', 'danger', false, ''],
  ]);
  assert.match(run('bgRun().jobs[0].sub'), /运行中.*已运行 12s/);
  assert.match(run('bgRun().jobs[1].sub'), /用时 4 秒.*退出码 0/);
  assert.match(run('bgRun().jobs[2].sub'), /宿主重启，命令中断/);
  assert.deepEqual(json('schedule.models.hlScheduleRun().tasks.map(t => t.id)'), ['due']);

  run("emit('background.changed', { topicId: 'first' }); emit('message.deleted', { id: 'job-reply', topicId: 'second' })");
  assert.equal(run("requested(jobsPath('second'))"), 1);
  assert.equal(run('bgRun().jobs[1].go'), '');
  assert.match(run('bgRun().jobs[1].sub'), /完成消息已删除/);
  run("emit('background.changed', { topicId: 'second' })");
  await settlePanel();
  assert.equal(run('bgRun().jobs[1].go'), '', 'a read that still contains the deleted address cannot restore it');
  assert.equal(run("requested(tasksPath('second'))"), 1);

  run("unavailable(tasksPath('second')); emit('schedule.changed', {})");
  await settlePanel();
  assert.equal(run('bgRun().jobs.length'), 3);
  assert.deepEqual(json('schedule.models.hlScheduleRun().tasks'), []);
  run("reply(tasksPath('second'), [task]); emit('schedule.changed', {}); unavailable(jobsPath('second')); emit('background.changed', { topicId: 'second' })");
  await settlePanel();
  assert.deepEqual(json('bgRun().jobs'), []);
  assert.deepEqual(json('schedule.models.hlScheduleRun().tasks.map(t => t.id)'), ['due']);

  run("showPanel(null, { left: 'overview', right: 'run' }); emit('background.changed', { topicId: 'second' }); emit('schedule.changed', {})");
  assert.equal(run("requested(jobsPath('second'))"), 3);
  assert.equal(run("requested(tasksPath('second'))"), 3);
});

test('the composer discovers every running job without history and discards superseded summaries', async () => {
  const { run, json } = runPanel();
  await run(`
    const livePath = '/api/jobs?topic=first';
    const work = { id: 'job1', topicId: 'first', messageId: 'msg1', status: 'running', command: 'build', note: 'Build release', startedAt: 11 };
    const service = { ...work, id: 'job2', messageId: 'msg2', command: 'serve', note: '', service: true, startedAt: 8 };
    HL_NAV.state.apply([{ type: 'set', path: ['first'], group: 'tree', values: { runningJobs: 2 } }]);
    reply(livePath, [work, service]);
    hlOpenTopic('first');
  `);
  run("showPanel('overview'); hlRunViewChanged()");
  await settlePanel();
  assert.deepEqual(json('bgComposer().map(j => [j.mid, j.label])'), [
    ['msg2', 'serve'], ['msg1', 'Build release'],
  ]);
  assert.equal(run("requested(jobsPath('first'))"), 0);
  run(`
    const stale = Promise.withResolvers();
    replies.set(livePath, () => stale.promise);
    emit('background.changed', { topicId: 'first', status: 'running' });
    reply(livePath, [service]);
    emit('background.changed', { topicId: 'first', status: 'completed' });
    stale.resolve([work, service]);
  `);
  await settlePanel();
  assert.deepEqual(json('bgComposer().map(j => j.mid)'), ['msg2']);
  await run("hlOpenTopic('second')");
  assert.deepEqual(json('bgComposer()'), []);
});

test('service readiness stays live in the composer and execution history until the terminal push', async () => {
  const { run, json, load } = runPanel();
  load('pdl/library/icons.js', 'pdl/library/identity.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js',
    'pdl/library/capsules.js', 'pdl/library/blocks.js');
  await run(`
    HL.members = [{ id: 'background', kind: 'plugin', name: '后台任务', handle: 'background', icon: 'terminal', enabled: true }];
    const livePath = '/api/jobs?topic=first';
    let service = { id: 'preview', topicId: 'first', messageId: 'card', address: 'chat-first/card',
      command: 'serve', note: 'Preview', memberId: 'ann', service: true, startedAt: 1000, status: 'starting' };
    const done = Array.from({ length: 21 }, (_, i) => ({ id: 'past'+i, topicId: 'first', status: 'completed' }));
    HL_NAV.state.apply([{ type: 'set', path: ['first'], group: 'tree', values: { runningJobs: 1 } }]);
    reply(livePath, [service]);
    hlOpenTopic('first');
  `);
  run("showPanel('overview')");
  await settlePanel();
  assert.deepEqual(json('bgComposer().map(j => [j.mid, j.live, j.label])'), [
    ['card', 'spawning', run("tc('wsBackground.jStarting')") + ' · Preview'],
  ]);
  const startingHtml = run(`pvControl({ type: 'capsules', from: [bgFrag.inserts[0].node] }, {}, {})`) as string;
  assert.match(startingHtml, /class="avatar av-m run" data-kind="plugin" data-shape="square" data-status="spawning"/);
  assert.doesNotMatch(startingHtml, /class="dot"/);
  assert.equal(run("requested(jobsPath('first'))"), 0);
  run("replies.set(jobsPath('first'), () => [service, ...done]); showPanel('run')");
  await settlePanel();
  assert.equal(run('bgRun().jobs.length'), 21);
  assert.equal(run('bgRun().moreJobs'), true);
  assert.equal(run("bgRun().jobs[0].sub.includes(tc('wsBackground.jStarting')) && bgRun().jobs[0].canStop"), true);
  run("service = { ...service, status: 'running', readyAt: 3000 }; emit('background.changed', {topicId:'first', status:'running', readyAt:3000})");
  await settlePanel();
  assert.equal(run("bgComposer()[0].live"), 'streaming');
  assert.equal(run("bgComposer()[0].label.includes(tc('wsBackground.jReady'))"), true);
  const runningHtml = run(`pvControl({ type: 'capsules', from: [bgFrag.inserts[0].node] }, {}, {})`) as string;
  assert.match(runningHtml, /class="avatar av-m run" data-kind="plugin" data-shape="square" data-status="streaming"/);
  assert.doesNotMatch(runningHtml, /class="dot"/);
  const staticPluginHtml = run(`whoAva('background', { size: 'm', tip: false })`) as string;
  assert.match(staticPluginHtml, /class="avatar av-m" data-kind="plugin" data-shape="square"/);
  assert.doesNotMatch(staticPluginHtml, /data-status=/);
  assert.equal(run("bgRun().jobs[0].sub.includes(tc('wsBackground.readyIn', hlTook(2000)))"), true);
  assert.equal(run("bgRun().jobs[0].go"), 'chat-first/card');
  run("service = { ...service, status: 'failed' }; emit('background.changed', {topicId:'first', status:'failed'})");
  await settlePanel();
  assert.deepEqual(json('bgComposer()'), []);
  assert.equal(run('bgRun().jobs[0].canStop'), false);
});

test('execution fetches job history on demand, retries a failed page and preserves opened pages across a push', async () => {
  const { run, json } = runPanel();
  await run(`
    const historyJobs = Array.from({ length: 45 }, (_, i) => ({ id: 'j' + i, status: 'completed', topicId: 'first', command: 'command ' + i }));
    const liveJob = { id: 'active', status: 'running', topicId: 'first', command: 'running' };
    reply(jobsPath('first'), [liveJob, ...historyJobs.slice(0, 21)]);
    reply(jobsPath('first', 'j19'), historyJobs.slice(20, 41));
    reply(jobsPath('first', 'j39'), historyJobs.slice(40));
    (async () => { await hlOpenTopic('first'); showPanel('run'); })();
  `);
  await settlePanel();
  assert.equal(run('bgRun().jobs.length'), 21);
  assert.equal(run('bgRun().moreJobs'), true);
  assert.equal(run("requested(jobsPath('first', 'j19'))"), 0);
  const bgPdlText = readPlugin('background/console/pdl.json');
  assert.match(bgPdlText, /"act":\s*"plugin:background\/moreJobs"/);
  await run("Promise.all([A['plugin:background/moreJobs'](), A['plugin:background/moreJobs']()])");
  assert.equal(run("requested(jobsPath('first', 'j19'))"), 1);
  assert.equal(run('bgRun().jobs.length'), 41);
  run("unavailable(jobsPath('first', 'j39'))");
  await run("A['plugin:background/moreJobs']()");
  assert.equal(run('bgRun().moreJobs'), true);
  assert.equal(run('bgRun().loadingJobs'), false);
  assert.equal(run('bgRun().jobs.length'), 41);
  run("reply(jobsPath('first', 'j39'), historyJobs.slice(40))");
  await run("A['plugin:background/moreJobs']()");
  assert.equal(run('bgRun().moreJobs'), false);
  assert.equal(run('bgRun().jobs.length'), 46);
  run(`
    liveJob.status = 'completed';
    reply(jobsPath('first'), [liveJob, ...historyJobs.slice(0, 20)]);
    reply(jobsPath('first', 'j18'), historyJobs.slice(19, 40));
    reply(jobsPath('first', 'j38'), historyJobs.slice(39));
    emit('background.changed', { topicId: 'first' });
  `);
  await settlePanel();
  assert.deepEqual(json('bgRun().jobs.map(j => j.id)'), ['active', ...Array.from({ length: 45 }, (_, i) => 'j' + i)]);
  assert.equal(run('bgRun().moreJobs'), false);
  assert.equal(run('bgRun().jobs[0].canStop'), false);
});

test('execution ignores a late history page after switching topics and can locate an older job on demand', async () => {
  const { run } = runPanel();
  await run(`
    const jobs = Array.from({ length: 24 }, (_, i) => ({ id: 'j' + i, status: 'completed', topicId: 'first', command: 'command ' + i }));
    const slow = Promise.withResolvers();
    reply(jobsPath('first'), jobs.slice(0, 21));
    reply(jobsPath('first', 'j19'), slow.promise);
    (async () => { await hlOpenTopic('first'); showPanel('run'); })();
  `);
  await settlePanel();
  run("A['plugin:background/moreJobs']()");
  await run("hlOpenTopic('second')");
  run("slow.resolve(jobs.slice(20)); showPanel('run')");
  await settlePanel();
  assert.equal(run('bgRun().jobs.length'), 0);
  await run("hlOpenTopic('first')");
  await run("hlTopicQueryHandler('job')({ topicId: 'first', value: 'j22' })");
  assert.equal(run("bgRun().jobs.some(j => j.id === 'j22')"), true);
  assert.equal(run('bgRun().moreJobs'), false);
});

test('execution distinguishes unavailable participants from an empty list and discards earlier snapshots', async () => {
  const { run, json } = runPanel();
  await run(`
    HL.members = [member('adopted'), member('only-addressable')];
    const initial = Promise.withResolvers();
    reply(topicPath('first', 'participants'), initial.promise);
    hlOpenTopic('first');
  `);
  assert.match(run('vm().participantsMessage'), /正在读取/);
  await run(`
    reply(topicPath('first', 'participants'), [participant('adopted', { state: 'idle', adopted: true, sessionId: 'imported', unreadCount: 2 })]);
    hlParticipantsRead(HL.topic);
  `);
  run("initial.resolve([participant('only-addressable')])");
  await settlePanel();
  assert.deepEqual(json('vm().members.map(m => m.id)'), ['adopted']);
  assert.match(run("rows('adopted').doing"), /空闲.*已导入/);
  assert.doesNotMatch(run("rows('adopted').doing"), /条未读/);
  assert.equal(run("rows('adopted').kv.find(kv => kv.k === '回合').v"), '0 轮');

  await run(`
    const late = Promise.withResolvers();
    reply(topicPath('first', 'participants'), late.promise);
    hlParticipantsRead(HL.topic);
    unavailable(topicPath('second', 'participants'));
    reply(topicPath('second', 'messages?summary=true'), [{ id: 'handover', seq: 1, from: { kind: 'member', id: 'only-addressable' }, to: [] }]);
    hlOpenTopic('second');
  `);
  run("late.resolve([participant('adopted')])");
  await settlePanel();
  assert.match(run('vm().participantsMessage'), /暂时无法读取/);
  assert.deepEqual(json('vm().members'), []);
  run("reply(topicPath('second', 'participants'), []); emit('channel.updated', { topicId: 'second', ownerUnread: 0 })");
  await settlePanel();
  assert.match(run('vm().participantsMessage'), /还没有成员参与/);
  assert.deepEqual(json('vm().members'), []);
  assert.equal(run("hlMentionItems('').length"), 2);
});

test('the all-mention shortcut uses eligible participants in the current topic', () => {
  const { run } = consoleNav(true);
  const group = (q: string) => JSON.parse(run(`JSON.stringify(hlMentionItems(${JSON.stringify(q)}).find(m => m.group)?.group.map(m => m.id) || [])`));
  run(`
    const triplet = ['ann', 'bob', 'pat'];
    HL.members = triplet.concat('extra').map(id => ({ id, name: id, handle: id, adapter: 'echo', enabled: true, canReceive: true }));
    HL.topic = null;
  `);
  assert.deepEqual(group(''), []);
  run(`
    fixtureTopics([{ id: 'current', members: triplet }]);
    HL.topic = { id: 'current', messages: [{ from: { kind: 'member', id: 'ann' }, to: [] }], live: {} };
  `);
  assert.deepEqual(group('a'), []);
  run("HL.topic.live.x = { memberId: 'bob' }");
  assert.deepEqual(group('al'), ['ann', 'bob']);
  run("HL.topic.participants = ['pat', 'extra', 'ann', 'bob'].map(memberId => ({ memberId }))");
  for (const q of ['', 'a', 'al', 'all']) assert.deepEqual(group(q), ['ann', 'bob', 'pat']);
  assert.deepEqual(group('alligator'), []);
  run("HL.members.find(m => m.id === 'bob').canReceive = false");
  assert.deepEqual(group('all'), ['ann', 'pat']);
  run("HL.topic.participants.find(p => p.memberId === 'pat').removed = true");
  assert.deepEqual(group('all'), []);
});

test('expanded execution rows fetch member history, retain real reply addresses, and keep session actions distinct', async () => {
  const { run, json } = runPanel();
  await run(`
    HL.members = [member('recent'), member('sealed')];
    HLP.adapters = [{ name: 'echo', capabilities: { quota: false } }];
    const historyPath = topicPath('first', 'turns?memberId=old&withoutSession=true&limit=50&summary=true');
    const oldTurn = { memberId: 'old', replyId: 'old-reply', status: 'completed', inputText: '原始输入', startedAt: 1000, endedAt: 2000 };
    const oldMessage = { id: 'old-reply', seq: 1, createdAt: 2000, from: { kind: 'member', id: 'old' }, content: '很早的回复', parts: [] };
    const recent = { messageId: 'live-reply', memberId: 'recent', startedAt: 6000, parts: [{ type: 'text', text: '当前回复' }] };
    const history = Promise.withResolvers();
    reply(historyPath, history.promise);
    reply(topicPath('first', 'participants'), [
      participant('recent', { state: 'running', turnCount: 1, sessionId: 'recent-session', sessions: [
        { kind: 'current', sessionId: 'recent-session', turnCount: 1, firstAt: 6000, lastAt: 6000 },
      ] }),
      participant('sealed', { state: 'sealed' }),
      participant('old', { turnCount: 1, removed: true, enabled: false, eligible: false, sessions: [
        { kind: 'unknown', sessionId: null, turnCount: 1, firstAt: 1000, lastAt: 2000 },
      ] }),
    ]);
    reply(topicPath('first', 'state'), { live: [recent], unread: [] });
    hlOpenTopic('first');
  `);
  await settlePanel();
  run("showPanel('run')");
  assert.equal(run('requested(historyPath)'), 0);
  assert.deepEqual(json('vm().members.map(m => [m.id, m.canStop, m.canSeal])'), [
    ['recent', true, true], ['sealed', false, false], ['old', false, false],
  ]);
  assert.equal(run("rows('sealed').doing"), '会话已封存');
  assert.match(run("rows('old').doing"), /已移除/);
  assert.equal(run("rows('old').kv.find(kv => kv.k === '回合').v"), '1 轮');
  run("expand('old'); toggleSession('old', null); hlRunViewChanged(); history.resolve([oldTurn, oldTurn])");
  await settlePanel();
  assert.equal(run('requested(historyPath)'), 1);
  assert.deepEqual(json("session('old', null).turns.map(t => [t.mid, t.go])"), [['old-reply', 'chat-first/old-reply']]);
  assert.deepEqual(json("session('recent', 'recent-session').turns.map(t => [t.mid, t.go])"), [['live-reply', 'chat-first/live-reply']]);

  await run(`
    HL.topic.more = true;
    HL.topic.before = 200;
    reply(topicPath('first', 'messages?view=floors&before=200&summary=true'), [oldMessage]);
    A.hlRunTurnOpen({ mid: 'old-reply' });
  `);
  assert.equal(run('VM.hlChat().traj[0].mid'), 'old-reply');
  assert.match(run("VM.hlChat().traj[0].items.map(x => x.text).join(' ')"), /原始输入.*很早的回复/);
  const sess = run("hlSessKey('old','unknown')");
  assert.equal(run('S.panel'), 'run');
  assert.equal(run('HU.runSessionKey'), sess);
  assert.equal(run('VM.hlRun().sessionPane'), true);
  assert.match(run('VM.hlRun().sessionTitle'), / · /);
  assert.equal(run("rtTabs('panel').filter(t => t.k.indexOf('sess:') === 0).length"), 0, 'the session is a pane, not a new tab');
  await run("A.hlRunTurnOpen({ mid: 'old-reply' })");
  assert.equal(run('S.panel'), 'run');
  assert.equal(run('HU.runSessionKey'), sess);
  assert.equal(run("rtTabs('panel').filter(t => t.k.indexOf('sess:') === 0).length"), 0, 'opening it again still makes no session tab');

  run("globalThis.__toasts = []; toast = (msg) => __toasts.push(msg); reply(topicPath('first', 'seal'), { sessionId: 's_1' })");
  await run("A.hlSeal({ id: 'recent' })");
  assert.equal(run('S.dialog'), null, 'sealing from the execution panel does not open a confirmation dialog');
  assert.deepEqual(
    json("requests.filter(r => r.method === 'POST' && r.path === topicPath('first', 'seal')).map(r => r.body)"),
    [{ memberId: 'recent' }],
  );
  assert.deepEqual(json('__toasts'), ['已封存 recent 的会话']);
  run("fixtureTopicAt(0).archivedAt = 1");
  assert.equal(run("rows('recent').canStop || rows('recent').canSeal"), false);
});

test('keys quota pump caps visible member reads, aborts them on route exit, and resumes on return', async () => {
  const nav = consoleNav(true);
  nav.run(`
    Object.assign(PDL_VIEWS, pdl.views);
    HL.members = Array.from({ length: 7 }, (_, i) => ({ id: 'm' + i, name: 'm' + i, handle: 'm' + i, adapter: 'echo', key: '', options: {}, enabled: true }));
    const markers = HL.members.map((m) => ({ id: m.id, getAttribute: (name) => name === 'data-quota-member' ? m.id : null, getClientRects: () => [{}] }));
    document.querySelectorAll = (selector) => selector === '[data-quota-member]' ? markers : [];
    globalThis.IntersectionObserver = class {
      constructor(cb) { this.cb = cb; this.observed = new Set(); }
      observe(el) {
        this.observed.add(el);
        queueMicrotask(() => { if (this.observed.has(el)) this.cb([{ target: el, isIntersecting: true }]); });
      }
      unobserve(el) { this.observed.delete(el); }
      disconnect() { this.observed.clear(); }
    };
    globalThis.render = () => {};
    globalThis.hlDrawSoon = () => {};
    globalThis.__quotaRequests = [];
    globalThis.__aborted = [];
    globalThis.__signals = [];
    globalThis.__allRequests = [];
    globalThis.hlFetch = (method, path, body, signal) => {
      __allRequests.push(method + ' ' + path);
      if (path === '/api/adapters') return Promise.resolve([{ name: 'echo', capabilities: { quota: true } }]);
      if (path.includes('/quota/state?member=')) {
        __quotaRequests.push(path);
        __signals.push(signal);
        return new Promise((resolve, reject) => {
          signal?.addEventListener('abort', () => { __aborted.push(path); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
        });
      }
      return Promise.resolve([]);
    };
  `);
  mountConsolePlugin(nav, 'keys');
  nav.run("PAGES.members = PAGES.members || (() => {}); go('members')");
  await nav.run("(PLUG_INDEX.get('keys').ui.update(), new Promise(resolve => setTimeout(resolve, 10)))");
  assert.equal(nav.run('__quotaRequests.length'), 2);
  nav.run("go('system'); PLUG_INDEX.get('keys').ui.update()");
  await nav.run('new Promise(resolve => setTimeout(resolve, 10))');
  assert.equal(nav.run('__aborted.length'), 2);
  const started = Number(nav.run('__quotaRequests.length'));
  nav.run("go('members'); PLUG_INDEX.get('keys').ui.update()");
  await nav.run('new Promise(resolve => setTimeout(resolve, 10))');
  assert.equal(nav.run('__quotaRequests.length'), started + 2);
});

test('keys quota ignores stale identity responses and dedupes a manual fresh refresh', async () => {
  const nav = consoleNav(true);
  nav.run(`
    Object.assign(PDL_VIEWS, pdl.views);
    HL.members = [{ id: 'm0', name: 'm0', handle: 'm0', adapter: 'echo', key: 'k0', options: {}, enabled: true }];
    const markers = [{ getAttribute: (name) => name === 'data-quota-member' ? 'm0' : null, getClientRects: () => [{}] }];
    document.querySelectorAll = (selector) => selector === '[data-quota-member]' ? markers : [];
    globalThis.IntersectionObserver = class {
      constructor(cb) { this.cb = cb; this.observed = new Set(); }
      observe(el) { this.observed.add(el); queueMicrotask(() => { if (this.observed.has(el)) this.cb([{ target: el, isIntersecting: true }]); }); }
      unobserve(el) { this.observed.delete(el); }
      disconnect() { this.observed.clear(); }
    };
    globalThis.render = () => {};
    globalThis.hlDrawSoon = () => {};
    globalThis.__quotaCalls = [];
    globalThis.__aborted = [];
    globalThis.hlFetch = (method, path, body, signal) => {
      if (path === '/api/adapters') return Promise.resolve([{ name: 'echo', capabilities: { quota: true } }]);
      if (path.includes('/quota/state?member=')) {
        const call = { path, signal };
        __quotaCalls.push(call);
        return new Promise((resolve) => {
          call.resolve = resolve;
          signal?.addEventListener('abort', () => { __aborted.push(path); });
        });
      }
      return Promise.resolve([]);
    };
  `);
  mountConsolePlugin(nav, 'keys');
  nav.run("PAGES.members = PAGES.members || (() => {}); go('members')");
  await nav.run("(PLUG_INDEX.get('keys').ui.update(), new Promise(resolve => setTimeout(resolve, 10)))");
  assert.equal(nav.run('__quotaCalls.length'), 1);
  assert.equal(nav.run('__quotaCalls[0].path'), '/api/adapters/echo/quota/state?member=m0');

  nav.run("HL.members[0] = { ...HL.members[0], key: 'k1' }; PLUG_INDEX.get('keys').ui.update()");
  await nav.run('new Promise(resolve => setTimeout(resolve, 10))');
  assert.equal(nav.run('__quotaCalls.length'), 2);
  assert.equal(nav.run('__aborted.length'), 1);
  nav.run(`__quotaCalls[0].resolve({ windows: [{ label: 'Stale identity', usedPercent: 77 }] })`);
  await nav.run('new Promise(resolve => setTimeout(resolve, 10))');
  let modelText = nav.run("JSON.stringify(VM['plugin:keys/memberQuota']({ id: 'm0' }))") as string;
  assert.doesNotMatch(modelText, /Stale identity/);
  assert.equal(JSON.parse(modelText).quotaRefreshing, true);

  nav.run(`const acts = PLUG_INDEX.get('keys').ui.actions;
    globalThis.__p1 = acts.refreshMemberQuota({ id: 'm0' });
    globalThis.__p2 = acts.refreshMemberQuota({ id: 'm0' });`);
  await nav.run('new Promise(resolve => setTimeout(resolve, 10))');
  assert.equal(nav.run('__p1 === __p2'), true);
  assert.equal(nav.run(`__quotaCalls.filter((c) => c.path.includes('fresh=true')).length`), 1);
  assert.equal(nav.run('__aborted.length'), 2);

  nav.run(`__quotaCalls.find((c) => c.path.includes('fresh=true')).resolve({ id: 'acct0', windows: [
    { label: 'Group · Zero', usedPercent: 0, resetsAt: null, cachedAt: 1000 },
    { label: 'Group · Reset only', usedPercent: null, resetsAt: Date.now() + 3600000, cachedAt: 1000 },
  ] })`);
  await nav.run('new Promise(resolve => setTimeout(resolve, 10))');
  modelText = nav.run("JSON.stringify(VM['plugin:keys/memberQuota']({ id: 'm0' }))") as string;
  const model = JSON.parse(modelText);
  assert.equal(model.quota.groups.length, 1);
  assert.equal(model.quota.groups[0].items[0].gauge.num, 0);
  assert.equal(Boolean(model.quota.groups[0].items[1].resetIn), true);
  assert.match(model.quota.groups[0].items[0].tip, /最近成功读取/);
  assert.equal(model.quotaRefreshing, false);

  nav.run(`__quotaCalls[1].resolve({ windows: [{ label: 'Replaced ordinary read', usedPercent: 88 }] })`);
  await nav.run('new Promise(resolve => setTimeout(resolve, 10))');
  modelText = nav.run("JSON.stringify(VM['plugin:keys/memberQuota']({ id: 'm0' }))") as string;
  assert.doesNotMatch(modelText, /Replaced ordinary read/);
  assert.match(modelText, /Zero/);

  const event = "PLUG_INDEX.get('keys').ui.events['members.quota_changed']";
  nav.run(event + "({ name: 'echo', id: 'other-account' })");
  assert.equal(nav.run('__quotaCalls.length'), 3, 'an unrelated account does not make the row reload');
  nav.run(event + "({ name: 'echo', id: 'acct0' })");
  assert.equal(nav.run('__quotaCalls[3].path'), '/api/adapters/echo/quota/state?member=m0');
  nav.run(event + "({ name: 'echo', id: 'acct0' })");
  nav.run("__quotaCalls[3].resolve({ id:'acct0', windows: [], refreshing:true })");
  await nav.run('new Promise(resolve => setTimeout(resolve, 10))');
  assert.equal(nav.run('__quotaCalls.length'), 5, 'a notification during a state read is reconciled once');
  nav.run("__quotaCalls[4].resolve({ id:'acct0', windows:[{label:'Week',usedPercent:12}], updatedAt:1000, refreshing:false, failure:{message:'Provider unavailable',retryAt:Date.now()+30000} })");
  await nav.run('new Promise(resolve => setTimeout(resolve, 10))');
  const failed = JSON.parse(nav.run("JSON.stringify(VM['plugin:keys/memberQuota']({ id: 'm0' }))") as string);
  assert.equal(failed.quotaRefreshing, false);
  assert.equal(failed.rings.rings[0].num, 12);
  assert.match(failed.rings.rings[0].tip, /Provider unavailable/);
  assert.match(failed.rings.rings[0].tip, /可重试/);
})

test('keys explicit quota refresh stays in demand before the first IO delivery', async () => {
  const nav = consoleNav(true);
  nav.run(`
    Object.assign(PDL_VIEWS, pdl.views);
    HL.members = [{ id: 'm0', name: 'm0', handle: 'm0', adapter: 'echo', key: '', options: {}, enabled: true }];
    const markers = [{ getAttribute: (name) => name === 'data-quota-member' ? 'm0' : null, getClientRects: () => [{}] }];
    document.querySelectorAll = (selector) => selector === '[data-quota-member]' ? markers : [];
    globalThis.IntersectionObserver = class {
      constructor(cb) { this.cb = cb; }
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    globalThis.render = () => {};
    globalThis.hlDrawSoon = () => {};
    globalThis.__quotaCalls = [];
    globalThis.hlFetch = (method, path, body, signal) => {
      if (path === '/api/adapters') return Promise.resolve([{ name: 'echo', capabilities: { quota: true } }]);
      if (path.includes('/quota/state?member=')) {
        const call = { path, signal };
        __quotaCalls.push(call);
        return new Promise((resolve) => { call.resolve = resolve; });
      }
      return Promise.resolve([]);
    };
  `);
  mountConsolePlugin(nav, 'keys');
  nav.run("PAGES.members = PAGES.members || (() => {}); go('members')");
  await nav.run("(PLUG_INDEX.get('keys').ui.update(), new Promise(resolve => setTimeout(resolve, 10)))");
  assert.equal(nav.run('__quotaCalls.length'), 0, 'no ordinary read before IO intersects');

  nav.run("PLUG_INDEX.get('keys').ui.actions.refreshMemberQuota({ id: 'm0' })");
  await nav.run('new Promise(resolve => setTimeout(resolve, 10))');
  assert.equal(nav.run('__quotaCalls.length'), 1);
  assert.equal(nav.run('__quotaCalls[0].path'), '/api/adapters/echo/quota/state?member=m0&fresh=true');
  nav.run(`__quotaCalls[0].resolve({ windows: [{ label: 'Week', usedPercent: 25, resetsAt: Date.now() + 604800000 }] })`);
  await nav.run('new Promise(resolve => setTimeout(resolve, 10))');
  const shown = nav.run("JSON.stringify(VM['plugin:keys/memberQuota']({ id: 'm0' }))") as string;
  assert.match(shown, /Week/);
  assert.match(shown, /"num":25/);

  nav.run("PLUG_INDEX.get('keys').ui.actions.refreshMemberQuota({ id: 'm0' })");
  await nav.run('new Promise(resolve => setTimeout(resolve, 10))');
  assert.equal(nav.run('__quotaCalls.length'), 2);
  nav.run("go('system'); PLUG_INDEX.get('keys').ui.update()");
  await nav.run('new Promise(resolve => setTimeout(resolve, 10))');
  assert.equal(nav.run('__quotaCalls[1].signal.aborted'), true);
})

test('keys owns member quota fragments and execution insertion anchors', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/icons.js', 'pdl/library/identity.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js',
    'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/blocks.js', 'pdl/library/rows.js');
  const memberPage = JSON.stringify(pdlSource.views['page.members']);
  const runPage = JSON.stringify(pdlSource.views['ws.run']);
  nav.run(`
    PDL_VIEWS['page.members'] = ${memberPage};
    PDL_VIEWS['ws.run'] = ${runPage};
    HL.members = [{ id: 'm1', name: 'Dex', handle: 'dex', adapter: 'echo', key: '', options: {}, enabled: true }];
    const markers = [{ getAttribute: (name) => name === 'data-quota-member' ? 'm1' : null, getClientRects: () => [{}] }];
    document.querySelectorAll = (selector) => selector === '[data-quota-member]' ? markers : [];
    globalThis.IntersectionObserver = class {
      constructor(cb) { this.cb = cb; this.observed = new Set(); }
      observe(el) { this.observed.add(el); queueMicrotask(() => { if (this.observed.has(el)) this.cb([{ target: el, isIntersecting: true }]); }); }
      unobserve(el) { this.observed.delete(el); }
      disconnect() { this.observed.clear(); }
    };
    globalThis.render = () => {};
    globalThis.hlDrawSoon = () => {};
    globalThis.hlFetch = (method, path) => {
      if (path === '/api/adapters') return Promise.resolve([{ name: 'echo', capabilities: { quota: true } }]);
      return Promise.resolve([]);
    };
  `);
  mountConsolePlugin(nav, 'keys');
  nav.run("PAGES.members = PAGES.members || (() => {}); go('members')");
  await nav.run("(PLUG_INDEX.get('keys').ui.update(), new Promise(resolve => setTimeout(resolve, 10)))");
  const fragment = JSON.parse(readPlugin('keys/console/pdl.json'));
  const memberInsert = fragment.inserts.find((x: any) => x.id === 'member-quota');
  assert.deepEqual(memberInsert, {
    id: 'member-quota', anchor: 'members.row.toggle', at: 'before',
    node: { w: 'auto', control: { type: 'view', id: 'keys.memberQuotaCompact', data: '@' } },
  });
  const executionInsert = fragment.inserts.find((x: any) => x.id === 'execution-member-quota');
  assert.deepEqual(executionInsert, {
    id: 'execution-member-quota', anchor: 'execution.member.details', at: 'inside',
    node: { type: 'view', id: 'keys.memberQuotaDetail', data: '@' },
  });
  assert.equal(nav.run(`pdlPluginRejects(${readPlugin('keys/console/pdl.json')}, 'keys').length`), 0);
  const compact = nav.run("pdlViewOf('keys.memberQuotaCompact', { id: 'm1' })") as string;
  assert.match(compact, /data-quota-member="m1"/);
  const detail = nav.run("pdlViewOf('keys.memberQuotaDetail', { id: 'm1' })") as string;
  assert.match(detail, /data-quota-member="m1"/);
  assert.match(detail, /账号额度/);
  assert.doesNotMatch(detail, /class="toolbar"/);
  assert.match(detail, /class="hl-quota-row".*class="btn btn-xs btn-icon"[^>]*data-act="plugin:keys\/refreshMemberQuota" data-id="m1"[^>]*aria-label="刷新额度"[^>]*data-tip="刷新额度"/);

  const memberData = `{ id: 'm1', name: 'Dex', instanceCounts: '1 个实例', sub: '@dex · Echo', on: true, instances: [] }`;
  const memberRow = () => nav.run(`(function () {
    const section = PDL_VIEWS['page.members'].blocks.find((b) => b.blocks && b.blocks[0] && b.blocks[0].from === '$.members');
    return pvRowHtml(section.blocks[0].row, ${memberData}, {}, 'members-list');
  })()`) as string;
  const enabledMemberRow = memberRow();
  assert.match(enabledMemberRow, /data-quota-member="m1"/);
  assert.ok(enabledMemberRow.indexOf('data-quota-member="m1"') < enabledMemberRow.indexOf('data-act="hlMemberToggle"'));
  assert.match(enabledMemberRow, /data-act="hlMemberEdit"/);
  assert.match(enabledMemberRow, /data-act="hlMemberRemove"/);
  assert.match(enabledMemberRow, /data-act="hlMemberToggle"/);

  nav.run(`S.folds[FOLD_ROW + 'hl-run-members'] = 'm:m1'`);
  const executionRow = () => nav.run(`(function () {
    const pane = PDL_VIEWS['ws.run'].blocks[0].panes[0];
    const list = pane.blocks.find((b) => b.from === '$.members');
    return pvRowHtml(list.row, { key: 'm:m1', id: 'm1', title: 'Dex', sessions: [], kv: [], gauge: null }, {}, 'hl-run-members');
  })()`) as string;
  const enabledExecutionRow = executionRow();
  assert.match(enabledExecutionRow, /data-key="execution\.member\.details"><dl class="kvg hl-quotas"/);
  assert.doesNotMatch(enabledExecutionRow, /class="toolbar"/);
  assert.match(enabledExecutionRow, /data-quota-member="m1"/);
  assert.match(enabledExecutionRow, /plugin:keys\/refreshMemberQuota/);

  // Verify hlQuotas inline action omission (when action is absent), busy spinner, and multi-group layout + CSS alignment rules
  const plainQuotas = nav.run(`PDL_COMPONENTS.hlQuotas({ groups: [{ title: '', items: [{ gauge: { num: 12 }, resetIn: '1 小时', tip: '12%' }] }], label: '账号额度', resetLabel: '重置' })`) as string;
  assert.doesNotMatch(plainQuotas, /hl-quota-row|btn-icon/);
  const groupedWithAction = nav.run(`PDL_COMPONENTS.hlQuotas({
    groups: [{ title: 'Pro', items: [{ gauge: { num: 40 }, resetIn: '2 小时', tip: '40%' }] }],
    label: '账号额度', resetLabel: '重置',
    action: { icon: 'refresh', label: '刷新额度', act: 'plugin:keys/refreshMemberQuota', args: { id: 'm1' }, busy: true },
  })`) as string;
  assert.match(groupedWithAction, /<div class="hl-quota-row"><div class="hl-quota-list">.*hl-quota-gtitle.*<button[^>]*class="btn btn-xs btn-icon"[^>]*data-act="plugin:keys\/refreshMemberQuota"[^>]*aria-busy="true"/);

  nav.run(`HL.members.push({ id: 'm2', name: 'NoQuota', handle: 'noq', adapter: 'plain', key: '', options: {}, enabled: true });`);
  const noQuotaDetail = nav.run("pdlViewOf('keys.memberQuotaDetail', { id: 'm2' })") as string;
  assert.match(noQuotaDetail, /账号额度/);
  assert.doesNotMatch(noQuotaDetail, /hl-quota-row|plugin:keys\/refreshMemberQuota/);

  const widgetsCss = read('pdl/library/css/widgets.css');
  assert.match(widgetsCss, /\[data-view="ws\.run"\] \.lr-more > \.kvg,\s*\[data-view="ws\.run"\] \.lr-more > \.vw-box > \.kvg\s*\{\s*grid-template-columns:\s*calc\(16 \* var\(--unit\)\) minmax\(0, 1fr\);\s*\}/);
  assert.match(widgetsCss, /\.hl-quota-row\s*\{\s*display:\s*flex;\s*align-items:\s*center;/);
  assert.match(widgetsCss, /\.hl-quota-row:has\(\.hl-quota-gtitle\)\s*\{\s*align-items:\s*flex-start;\s*\}/);

  nav.run('hlPluginIndexApply([], {})');
  const disabledMemberRow = memberRow();
  const disabledExecutionRow = executionRow();
  assert.doesNotMatch(disabledMemberRow, /data-quota-member/);
  assert.doesNotMatch(disabledExecutionRow, /data-quota-member|plugin:keys\/refreshMemberQuota/);
})

test('execution retains sealed sessions and unknown turns when the member opens a new session', async () => {
  const { run, json } = runPanel();
  await run(`
    const oldId = '01a20b8d-2e20-70b2-b0db-5e4543492486', newId = '01a20c9d-9590-74c0-85ef-adbbd71896d0';
    const history = (prefix, count, sessionId, at) => Array.from({ length: count }, (_, i) => ({
      memberId: 'a', replyId: prefix + i, status: 'completed', sessionId,
      startedAt: at + i * 10, endedAt: at + i * 10 + 1,
    }));
    const summaries = [
      { sessionId: oldId, kind: 'previous', reason: 'sealed', turnCount: 11, firstAt: 2000, lastAt: 2101 },
      { sessionId: null, kind: 'unknown', turnCount: 6, firstAt: 1000, lastAt: 1051 },
    ];
    const participantsPath = topicPath('first', 'participants');
    const usage = { inputTokens: 24, outputTokens: 12, contextUsed: 40, contextSize: 100 };
    HL.members = [member('a')];
    HLP.adapters = [{ name: 'echo', capabilities: { quota: false } }];
    reply(participantsPath, [participant('a', { state: 'sealed', turnCount: 17, usage, sessions: summaries })]);
    const unknown = history('unknown-', 6, null, 1000);
    unknown[1].sessionId = '';
    reply(topicPath('first', 'turns?summary=true'), [...history('old-', 11, oldId, 2000), ...unknown]);
    hlOpenTopic('first');
  `);
  await settlePanel();
  run("showPanel('run'); expand('a')");
  assert.deepEqual(json("rows('a').sessions.map(s => [s.title, s.count, s.open])"), [
    ['第 1 段会话 · 已封存', '11 轮', false], ['归属未知', '6 轮', false],
  ]);
  assert.deepEqual(json("rows('a').kv.filter(kv => kv.v)"), [
    { id: 'session', k: '当前会话', v: '已封存' }, { id: 'turns', k: '回合', v: '17 轮' },
  ]);
  assert.equal(run("session('a', oldId).sessionId"), run('oldId'));
  assert.equal(run("session('a', oldId).copyLabel"), '复制会话编号：' + run('oldId'));
  assert.equal(run("session('a', null).sessionId"), '');
  assert.equal(run("session('a', null).copyLabel"), '');
  assert.equal(run("session('a', null).kv.some(kv => kv.copy)"), false);
  assert.match(run("session('a', null).kv[0].v"), /未保存会话编号/);
  run("toggleSession('a', oldId); toggleSession('a', null)");
  assert.deepEqual(json("rows('a').sessions.filter(s => s.open).map(s => s.turns.length)"), [11, 6]);
  assert.deepEqual(json("session('a', oldId).turns.map(t => [t.mid, t.go])"),
    Array.from({ length: 11 }, (_, i) => [`old-${10 - i}`, `chat-first/old-${10 - i}`]));
  assert.deepEqual(json("session('a', null).turns.slice(-2).map(t => [t.mid, t.go])"), [
    ['unknown-1', 'chat-first/unknown-1'], ['unknown-0', 'chat-first/unknown-0'],
  ]);

  await run(`
    const current = { sessionId: newId, kind: 'current', turnCount: 1, firstAt: 3000, lastAt: 3000 };
    const live = { messageId: 'new-reply', memberId: 'a', startedAt: 3000, parts: [] };
    reply(participantsPath, [participant('a', { state: 'running', sessionId: newId, turnCount: 18, usage,
      sessions: [current, ...summaries] })]);
    emit('turn.started', { turn: { ...live, topicId: 'first' } });
    hlParticipantsRead(HL.topic);
  `);
  await settlePanel();
  assert.deepEqual(json("rows('a').sessions.map(s => [s.title, s.open, s.turns.length])"), [
    ['第 2 段会话 · 当前', true, 1], ['第 1 段会话 · 已封存', true, 11], ['归属未知', true, 6],
  ]);
  assert.deepEqual(json("session('a', newId).turns.map(t => t.go)"), ['chat-first/new-reply']);
  assert.match(run("rows('a').kv.find(kv => kv.k === '用量').v"), /输入 24.*输出 12/);
  assert.equal(run("rows('a').kv.find(kv => kv.k === '当前会话').v"), '');
  assert.equal(run("session('a', newId).sessionId"), run('newId'));
  assert.equal(run("session('a', newId).copyLabel"), '复制会话编号：' + run('newId'));

  await run(`
    const third = { sessionId: 'third', kind: 'current', turnCount: 0, firstAt: 5000, lastAt: 5000 };
    const oldWithActivity = { ...summaries[0], lastAt: 4000 };
    reply(participantsPath, [participant('a', { sessionId: third.sessionId, turnCount: 18,
      sessions: [third, oldWithActivity, { ...current, kind: 'previous', reason: 'sealed' }, summaries[1]] })]);
    hlParticipantsRead(HL.topic);
  `);
  await settlePanel();
  assert.deepEqual(json("rows('a').sessions.map(s => s.title)"), [
    '第 3 段会话 · 当前', '第 1 段会话 · 已封存', '第 2 段会话 · 已封存', '归属未知',
  ]);
});

test('previous sessions explain their end reason only when the host recorded one', async () => {
  const { run, json } = runPanel();
  await run(`
    const sessions = [
      { sessionId: 'sealed-id', kind: 'previous', reason: 'sealed', turnCount: 1, firstAt: 1000, lastAt: 1001 },
      { sessionId: 'prompt-id', kind: 'previous', reason: 'prompt', turnCount: 1, firstAt: 2000, lastAt: 2001 },
      { sessionId: 'gone-id', kind: 'previous', reason: 'gone', turnCount: 1, firstAt: 3000, lastAt: 3001 },
      { sessionId: 'adopted-id', kind: 'previous', reason: 'adopted', turnCount: 1, firstAt: 4000, lastAt: 4001 },
      { sessionId: 'adapter-id', kind: 'previous', reason: 'adapter', turnCount: 1, firstAt: 5000, lastAt: 5001 },
      { sessionId: 'legacy-id', kind: 'previous', turnCount: 1, firstAt: 6000, lastAt: 6001 },
    ];
    HL.members = [member('a')];
    HLP.adapters = [{ name: 'echo', capabilities: { quota: false } }];
    reply(topicPath('first', 'participants'), [participant('a', { state: 'ended', turnCount: 6, sessions })]);
    hlOpenTopic('first');
  `);
  await settlePanel();
  run("showPanel('run'); expand('a')");
  assert.deepEqual(json("rows('a').sessions.map(s => [s.title, s.kv.find(kv => kv.k === '换段原因')?.v || ''])"), [
    ['第 1 段会话 · 已封存', '交接或手动封存'],
    ['第 2 段会话 · 旧会话', '规则变化重开'],
    ['第 3 段会话 · 旧会话', '原会话已不存在'],
    ['第 4 段会话 · 旧会话', '接管了其他会话'],
    ['第 5 段会话 · 旧会话', '切换了客户端'],
    ['第 6 段会话 · 旧会话', ''],
  ]);
});

test('session reads are scoped to an open section, retry after failure and ignore late results after navigation', async () => {
  const { run, json } = runPanel();
  await run(`
    HL.members = [member('a')];
    const oldId = 'older/id';
    const participants = [participant('a', { turnCount: 3, sessionId: 'current', sessions: [
      { sessionId: 'current', kind: 'current', turnCount: 1, firstAt: 3000, lastAt: 3000 },
      { sessionId: oldId, kind: 'previous', reason: 'sealed', turnCount: 1, firstAt: 2000, lastAt: 2000 },
      { sessionId: null, kind: 'unknown', turnCount: 1, firstAt: 1000, lastAt: 1000 },
    ] })];
    const turn = (replyId, sessionId, at) => ({ memberId: 'a', replyId, sessionId, startedAt: at, endedAt: at, status: 'completed' });
    const path = topicPath('first', 'turns?memberId=a&sessionId=older%2Fid&limit=50&summary=true');
    const currentPath = topicPath('first', 'turns?memberId=a&sessionId=current&limit=50&summary=true');
    const unknownPath = topicPath('first', 'turns?memberId=a&withoutSession=true&limit=50&summary=true');
    const unknown = Promise.withResolvers(), pending = Promise.withResolvers();
    unavailable(path, 503);
    reply(currentPath, [turn('current-reply', 'current', 3000)]);
    reply(unknownPath, unknown.promise);
    reply(topicPath('first', 'participants'), participants);
    reply(topicPath('second', 'participants'), participants);
    hlOpenTopic('first');
  `);
  await settlePanel();
  run("showPanel('run'); expand('a'); hlRunViewChanged()");
  await settlePanel();
  assert.deepEqual(json('[requested(currentPath), requested(path), requested(unknownPath)]'), [1, 0, 0]);
  run("toggleSession('a', oldId)");
  await settlePanel();
  run('hlRunViewChanged(); hlRunViewChanged()');
  assert.equal(run('requested(path)'), 1);
  assert.match(run("session('a', oldId).empty"), /收起再展开可重试/);

  run("reply(path, pending.promise); toggleSession('a', oldId); toggleSession('a', oldId); toggleSession('a', oldId); toggleSession('a', oldId)");
  assert.equal(run('requested(path)'), 2);
  run("pending.resolve([turn('old-reply', oldId, 2000)]); toggleSession('a', null)");
  await settlePanel();
  assert.equal(run('requested(unknownPath)'), 1);
  assert.deepEqual(json("session('a', oldId).turns.map(t => t.go)"), ['chat-first/old-reply']);
  assert.deepEqual(json("session('a', 'current').turns.map(t => t.go)"), ['chat-first/current-reply']);
  const previous = run('HL.topic');
  await run("hlOpenTopic('second')");
  await settlePanel();
  run("unknown.resolve([turn('unknown-reply', null, 1000)])");
  await settlePanel();
  assert.deepEqual(json("rows('a').sessions.map(s => s.open)"), [true, false, false]);
  assert.deepEqual(json('Object.keys(HL.topic.turns)'), []);
  assert.equal(Object.hasOwn(previous.runTurns, 'unknown-reply'), false);
});

test('copy fields render a selectable readonly value and send the full value to the shared copy action', () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/blocks.js', 'pdl/library/rows.js');
  nav.run(`
    const id = 'session-"<&>-123456789012345678901234567890';
    const copyOptions = { value: id, label: '复制会话编号', tip: '完整编号', mono: true, field: true };
    const copyData = { values: [{ k: '会话编号', v: id, copy: '复制会话编号' }, { k: '说明', v: '归属未知' }] };
  `);
  assert.equal(nav.run('PDL_SCHEMA.copy.field'), 1);
  const direct = nav.run('copyValue(copyOptions)');
  const control = nav.run("pvControl({ type: 'copy', ...copyOptions }, {}, {})");
  const kv = nav.run("PDL_BLOCKS.kv({ from: '$.values' }, copyData, copyData)");
  for (const html of [direct, control, kv]) {
    assert.match(html, /class="copyv copyv-field combo"/);
    assert.match(html, /<input type="text" class="input mono" readonly value="session-&quot;&lt;&amp;&gt;-123456789012345678901234567890"/);
    assert.match(html, /<button[^>]*data-act="copy" data-v="session-&quot;&lt;&amp;&gt;-123456789012345678901234567890"[^>]*aria-label="复制会话编号"/);
  }
  assert.match(kv, /<input[^>]*aria-label="会话编号"/);
  assert.match(kv, /<dd>归属未知<\/dd>/);
  assert.doesNotMatch(nav.run('copyValue({ ...copyOptions, field: false })'), /<input/);
  const collapsed = nav.run(`PDL_BLOCKS.disclosure({ key: 'history', title: '已封存', summary: [{ type: 'kv', from: '$.values' }],
    blocks: [{ type: 'text', text: '旧回合' }] }, copyData, copyData)`);
  assert.match(collapsed, /aria-expanded="false".*<\/button><div class="ws-fold-summary">.*<input[^>]*readonly/);
  assert.doesNotMatch(collapsed, /旧回合|ws-fold-b/);
  const inlineCopy = nav.run(`PDL_BLOCKS.disclosure({ key: 'sess', title: '第 1 段会话 · 当前', count: '8 轮',
    actions: [{ type: 'button', iconOnly: true, size: 'xs', icon: 'copy', label: '复制会话编号：' + id, act: 'copy', args: { v: id } }],
    blocks: [{ type: 'text', text: '旧回合' }] }, copyData, copyData)`);
  assert.match(inlineCopy, /<div class="ws-fold-bar"><button[^>]*class="ws-fold-h"[^>]*aria-expanded="false"[^>]*>.*8 轮<\/span><\/button><span class="ws-fold-acts"><button[^>]*data-act="copy" data-v="session-&quot;&lt;&amp;&gt;-123456789012345678901234567890"[^>]*data-tip="复制会话编号：session-&quot;&lt;&amp;&gt;-123456789012345678901234567890"/);
  assert.doesNotMatch(inlineCopy, /ws-fold-summary|class="ws-fold-b"|旧回合/);
});

test('execution declares separate trajectory, message, stop, seal, and schedule actions with inset expansions', () => {
  const panes = (pdlSource.views['ws.run'].blocks[0] as { panes: Array<any> }).panes;
  assert.equal(panes.length, 3);
  assert.deepEqual([panes[1].when, panes[1].back.act], ['$.sessionPane', 'hlRunSessionClose']);
  assert.deepEqual([panes[2].when, panes[2].back.act], ['$.hasTrajDetail', 'hlTrajClose']);
  assert.equal(panes[1].blocks[0].$frag, 'trajList');
  assert.equal(panes[2].blocks.some((b: { type?: string; act?: string }) => b.type === 'head' || b.act === undefined), true);
  const blocks = panes[0].blocks;
  const members = blocks.find((b: { from?: string }) => b.from === '$.members').row;
  const sessions = members.expand.find((b: { from?: string }) => b.from === '@sessions').blocks[0];
  assert.equal(sessions.type, 'disclosure');
  assert.equal(sessions.act, 'hlRunSessionToggle');
  assert.deepEqual(sessions.args, { m: '@memberId', s: '@sessionKey' });
  assert.deepEqual(sessions.actions.map((a: any) => ({ ...a, label: typeof a.label === 'string' && a.label.startsWith('t:') ? tZh(a.label) : a.label })), [
    { type: 'button', iconOnly: true, size: 'xs', icon: 'trace', label: '查看这段会话的轨迹', act: 'hlRunSessionOpen', args: { m: '@memberId', s: '@sessionKey' } },
    { type: 'button', iconOnly: true, size: 'xs', icon: 'copy', label: '@copyLabel', act: 'copy', args: { v: '@sessionId' }, when: '@sessionId' },
  ]);
  const turn = sessions.blocks.find((b: { from?: string }) => b.from === '@turns').row;
  assert.equal(turn.act, 'hlRunTurnOpen');
  assert.equal(tZh(turn.title.tip), '查看单轮轨迹');
  assert.deepEqual(turn.args, { m: '@memberId', s: '@sessionKey', mid: '@mid', turnId: '@turnId' });
  assert.equal(turn.acts, undefined, 'the row opens the turn detail; the reply jump lives in the detail');
  assert.equal(turn.cols.some((c: { control?: { act: string } }) => c.control?.act === 'hlGo'), false);
  assert.deepEqual(members.cols[0], { v: [{ use: 'hlGauge', props: '@gauge' }], w: 'auto', when: '@gauge' });
  assert.deepEqual(members.cols.slice(1).map((c: { control: { act: string; icon: string }; when: string }) => [c.control.act, c.control.icon, c.when]), [
    ['hlStopOne', 'stop', '@canStop'], ['hlSeal', 'archive', '@canSeal'],
  ]);
  assert.equal(members.acts, undefined);
  const details = members.expand.find((b: { key?: string }) => b.key === 'execution.member.details');
  assert.deepEqual(details, { type: 'box', key: 'execution.member.details', blocks: [] });
  const kvIndex = members.expand.findIndex((b: { from?: string }) => b.from === '@kv');
  assert.equal(members.expand[kvIndex + 1], details);
  assert.equal(members.expand[kvIndex + 2].from, '@sessions');
  assert.equal(blocks.some((b: { id?: string }) => b.id === 'hl-run-jobs'), false, 'ws.run no longer hardcodes background job list');
  const bgFragment = readPlugin('background/console/pdl.json');
  const bgPdl = JSON.parse(bgFragment);
  assert.equal(bgPdl.eager, true);
  assert.deepEqual(bgPdl.inserts.map((x: { anchor: string }) => x.anchor), ['composer.run.capsules', 'chat.msg.body', 'execution.sections']);
  const jobs = bgPdl.views['background.run'].blocks.find((b: { id?: string }) => b.id === 'hl-run-jobs').row;
  assert.deepEqual(jobs.cols.map((c: { control: { act: string }; when: string }) => [c.control.act, c.when]), [
    ['plugin:background/stopJob', '@canStop'],
  ]);
  assert.deepEqual(jobs.acts.map((a: any) => ({ ...a, label: bgPdl.i18n.zh[a.label.split('.')[1]] })), [{ icon: 'jump', label: '定位到完成消息', act: 'hlGo', args: { a: '@go' }, when: '@go' }]);
  const nav = consoleNav();
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/registry.js', 'pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/identity.js', 'pdl/library/blocks.js', 'pdl/library/rows.js');
  nav.run(`defineI18nPack(bgNs, bgI18n);`.replace('bgNs', JSON.stringify(bgPdl.ns)).replace('bgI18n', JSON.stringify(bgPdl.i18n)));
  assert.equal(nav.run(`pdlPluginRejects(${bgFragment}, 'background').length`), 0);
  nav.run(`PDL_COMPONENTS.hlGauge = () => '<span class="test-context-gauge">6</span>';`);
  const memberRow = nav.run(`pvRowHtml(${JSON.stringify(members)}, { key: 'm:probe', id: 'probe', title: '成员',
    gauge: { num: 6 }, canStop: true, canSeal: true }, {}, 'hl-run-members')`);
  assert.match(memberRow, /class="lr-cols">.*test-context-gauge.*class="lr-ctls">.*data-act="hlStopOne".*data-act="hlSeal"/);
  assert.doesNotMatch(memberRow, /hlRunQuotaRefresh/);
  const jobRow = (go: string) => nav.run(`pvRowHtml(${JSON.stringify(jobs)}, { id: 'job_test', title: 'exit 0', go: ${JSON.stringify(go)}, hasGo: ${Boolean(go)} }, {}, 'hl-run-jobs')`);
  assert.match(jobRow('chat-top_here/msg_done'), /<div class="lr-head"[^>]*data-act="hlGo"[^>]*tabindex="0">.*class="lr-acts">.*data-act="hlGo" data-a="chat-top_here\/msg_done"/);
  assert.doesNotMatch(jobRow(''), /tabindex=|class="lr-acts"|data-act="hlGo"/);
  assert.ok(blocks.some((b: { key?: string }) => b.key === 'execution.sections'));
  const schedule = JSON.parse(readPlugin('schedule/console/pdl.json'));
  assert.equal(schedule.inserts[0].anchor, 'execution.sections');
  assert.deepEqual(schedule.views['hl.schedule.run'].blocks[1].row.acts[0].args, { id: 'schedule' });
  const sessionFragment = readPlugin('sessions/console/pdl.json');
  const sessionPdl = JSON.parse(sessionFragment);
  assert.equal(sessionPdl.inserts[0].anchor, 'execution.sections');
  assert.equal(sessionPdl.views['hl.sessions.run'].blocks.length, 1);
  assert.equal(sessionPdl.views['hl.sessions.run'].blocks[0].type, 'toolbar');
  assert.equal(sessionPdl.views['hl.sessions.run'].blocks[0].items[0].act, 'plugin:sessions/hlSessOpen');
  assert.equal(sessionPdl.views['hl.sessions.adopt'].popup, 'hl.sessions.adopt');
  assert.deepEqual(sessionPdl.popups['hl.sessions.adopt'], { at: 'center', exit: ['x', 'esc'], drag: true, focus: true });
  assert.equal(nav.run(`pdlPluginRejects(${sessionFragment}, 'sessions').length`), 0);
});

test('sessions execution section collapses into one button and runs search and ID adoption in its dialog', async () => {
  const viewPath = '../src/plugins/sessions/console/view.mjs';
  const sessionsViewMod = await import(viewPath) as { default: (ui: Record<string, unknown>) => any };
  const sessionsPdl = JSON.parse(readPlugin('sessions/console/pdl.json'));
  const zh = sessionsPdl.i18n.zh;
  const t = (key: string, ...args: unknown[]) => (zh[key] ?? key).replace(/\{(\d+)\}/g, (_: string, i: string) => String(args[Number(i)] ?? ''));
  const requests: Array<{ method: string; path: string; body?: unknown }> = [];
  let closed = 0;
  let menuAnchorCalls = 0;
  const replies: Record<string, () => unknown> = {};
  const g = globalThis as Record<string, unknown>;
  const saved = {
    HL: g.HL, S: g.S, render: g.render, popClose: g.popClose,
    menuAnchor: g.menuAnchor, hlDirPick: g.hlDirPick, document: g.document,
  };
  try {
    const HL = { topic: { id: 'top_one' } as { id: string } | null };
    const S = { popOn: {} as Record<string, boolean>, menu: null as unknown };
    g.HL = HL;
    g.S = S;
    g.render = () => {};
    g.popClose = (name: string) => { delete S.popOn[name]; closed++; };
    g.menuAnchor = () => { menuAnchorCalls++; };
    g.hlDirPick = (_title: string, cb: (p: string) => void) => cb('/picked/dir');
    g.document = { getElementById: () => null };

    let statePayload: Record<string, unknown> = {
      members: [
        { id: 'm1', name: 'Dex', sessionId: null },
        { id: 'm2', name: 'Pinion', sessionId: 'sess-existing' },
      ],
      dirs: ['/repo/a', '/repo/b'],
    };
    replies['GET /api/topics/top_one/sessions'] = () => structuredClone(statePayload);
    replies['GET /api/topics/top_two/sessions'] = () => ({ members: [], dirs: [] });
    replies['POST /api/topics/top_one/sessions/find'] = () => {
      const last = requests.at(-1)!.body as { memberId: string; cwd: string };
      statePayload = {
        ...statePayload,
        found: {
          memberId: last.memberId,
          cwd: last.cwd,
          sessions: last.cwd === '/repo/a'
            ? [{ id: 'ext-1', title: 'Terminal run', cwd: '/repo/a', updatedAt: 1796041000 }]
            : [],
        },
      };
      return { cwd: last.cwd, sessions: (statePayload.found as { sessions: unknown[] }).sessions };
    };
    replies['POST /api/topics/top_one/sessions/adopt'] = () => {
      const last = requests.at(-1)!.body as { memberId: string; sessionId: string };
      if (last.sessionId === 'missing') throw new Error('session not found');
      statePayload = {
        members: (statePayload.members as Array<{ id: string; name: string; sessionId: string | null }>).map((m) =>
          m.id === last.memberId ? { ...m, sessionId: last.sessionId } : m),
        dirs: statePayload.dirs,
      };
      return { sessionId: last.sessionId };
    };
    replies['DELETE /api/topics/top_one/sessions/found'] = () => {
      delete statePayload.found;
      return {};
    };

    const ui = sessionsViewMod.default({
      key: (name: string) => 'plugin:sessions/' + name,
      t,
      shown: () => true,
      fail: (err: unknown) => { throw err; },
      render: () => {},
      topic: () => HL.topic,
      popIsOpen: (name: string) => !!S.popOn[name],
      popOpen: (name: string) => { S.popOn[name] = true; },
      closePop: (name: string) => { delete S.popOn[name]; closed++; },
      clearPop: (name: string) => { delete S.popOn[name]; },
      openMenu: (items: unknown) => { S.menu = { items }; menuAnchorCalls++; },
      pickDirectory: (_title: string, cb: (p: string) => void) => cb('/picked/dir'),
      request: async (method: string, path: string, body?: unknown) => {
        requests.push({ method, path, body });
        const handler = replies[`${method} ${path}`];
        if (!handler) throw new Error(`unexpected ${method} ${path}`);
        return handler();
      },
    });

    assert.deepEqual(ui.models.hlSessionsRun(), { visible: false });
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(ui.models.hlSessionsRun(), { visible: true });

    ui.actions.hlSessOpen();
    assert.equal(S.popOn['hl.sessions.adopt'], true);
    let dlg = ui.models.hlSessionsAdopt();
    assert.equal(dlg.memberId, 'm1');
    assert.equal(dlg.cwd, '/repo/a');
    assert.equal(dlg.hasMultiDirs, true);
    assert.equal(dlg.memberHint, '在这个主题里还没有会话');

    await ui.actions.hlSessFind();
    dlg = ui.models.hlSessionsAdopt();
    assert.equal(dlg.hasFound, true);
    assert.equal(dlg.foundRows.length, 1);
    assert.equal(dlg.foundRows[0].sessionId, 'ext-1');

    // Switching member isolates found results to the matching member and updates current-session hint.
    ui.changes.hlSessMember({ target: { value: 'm2' } });
    dlg = ui.models.hlSessionsAdopt();
    assert.equal(dlg.memberId, 'm2');
    assert.equal(dlg.hasFound, false);
    assert.match(dlg.memberHint, /sess-existing/);

    // Empty or failing ID adoption keeps the dialog open with an inline error.
    await ui.actions.hlSessAdoptInput();
    assert.equal(ui.models.hlSessionsAdopt().error, '请先填写会话 id');
    assert.equal(S.popOn['hl.sessions.adopt'], true);
    ui.inputs.hlSessIdInput({ target: { value: 'missing' } });
    await ui.actions.hlSessAdoptInput();
    assert.equal(ui.models.hlSessionsAdopt().error, 'session not found');
    assert.equal(S.popOn['hl.sessions.adopt'], true);

    // Quick directory picker updates cwd; switching back to m1 restores its found results and adopts.
    ui.actions.hlSessDirMenu({}, {});
    assert.equal(menuAnchorCalls, 1);
    ui.actions.hlSessDirPick({ dir: '/repo/b' });
    assert.equal(ui.models.hlSessionsAdopt().cwd, '/repo/b');
    ui.changes.hlSessMember({ target: { value: 'm1' } });
    assert.equal(ui.models.hlSessionsAdopt().foundRows.length, 1);

    await ui.actions.hlSessAdopt({ memberId: 'm1', sessionId: 'ext-1' });
    assert.equal(S.popOn['hl.sessions.adopt'], undefined);
    assert.equal(closed, 1);
    ui.actions.hlSessOpen();
    assert.match(ui.models.hlSessionsAdopt().memberHint, /ext-1/);

    // Switching to a topic with no eligible members closes the dialog and hides the execution button.
    HL.topic = { id: 'top_two' };
    ui.update();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(S.popOn['hl.sessions.adopt'], undefined);
    assert.deepEqual(ui.models.hlSessionsRun(), { visible: false });
  } finally {
    Object.assign(g, saved);
  }
});

test('sessions async find, adopt, clear, and directory-pick callbacks ignore stale topic, dialog, or member state', async () => {
  const viewPath = '../src/plugins/sessions/console/view.mjs';
  const sessionsViewMod = await import(viewPath) as { default: (ui: Record<string, unknown>) => any };
  const tick = () => new Promise((r) => setImmediate(r));
  const g = globalThis as Record<string, unknown>;
  const saved = {
    HL: g.HL, S: g.S, render: g.render, popClose: g.popClose,
    hlDirPick: g.hlDirPick, document: g.document,
  };
  try {
    // 1. In-flight find / adopt / clear across close + topic switch + reopen (both success and failure).
    for (const [action, failure] of [
      ['find', false], ['adopt', false], ['find', true], ['adopt', true], ['clear', false], ['clear', true],
    ] as const) {
      const pending = Promise.withResolvers<unknown>();
      const calls: Array<{ method: string; path: string }> = [];
      const HL = { topic: { id: 'top_a' } };
      const S = { popOn: {} as Record<string, boolean> };
      g.HL = HL;
      g.S = S;
      g.render = () => {};
      g.popClose = (name: string) => { delete S.popOn[name]; };
      g.document = { getElementById: () => null };
      const ui = sessionsViewMod.default({
        key: (name: string) => 'plugin:sessions/' + name,
        t: (key: string) => key,
        shown: () => true,
        fail: (err: unknown) => { throw err; },
        render: () => {},
        topic: () => HL.topic,
        popIsOpen: (name: string) => !!S.popOn[name],
        popOpen: (name: string) => { S.popOn[name] = true; },
        closePop: (name: string) => { delete S.popOn[name]; },
        clearPop: (name: string) => { delete S.popOn[name]; },
        request: async (method: string, path: string) => {
          calls.push({ method, path });
          if (method !== 'GET') return pending.promise;
          const isA = path.includes('/top_a/');
          return {
            members: [{ id: isA ? 'mem_a' : 'mem_b', name: isA ? 'A' : 'B', sessionId: null }],
            dirs: [isA ? '/dir-a' : '/dir-b'],
            ...(isA && action === 'clear' ? { found: { memberId: 'mem_a', cwd: '/dir-a', sessions: [] } } : {}),
          };
        },
      });
      ui.update();
      await tick();
      ui.actions.hlSessOpen();
      ui.inputs.hlSessIdInput({ target: { value: 'id-a' } });
      const inflight = ui.actions[{ find: 'hlSessFind', adopt: 'hlSessAdoptInput', clear: 'hlSessClear' }[action]]();

      (g.popClose as (k: string) => void)('hl.sessions.adopt');
      HL.topic = { id: 'top_b' };
      ui.update();
      await tick();
      ui.actions.hlSessOpen();
      ui.inputs.hlSessIdInput({ target: { value: 'draft-b' } });

      if (failure) pending.reject(new Error('stale failure'));
      else pending.resolve({});
      await inflight;

      const dlg = ui.models.hlSessionsAdopt();
      assert.equal(S.popOn['hl.sessions.adopt'], true, `${action}/${failure}: B dialog stays open`);
      assert.equal(dlg.visible, true);
      assert.equal(dlg.memberId, 'mem_b');
      assert.equal(dlg.sessionId, 'draft-b');
      assert.equal(dlg.error, '');
      assert.equal(calls.at(-1)?.path, '/api/topics/top_b/sessions', `${action}/${failure}: does not reload topic A`);
    }

    // 2. Member round-trip A -> B -> A and out-of-order concurrent finds preserve current selection and results.
    {
      const createRoundTripFixture = async () => {
        let found: { memberId: string; cwd: string; sessions: Array<{ id: string }> } | undefined;
        const pending: Array<{ path: string; body: Record<string, string>; resolve: () => void; reject: (err: Error) => void }> = [];
        const HL = { topic: { id: 'top_same' } };
        const S = { popOn: {} as Record<string, boolean> };
        g.HL = HL;
        g.S = S;
        g.render = () => {};
        g.popClose = (name: string) => { delete S.popOn[name]; };
        g.document = { getElementById: () => null };
        const ui = sessionsViewMod.default({
          key: (name: string) => 'plugin:sessions/' + name,
          t: (key: string) => key,
          shown: () => true,
          fail: (err: unknown) => { throw err; },
          render: () => {},
          topic: () => HL.topic,
          popIsOpen: (name: string) => !!S.popOn[name],
          popOpen: (name: string) => { S.popOn[name] = true; },
          closePop: (name: string) => { delete S.popOn[name]; },
          clearPop: (name: string) => { delete S.popOn[name]; },
          request: async (method: string, path: string, body?: Record<string, string>) => {
            if (method === 'GET') {
              return {
                members: [{ id: 'm1', name: 'Dex', sessionId: null }, { id: 'm2', name: 'Pinion', sessionId: null }],
                dirs: ['/d'],
                found,
              };
            }
            const reply = Promise.withResolvers<unknown>();
            pending.push({
              path,
              body: body || {},
              reject: reply.reject,
              resolve() {
                if (path.endsWith('/find')) {
                  found = { memberId: body!.memberId, cwd: body!.cwd, sessions: [{ id: 'found-' + body!.memberId }] };
                  reply.resolve({ cwd: found.cwd, sessions: found.sessions });
                } else {
                  reply.resolve({ sessionId: body!.sessionId });
                }
              },
            });
            return reply.promise;
          },
        });
        ui.update();
        await tick();
        ui.actions.hlSessOpen();
        return { ui, S, pending };
      };

      // A -> B -> A: stale adopt success keeps dialog open and preserves new draft.
      {
        const { ui, S, pending } = await createRoundTripFixture();
        ui.inputs.hlSessIdInput({ target: { value: 'pending-a' } });
        const inflight = ui.actions.hlSessAdoptInput();
        ui.changes.hlSessMember({ target: { value: 'm2' } });
        ui.changes.hlSessMember({ target: { value: 'm1' } });
        ui.inputs.hlSessIdInput({ target: { value: 'new-draft-a' } });
        assert.equal(ui.models.hlSessionsAdopt().busy, false);
        pending[0].resolve();
        await inflight;
        assert.equal(S.popOn['hl.sessions.adopt'], true);
        assert.equal(ui.models.hlSessionsAdopt().memberId, 'm1');
        assert.equal(ui.models.hlSessionsAdopt().sessionId, 'new-draft-a');
      }

      // A -> B -> A: stale find failure does not clobber the new draft or surface stale error.
      {
        const { ui, S, pending } = await createRoundTripFixture();
        const inflight = ui.actions.hlSessFind();
        ui.changes.hlSessMember({ target: { value: 'm2' } });
        ui.changes.hlSessMember({ target: { value: 'm1' } });
        ui.inputs.hlSessCwdInput({ target: { value: '/new-draft' } });
        pending[0].reject(new Error('old lookup failed'));
        await inflight;
        const dlg = ui.models.hlSessionsAdopt();
        assert.equal(S.popOn['hl.sessions.adopt'], true);
        assert.equal(dlg.cwd, '/new-draft');
        assert.equal(dlg.error, '');
      }

      // Out-of-order finds (A started first, B resolves first, A resolves late): B's results remain visible.
      {
        const { ui, pending } = await createRoundTripFixture();
        const findA = ui.actions.hlSessFind();
        ui.changes.hlSessMember({ target: { value: 'm2' } });
        const findB = ui.actions.hlSessFind();
        pending[1].resolve();
        await findB;
        assert.deepEqual(ui.models.hlSessionsAdopt().foundRows.map((r: { sessionId: string }) => r.sessionId), ['found-m2']);
        pending[0].resolve();
        await findA;
        assert.deepEqual(ui.models.hlSessionsAdopt().foundRows.map((r: { sessionId: string }) => r.sessionId), ['found-m2']);
      }
    }

    // 3. Directory picker callback follows the same topic + dialog + member ownership.
    {
      const calls: Array<{ method: string; path: string; body?: unknown }> = [];
      let pickedCb: ((p: string) => void) | null = null;
      const HL = { topic: { id: 'top_pick' } };
      const S = { popOn: {} as Record<string, boolean> };
      g.HL = HL;
      g.S = S;
      g.render = () => {};
      g.popClose = (name: string) => { delete S.popOn[name]; };
      g.hlDirPick = (_title: string, cb: (p: string) => void) => { pickedCb = cb; };
      g.document = { getElementById: () => null };
      const ui = sessionsViewMod.default({
        key: (name: string) => 'plugin:sessions/' + name,
        t: (key: string) => key,
        shown: () => true,
        fail: (err: unknown) => { throw err; },
        render: () => {},
        topic: () => HL.topic,
        popIsOpen: (name: string) => !!S.popOn[name],
        popOpen: (name: string) => { S.popOn[name] = true; },
        closePop: (name: string) => { delete S.popOn[name]; },
        clearPop: (name: string) => { delete S.popOn[name]; },
        pickDirectory: (_title: string, cb: (p: string) => void) => { pickedCb = cb; },
        request: async (method: string, path: string, body?: unknown) => {
          calls.push({ method, path, body });
          return { members: [{ id: 'm1', name: 'Dex', sessionId: null }, { id: 'm2', name: 'Pinion', sessionId: null }], dirs: ['/d'] };
        },
      });
      ui.update();
      await tick();
      ui.actions.hlSessOpen();

      // Switch member A -> B -> A before picker resolves -> still ignored because selection generation advanced.
      ui.actions.hlSessPickDir();
      const cbRoundTrip = pickedCb!;
      ui.changes.hlSessMember({ target: { value: 'm2' } });
      ui.changes.hlSessMember({ target: { value: 'm1' } });
      cbRoundTrip('/ignored-roundtrip');
      assert.equal(calls.some((c) => c.method === 'POST'), false);

      // Switch member before picker resolves -> ignored.
      ui.actions.hlSessPickDir();
      const cbMember = pickedCb!;
      ui.changes.hlSessMember({ target: { value: 'm2' } });
      cbMember('/ignored-member');
      assert.equal(calls.some((c) => c.method === 'POST'), false);

      // Close and reopen dialog before picker resolves -> ignored.
      ui.actions.hlSessPickDir();
      const cbReopen = pickedCb!;
      (g.popClose as (k: string) => void)('hl.sessions.adopt');
      ui.actions.hlSessOpen();
      cbReopen('/ignored-reopen');
      assert.equal(calls.some((c) => c.method === 'POST'), false);

      // Same topic, dialog, and member (m2) -> triggers find.
      ui.actions.hlSessPickDir();
      pickedCb!('/valid-dir');
      await tick();
      const post = calls.find((c) => c.method === 'POST');
      assert.equal(post?.path, '/api/topics/top_pick/sessions/find');
      assert.deepEqual(post?.body, { memberId: 'm2', cwd: '/valid-dir' });

      // Switch topic before picker resolves -> ignored.
      ui.actions.hlSessPickDir();
      const cbTopic = pickedCb!;
      HL.topic = { id: 'top_other' };
      ui.update();
      await tick();
      cbTopic('/ignored-topic');
      assert.equal(calls.filter((c) => c.method === 'POST').length, 1);
    }
  } finally {
    Object.assign(g, saved);
  }
});

test('the Skills page groups sources and installs globally through its three panes and overwrite confirmation', async () => {
  const skillsPdl = JSON.parse(readPlugin('skills/console/pdl.json'));
  const split = skillsPdl.views['page.skills'].blocks.find((block: { type?: string }) => block.type === 'split');
  const install = split.left[0].actions.find((action: { act: string }) => action.act === 'plugin:skills/hlSkillInstall');
  assert.deepEqual([install.label, install.when], ['t:skills.skillInstall', '$.canInstallSkill']);
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/icons.js', 'pdl/library/identity.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js',
    'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/overlays.js', 'pdl/library/shell.js', 'pdl/library/markdown-text.js', 'pdl/library/markdown.js',
    'pdl/library/blocks.js', 'pdl/library/rows.js');
  assert.equal(nav.run(`pdlPluginRejects(${JSON.stringify(skillsPdl)}, 'skills').length`), 0);
  nav.run(`
    Object.assign(PDL_VIEWS, pdl.views);
    Object.assign(PDL_ROWS, pdl.rows);
    render = () => {};
    hlEnsure = () => {};
    const builtin = { name: 'alpha', origin: 'builtin', layer: 'plugin', plugin: 'Fixture', description: 'Bundled', enabled: true, file: '/plugin/alpha/SKILL.md' };
    const custom = { name: 'zeta', origin: 'custom', layer: 'global', description: 'User guide', enabled: true, file: '/global/zeta/SKILL.md',
      shadowed: [{ origin: 'builtin', layer: 'plugin', plugin: 'Fixture' }] };
    const calls = [];
    const pickCalls = [];
    let nextPick = [];
    hlPickFileSources = async (options) => {
      pickCalls.push(options);
      return nextPick;
    };
    document.getElementById = id => ({
      'hl-skill-url': { value: 'https://example.invalid/guide.md' },
      'hl-skill-directory': { value: '/local/skill' }
    }[id] || null);
    hlFetch = async (method, path, body) => {
      calls.push({ method, path, body });
      if (method === 'GET' && path === '/api/skills') return { skills: [builtin, custom] };
      if (method === 'GET' && path === '/api/skills/alpha') return { text: '' };
      if (method === 'GET' && path.indexOf('/api/skills/') === 0) return { text: '# Guide' };
      if ((body.source.kind === 'directory' || body.source.url === 'file:///local/guide.zip') && !body.replace) {
        throw Object.assign(new Error('Override <Fixture>'), { status: 409 });
      }
      return { skill: custom, scan: { warnings: body.replace ? [{ file: 'SKILL.md', line: 6, rule: 'prompt-override', detail: 'Warning' }] : [] } };
    };
  `);
  mountConsolePlugin(nav, 'skills');
  nav.run("go('skills'); PLUG_INDEX.get('skills').ui.update();");
  await new Promise((r) => setTimeout(r, 0));
  nav.run("A['plugin:skills/hlSkillPagePick']({ k: 's:zeta' })");
  const loadingHtml = nav.run("pdlViewOf('page.skills', VM['plugin:skills/page']())") as string;
  assert.match(loadingHtml, /<h2 class="section-title">SKILL\.md<\/h2><div class="vw-label below">\/global\/zeta\/SKILL\.md<\/div>/);
  assert.doesNotMatch(loadingHtml, /class="md\b/);
  await new Promise((r) => setTimeout(r, 0));
  const loadedHtml = nav.run("pdlViewOf('page.skills', VM['plugin:skills/page']())") as string;
  assert.match(loadedHtml, /<div class="vw-label below">\/global\/zeta\/SKILL\.md<\/div>/);
  assert.match(loadedHtml, /Guide/);
  nav.run("A['plugin:skills/hlSkillPagePick']({ k: 's:alpha' })");
  await new Promise((r) => setTimeout(r, 0));
  const emptyHtml = nav.run("pdlViewOf('page.skills', VM['plugin:skills/page']())") as string;
  assert.match(emptyHtml, /<h2 class="section-title">SKILL\.md<\/h2><div class="vw-label below">\/plugin\/alpha\/SKILL\.md<\/div>/);
  assert.doesNotMatch(emptyHtml, /class="md\b/);
  nav.run("A['plugin:skills/hlSkillPagePick']({ k: 's:zeta' })");
  const value = (code: string) => JSON.parse(nav.run('JSON.stringify(' + code + ')') as string);
  assert.deepEqual(value("VM['plugin:skills/page']().groups.map(g => [g.title, g.items[0].state])"), [
    ['自定义', '自定义 · 全局目录'], ['内置', '内置 · 插件「Fixture」'],
  ]);
  assert.equal(nav.run("VM['plugin:skills/page']().sel.installInfo"), '自定义 · 全局目录 · 盖过插件「Fixture」的同名 Skill');
  nav.run("A['plugin:skills/hlSkillInstall']()");
  assert.deepEqual(value('S.dialog.panes.items.map(p => p.v)'), ['upload', 'url', 'directory']);
  assert.deepEqual(value('S.dialog.fields.map(f => f.id)'), ['hl-skill-upload', 'hl-skill-url', 'hl-skill-directory']);
  const fileDialogHtml = nav.run('dialogHtml(S.dialog)') as string;
  assert.match(fileDialogHtml, /data-act="plugin:skills\/hlSkillPickFile"/);
  assert.doesNotMatch(fileDialogHtml, /type="file"/);
  await nav.run("A['plugin:skills/hlSkillPickFile']()");
  await nav.run('dialogSubmit()');
  assert.equal(nav.run('S.dialog.error'), '请选择要安装的文件。');
  nav.run("nextPick = [{ path: '/local/guide.zip', url: 'file:///local/guide.zip' }]");
  await nav.run("A['plugin:skills/hlSkillPickFile']()");
  assert.equal(nav.run('S.dialog.error'), '');
  assert.equal(nav.run("dlgFieldById('hl-skill-upload').foot"), '/local/guide.zip');
  await nav.run('dialogSubmit()');
  assert.equal(nav.run('S.dialog.title'), '确认覆盖同名 Skill？');
  await nav.run('dialogSubmit()');
  nav.run("A['plugin:skills/hlSkillInstall'](); nextPick = [{ file: { name: 'Guide.md', size: 5, text: async () => 'Guide' } }]");
  await nav.run("A['plugin:skills/hlSkillPickFile']()");
  assert.equal(nav.run("dlgFieldById('hl-skill-upload').foot"), 'Guide.md');
  await nav.run('dialogSubmit()');
  nav.run("A['plugin:skills/hlSkillInstall'](); S.dialog.panes.cur = 'url'");
  await nav.run('dialogSubmit()');
  nav.run("A['plugin:skills/hlSkillInstall'](); S.dialog.panes.cur = 'directory'");
  await nav.run('dialogSubmit()');
  assert.equal(nav.run('S.dialog.title'), '确认覆盖同名 Skill？');
  assert.equal(nav.run('S.dialog.text'), 'Override &lt;Fixture&gt;');
  assert.equal(nav.run('calls.filter(call => call.method === "POST").length'), 5);
  await nav.run('dialogSubmit()');
  assert.deepEqual(value('pickCalls'), [
    { title: '选择 Skill 文件或包', accept: '.md,.tgz,.tar.gz,.zip', multiple: false },
    { title: '选择 Skill 文件或包', accept: '.md,.tgz,.tar.gz,.zip', multiple: false },
    { title: '选择 Skill 文件或包', accept: '.md,.tgz,.tar.gz,.zip', multiple: false },
  ]);
  assert.deepEqual(value('calls.filter(call => call.method === "POST")'), [
    { method: 'POST', path: '/api/skills/install', body: { source: { kind: 'url', url: 'file:///local/guide.zip' }, scope: 'global', replace: false } },
    { method: 'POST', path: '/api/skills/install', body: { source: { kind: 'url', url: 'file:///local/guide.zip' }, scope: 'global', replace: true } },
    { method: 'POST', path: '/api/skills/install', body: { source: { kind: 'upload', filename: 'Guide.md', content: 'Guide' }, scope: 'global', replace: false } },
    { method: 'POST', path: '/api/skills/install', body: { source: { kind: 'url', url: 'https://example.invalid/guide.md' }, scope: 'global', replace: false } },
    { method: 'POST', path: '/api/skills/install', body: { source: { kind: 'directory', path: '/local/skill' }, scope: 'global', replace: false } },
    { method: 'POST', path: '/api/skills/install', body: { source: { kind: 'directory', path: '/local/skill' }, scope: 'global', replace: true } },
  ]);
  assert.equal(nav.run('calls.filter(call => call.method === "GET" && call.path === "/api/skills").length'), 1);
  assert.equal(nav.run("VM['plugin:skills/page']().sel.key"), 's:zeta');
  assert.equal(nav.run('S.dialog.args.text'), 'SKILL.md:6 [prompt-override] Warning');
});

test('the terminal toolbar uses one power button and says a closed terminal is disconnected', () => {
  const terminal = JSON.parse(readPlugin('terminal/console/pdl.json'));
  const items = terminal.views['ws.terminal'].blocks[0].items;
  const buttons = items.filter((item: { type: string }) => item.type === 'button');
  assert.deepEqual(buttons.map((button: { icon: string; iconOnly: boolean; variant: string; act: string }) => [button.icon, button.iconOnly, button.variant, button.act.split('/').pop()]), [
    ['power', true, 'terminalOpen', 'hlTerminalOpen'],
    ['power', true, 'terminalOpen', 'hlTerminalAttach'],
    ['power', true, 'terminalClose', 'hlTerminalClose'],
  ]);
  assert.equal(terminal.i18n.zh.ended, '已断开');
  assert.equal(terminal.i18n.zh.disconnected, '已断开');
  assert.equal(terminal.i18n.en.ended, 'Disconnected');
  assert.match(readFileSync(new URL('../console/pdl/library/css/widgets.css', import.meta.url), 'utf8'), /\.btn\.term-close:hover.*var\(--danger\)/);
});

test('mounting the terminal workbench view checks hlView and opens the active topic PTY without rejecting the plugin', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/platform.js', 'pdl/engine/pdl-doc.js');
  const fragment = readPlugin('terminal/console/pdl.json');
  const factory = readPlugin('terminal/console/view.mjs').replace('export default ', '');
  const requests = await nav.run(`(async () => {
    const calls = [];
    window.top = window;
    location.hostname = '127.0.0.1';
    globalThis.render = () => {};
    globalThis.hlDrawSoon = () => {};
    globalThis.fetch = async (url, init) => {
      calls.push([init.method, url]);
      if (url.endsWith('/stream')) return { ok: true, status: 204, text: async () => '' };
      return { ok: true, status: 200, text: async () => '' };
    };
    fixtureTopics([
      { id: 'top_here', title: 'Here', archivedAt: null },
      { id: 'top_archived', title: 'Archived', archivedAt: 123 },
    ]);
    HL.topic = fixtureTopicAt(0);
    hlPluginIndexApply([{ name: 'terminal', state: 'started' }], {
      terminal: Object.assign({ revision: '1' }, ${fragment}),
    });
    const mount = (${factory});
    const mounted = mount({
      shown: hlViewShown, io: hlIoOn, emit: ioSend, tc, fail: hlFail,
      render: () => render(true), drawSoon: () => hlDrawSoon(),
      dialogState: () => S.dialog, topic: () => HL.topic,
      effectiveMain: hlEffectiveMain, viewVisible: hlView,
      registerTerminal(impl) { const prev = PLATFORM.terminal; PLATFORM.terminal = impl; return () => { PLATFORM.terminal = prev; }; },
    });
    ENGINE_PARTS.tabVisible = (place) => place === 'panel' ? ['terminal'] : [];
    S.panel = 'terminal';

    const initial = mounted.models.hlTerminal();
    mounted.update();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const afterEmpty = mounted.models.hlTerminal();

    mounted.select();
    await new Promise((resolve) => setTimeout(resolve, 0));

    HL.topic = fixtureTopicAt(1);
    mounted.update();
    const archived = mounted.models.hlTerminal();

    fixtureTopicAt(0).view = { main: 'terminal' };
    HL.topic = fixtureTopicAt(0);
    S.panel = null;
    mounted.update();
    await new Promise((resolve) => setTimeout(resolve, 0));

    mounted.dispose();
    return JSON.stringify({
      calls,
      initialState: [initial.canOpen, initial.canAttach, initial.canClose],
      afterEmpty: [afterEmpty.canOpen, afterEmpty.canAttach, afterEmpty.canClose],
      archivedCanOpen: archived.canOpen,
      rejected: hlPluginRejected('terminal'),
      allowed: hlPanelViewAllowed('terminal', 'top_here'),
    });
  })()`);
  assert.deepEqual(JSON.parse(requests), {
    calls: [
      ['POST', '/api/topics/top_here/terminal/stream'],
      ['POST', '/api/topics/top_here/terminal/open'],
      ['POST', '/api/topics/top_here/terminal/stream'],
      ['POST', '/api/topics/top_here/terminal/stream'],
    ],
    initialState: [false, false, false],
    afterEmpty: [true, false, false],
    archivedCanOpen: false,
    rejected: false,
    allowed: true,
  });
});

test('MCP page aligns built-in servers with external servers and opens tool schema dialogs on click', async () => {
  const mcpPdl = JSON.parse(readPlugin('mcp/console/pdl.json'));
  const extBlocks = (mcpPdl.views['page.mcp'].blocks.find((b: { type?: string }) => b.type === 'split') as any).right;
  const partSection = extBlocks.find((b: { from?: string }) => b.from === '$.sel.parts').blocks[0];
  const probeBtn = partSection.actions[0];
  assert.deepEqual([probeBtn.iconOnly, probeBtn.icon, probeBtn.busy, probeBtn.act], [true, 'refresh', '@actBusy', 'plugin:mcp/hlMcpProbe']);
  const partRow = partSection.blocks[0].row;
  assert.equal(partRow.act, 'plugin:mcp/hlMcpRow');
  assert.deepEqual(partRow.args, { a: '@go', k: '@mcp', t: '@tool' });
  const toolDlg = mcpPdl.views['dlg.hlMcpTool'];
  assert.ok(toolDlg, 'dlg.hlMcpTool view is declared');
  assert.ok(toolDlg.blocks.some((b: { title?: string }) => tZh(b.title) === '参数'));
  assert.ok(toolDlg.blocks.some((b: { title?: string }) => b.title === 'JSON Schema'));

  const nav = consoleNav(true);
  nav.run(`
    render = () => {};
    const mcpData = {
      host: [
        {
          server: 'hostlet',
          url: 'http://127.0.0.1:4170/mcp/hostlet',
          sources: [{ core: true, title: '宿主核心' }, { plugin: 'background', title: '后台任务' }],
          topics: [{ id: 'top_1', title: '测试主题', on: false }],
          tools: [
            {
              name: 'job_start',
              description: '启动耗时命令',
              source: { plugin: 'background', title: '后台任务' },
              inputSchema: { type: 'object', properties: { command: { type: 'string', description: '命令' }, note: { type: 'string' } }, required: ['command'] },
            },
          ],
        },
        {
          server: 'plans',
          url: 'http://127.0.0.1:4170/mcp/plans',
          sources: [{ plugin: 'plans', title: '规划' }],
          topics: [],
          tools: [
            { name: 'plan_list', description: '查规划', source: { plugin: 'plans', title: '规划' }, inputSchema: { type: 'object', properties: {} } },
          ],
        },
      ],
      external: [
        {
          name: 'playwright',
          description: '浏览器',
          enabled: true,
          command: 'npx',
          args: ['@playwright/mcp', '--profile', 'profile one'],
          target: 'npx @playwright/mcp --profile "profile one"',
          env: ['API_KEY'],
          topics: [],
          tools: [{ name: 'browser_navigate', description: '打开网页', inputSchema: { type: 'object', properties: { url: { type: 'string', description: '网址' } }, required: ['url'] } }],
        },
      ],
    };
    hlFetch = async (method, path) => method === 'GET' && path === '/api/mcp' ? mcpData : null;
    var opened = null;
    dialog = (spec) => { opened = spec; };
  `);
  assert.equal(nav.run(`pdlPluginRejects(${JSON.stringify(mcpPdl)}, 'mcp').length`), 0);
  mountConsolePlugin(nav, 'mcp');
  nav.run("go('mcp'); PLUG_INDEX.get('mcp').ui.update();");
  await new Promise((r) => setTimeout(r, 0));
  const items = JSON.parse(nav.run("JSON.stringify(VM['plugin:mcp/page']().groups.flatMap(g => g.items))") as string) as any[];
  const hostlet = items.find((x) => x.key === 'h:hostlet');
  const plans = items.find((x) => x.key === 'h:plans');
  const pw = items.find((x) => x.key === 'm:playwright');
  assert.deepEqual(hostlet.parts.map((p: any) => p.title), ['连接', '工具', '谁能用']);
  assert.equal(hostlet.parts[0].rows.find((r: any) => r.key === 'url').sub, 'http://127.0.0.1:4170/mcp/hostlet');
  assert.equal(hostlet.parts[0].rows.find((r: any) => r.key === 'auth').sub, 'Authorization: Bearer <实例令牌>');
  assert.equal(hostlet.parts[1].action.label, '探测');
  assert.equal(hostlet.parts[1].rows[0].act, 'plugin:mcp/hlMcpTool');
  assert.equal(hostlet.parts[1].rows[0].state, '后台任务 · 2 个参数');
  assert.equal(hostlet.parts[2].rows[1].go, 'chat-top_1');
  assert.equal(hostlet.parts[2].rows[1].sub, '主题单独设置');
  assert.equal(plans.parts[0].rows.find((r: any) => r.key === 'src').go, 'plugins/plans');
  assert.equal(plans.parts[0].rows.find((r: any) => r.key === 'src').sub, '插件「规划」（plans）');
  assert.equal(pw.parts[0].rows.find((r: any) => r.key === 'env').sub, 'API_KEY');
  assert.equal(pw.parts[1].rows[0].act, 'plugin:mcp/hlMcpTool');

  nav.run("A['plugin:mcp/hlMcpEdit']({ name: 'playwright' })");
  const editDlg = JSON.parse(nav.run('JSON.stringify(opened)') as string) as any;
  assert.equal(editDlg.title, '编辑 playwright');
  assert.equal(editDlg.text, undefined);
  assert.equal(editDlg.fields.find((f: any) => f.id === 'hl-mcp-target').value, 'npx @playwright/mcp --profile "profile one"');
  assert.ok(editDlg.fields.every((f: any) => f.id === 'hl-mcp-about' || Boolean(f.help)));

  nav.run("A['plugin:mcp/hlMcpTool']({ k: 'h:hostlet', t: 'job_start' })");
  const builtInDlg = JSON.parse(nav.run('JSON.stringify(opened)') as string) as any;
  assert.equal(builtInDlg.kind, 'hlMcpTool');
  assert.equal(builtInDlg.title, 'hostlet · job_start');
  assert.equal(builtInDlg.args.params.length, 2);
  assert.equal(builtInDlg.args.params[0].state, '必填');
  assert.equal(builtInDlg.args.params[1].state, '可选');
  assert.match(builtInDlg.args.schemaText, /"command"/);

  nav.run("A['plugin:mcp/hlMcpTool']({ k: 'm:playwright', t: 'browser_navigate' })");
  const extDlg = JSON.parse(nav.run('JSON.stringify(opened)') as string) as any;
  assert.equal(extDlg.title, 'playwright · browser_navigate');
  assert.equal(extDlg.args.params[0].title, 'url');
});

test('the signal workbench fragment uses public actions and its own view model', () => {
  const { run } = consoleNav();
  const fragment = readPlugin('signals/console/pdl.json');
  assert.equal(run(`pdlPluginRejects(${fragment}, 'signals').length`), 0);
  const schedule = readPlugin('schedule/console/pdl.json');
  assert.equal(run(`pdlPluginRejects(${schedule}, 'schedule').length`), 0);
});

test('plugins register workspace pages, workbench tabs, and a message action without adding to the sidebars', () => {
  assert.deepEqual(
    pdl.slots['nav.workspace'].kids.map((item: { id: string }) => item.id),
    ['new'],
  );
  assert.equal(
    pdl.slots['nav.settings'].kids.some((item: { id: string }) => item.id === 'memory'),
    false,
  );
  assert.deepEqual(JSON.parse(consoleNav().run("JSON.stringify(hlViewEntries('main').map((v) => v.id))")), ['chat', 'run', 'overview']);
  assert.deepEqual(pdl.spaces.workspace.routes, ['chat', 'home', 'trash']);

  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js');
  const index: Record<string, unknown> = Object.fromEntries(['works', 'schedule', 'plans', 'fts-tree', 'ops'].map((id) => {
    const fragment = JSON.parse(readPlugin(id + '/console/pdl.json'));
    return [id, {
      ...fragment,
      revision: id,
      views: Object.fromEntries(Object.entries(fragment.views).map(([key, view]) => {
        const { blocks, ...shell } = view as Record<string, unknown>;
        return [key, shell];
      })),
    }];
  }));
  index.fixture = {
    revision: 'fixture',
    views: {},
    inserts: [{
      id: 'msg.fixture',
      anchor: 'msg.quote',
      at: 'after',
      node: {
        id: 'msg.fixture',
        title: 'Fixture',
        icon: 'bookmark',
        open: { action: 'plugin:fixture/doThing', args: { mid: '@mid' } },
      },
    }],
  };
  nav.run(`
    PDL_SLOTS['nav.workspace'] = pdlClone(pdl.slots['nav.workspace']);
    PDL_SLOTS['chat.msg'] = pdlClone(pdl.slots['chat.msg']);
    PDL_SLOTS['panel.tools'] = { ...pdl.slots['panel.tools'], kids: [] };
    PDL_VIEWS['ws.run'] = pdlClone(pdl.views['ws.run']);
    pdlBaseTake();
    delete PAGES.plans;
    PLUG_ROUTES.clear();
    fetch = () => new Promise(() => {});
    const index = ${JSON.stringify(index)};
    const started = Object.keys(index).map(name => ({ name, state: 'started' }));
    hlPluginIndexApply(started, index);
  `);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(REGION_TABS.panel.menu())')), [
    'run', 'files', 'preview', 'schedule', 'plans', 'memory', 'ops.topic',
  ]);
  assert.equal(nav.run("pdlSlotOf('plugin:ops/open-ops')"), null);
  assert.equal(nav.run("pdlSlotOf('plugin:plans/msg.plan')"), null);
  assert.equal(nav.run("pdlSlotOf('plugin:fixture/msg.fixture')"), 'chat.msg');
  assert.equal(nav.run("pdlSlotOf('plugin:plans/panel.plans')"), 'panel.tools');
  assert.equal(nav.run("pdlPluginRejects({ vm: 'plugin:plans/hlPlans' }, 'plans').length"), 0);
  assert.equal(nav.run("pdlPluginRejects({ vm: 'plugin:plans/hlPlans' }, 'fts-tree').length"), 1);

  nav.click("hlOpen('#schedule')");
  assert.deepEqual(nav.state(), ['workspace', '#schedule', ['schedule']]);
  nav.click("hlOpen('#plans/plan_here')");
  assert.deepEqual(nav.state(), ['workspace', '#plans/plan_here', ['plans']]);
  nav.click("hlOpen('#memory')");
  assert.deepEqual(nav.state(), ['workspace', '#memory', ['memory']]);
  assert.equal(nav.run("hlViewShown('memory')"), true);
  nav.click("hlOpen('#ops')");
  assert.deepEqual(nav.state(), ['workspace', '#ops', ['ops']]);

  nav.run('hlPluginIndexApply([], {})');
  assert.equal(nav.run("pdlSlotOf('plugin:fixture/msg.fixture')"), null);
  assert.equal(nav.run("pdlSlotOf('plugin:plans/panel.plans')"), null);
  assert.equal(nav.run("PAGES.memory"), undefined);
  assert.equal(nav.run("hlViewShown('memory')"), false);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(REGION_TABS.panel.menu())')), ['run']);
});

test('a reloaded plugin keeps its panel tabs, but removed views and disabled plugins close them', () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js');
  const fragment = JSON.parse(readPlugin('schedule/console/pdl.json'));
  fragment.views = Object.fromEntries(Object.entries(fragment.views).map(([key, view]) => {
    const { blocks, ...shell } = view as Record<string, unknown>;
    return [key, shell];
  }));
  nav.run(`
    PDL_SLOTS['panel.tools'] = { ...pdl.slots['panel.tools'], kids: [] };
    pdlBaseTake();
    fetch = () => new Promise(() => {});
    var started = [{ name: 'schedule', state: 'started' }];
    var scheduleFragment = ${JSON.stringify(fragment)};
    function scheduleIndex(revision, withView) {
      return { schedule: { ...scheduleFragment, revision, topicViews: withView ? scheduleFragment.topicViews : [] } };
    }
    hlPluginIndexApply(started, scheduleIndex('one', true));
    rtOpen('panel', 'schedule');
  `);
  assert.equal(nav.run("rtHas('panel', 'schedule')"), true);

  nav.run("hlPluginIndexApply(started, scheduleIndex('two', true))");
  assert.equal(nav.run("rtHas('panel', 'schedule')"), true, 'reload with the same view keeps the tab');

  nav.run("hlPluginIndexApply(started, scheduleIndex('three', false))");
  assert.equal(nav.run("rtHas('panel', 'schedule')"), false, 'a view removed by the reload closes its tab');

  nav.run("hlPluginIndexApply(started, scheduleIndex('four', true)); rtOpen('panel', 'schedule')");
  assert.equal(nav.run("rtHas('panel', 'schedule')"), true);
  nav.run('hlPluginIndexApply([], {})');
  assert.equal(nav.run("rtHas('panel', 'schedule')"), false, 'a plugin leaving the index closes its tab');
});

test('usage search scopes only from its topic condition and ignores a response from the previous topic', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/rows.js', 'pdl/library/overlays.js');
  const factory = readPlugin('ops/console/view.mjs').match(/\/\* usage-view\.mjs \*\/[\s\S]*?return (function \(ui\) \{[\s\S]*?\r?\n\})\r?\n\s*\}\)\(\);/)![1]!;
  nav.run(`
    render = () => {};
    fixtureTopics([
      { id: 'top_a', title: 'Alpha', createdAt: 1, archivedAt: null },
      { id: 'top_b', title: 'Beta', createdAt: 2, pinned: true, archivedAt: null },
      { id: 'top_child', title: 'Child', createdAt: 3, parentId: 'top_a', archivedAt: null },
      { id: 'top_peer', title: 'Child', createdAt: 4, parentId: 'top_b', archivedAt: null },
      { id: 'top_archived', title: 'Archived', createdAt: 5, archivedAt: 6 },
    ]);
    const pending = [];
    let topicId = 'top_a';
    VM['plugin:ops/dashboard'] = () => ({ topicId, key: topicId || 'global', tab: 'usage' });
    const usage = (${factory})({
      key: key => key, t: key => key, lang: () => 'en', signal: new AbortController().signal,
      render: () => render(true),
      vm: vmRead,
      identity: hlIdentity,
      topicById: hlTopic,
      search: { value: labelSearchValue, clear: labelSearchClear, pick: A.labelSearchPick },
      request(method, path) {
        const query = Object.fromEntries(new URL(path, location.origin).searchParams);
        return new Promise(resolve => pending.push({ query, resolve }));
      }
    });
    function respond(index, turns, group = 'codex') {
      const total = { turns, coverage: { any: 0 } };
      pending[index].resolve({
        choices: {
          client: [], model: [], day: [],
          topic: [{ id: 'top_child', label: 'Child' }, { id: 'top_archived', label: 'Archived' }],
          member: [{ id: 'mem_ann', label: 'Ann' }, { id: 'mem_gone', label: '' }]
        },
        groups: [{ ...total, id: group, label: group, inputTokens: 800 }], total,
      });
      return new Promise(resolve => setTimeout(resolve, 0));
    }
    function chooseTopic(id) {
      A.labelSearchPick({ key: 'topicFilters', type: 'topic', id });
      usage.actions.filters();
    }
    usage.update();
  `);
  const query = () => JSON.parse(nav.run('JSON.stringify(pending.at(-1).query)'));
  const choices = (type: string) => JSON.parse(nav.run(`JSON.stringify(usage.models.summary().search.types.find(type => type.id === '${type}').values)`));
  const menu = (key: string) => nav.run(`PDL_COMPONENTS.labelSearch(usage.models.summary().search); labelSearchValue('${key}').menu()`) as string;
  const topicRows = (key: string) => [...menu(key).matchAll(/data-act="labelSearchPick" data-key="[^"]+" data-type="topic" data-id="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(query(), { groupBy: 'client', period: 'last7' });
  await nav.run('respond(0, 60)');
  assert.deepEqual([...menu('topicFilters').matchAll(/data-i="([^"]+)"/g)].map(match => match[1]), ['terminal', 'robot', 'users', 'hash', 'clock']);
  nav.run("A.labelSearchType({ key: 'topicFilters', type: 'topic' }); HU.pop = { kind: 'topic', q: '', parent: '', i: 0 }");
  const composerIds = () => JSON.parse(nav.run('JSON.stringify(VM.hlPop().items.map(item => item.id))'));
  assert.deepEqual(composerIds(), ['top_b', 'top_a']);
  assert.deepEqual(topicRows('topicFilters'), ['topic', 'subtree', ...composerIds(), 'top_archived']);
  assert.match(menu('topicFilters'), /data-act="labelSearchBranch" data-key="topicFilters" data-id="top_b"/);
  nav.run("A.labelSearchBranch({ key: 'topicFilters', id: 'top_b' }); HU.pop.parent = 'top_b'");
  assert.deepEqual(topicRows('topicFilters'), composerIds());
  assert.deepEqual(composerIds(), ['top_peer'], 'a live topic is selectable without any bills in the period');
  nav.run(`
    labelSearchPicker = labelSearchValue('topicFilters');
    popRead('labelSearch');
    labelSearchPicker = null;
    const beforeTyping = stateSnap();
    INPUTS.hlLabelSearch({ target: { dataset: { key: 'topicFilters' }, value: 'child' } });
    HU.pop.q = 'child';
  `);
  assert.equal(nav.run("readsHit(POP_READS.labelSearch.own, stateChanged(beforeTyping, stateSnap()))"), true,
    'typing refreshes the open picker even when its parent view stays put');
  assert.deepEqual(topicRows('topicFilters'), composerIds());
  assert.match(menu('topicFilters'), /Alpha › Child[\s\S]*Beta › Child/);
  nav.run("INPUTS.hlLabelSearch({ target: { dataset: { key: 'topicFilters' }, value: '' } })");
  assert.deepEqual(choices('member'), [
    { id: 'mem_ann', label: 'Ann', who: 'mem_ann' },
    { id: 'mem_gone', label: 'deletedMember', who: 'mem_gone' },
  ]);

  nav.run("chooseTopic('top_child')");
  assert.deepEqual(query(), { groupBy: 'client', period: 'last7', topicId: 'top_child' });
  nav.run("chooseTopic('topic')");
  assert.deepEqual(query(), { groupBy: 'client', period: 'last7', scopeTopicId: 'top_a', scope: 'topic' });
  nav.run("chooseTopic('subtree')");
  assert.deepEqual(query(), { groupBy: 'client', period: 'last7', scopeTopicId: 'top_a', scope: 'subtree' });

  nav.run("topicId = 'top_b'; usage.update()");
  assert.deepEqual(query(), { groupBy: 'client', period: 'last7', scopeTopicId: 'top_b', scope: 'subtree' });
  await nav.run('respond(4, 7)');
  await nav.run('respond(3, 30)');
  assert.equal(nav.run('usage.models.summary().table.rows[0].cells[0].text'), '7');
  assert.equal(nav.run('usage.models.summary().path.at(-1).label'), 'currentSubtree');

  nav.run("topicId = ''; usage.update()");
  assert.deepEqual(query(), { groupBy: 'client', period: 'last7' });
  await nav.run('respond(5, 60)');
  nav.run("A.labelSearchType({ key: 'filters', type: 'topic' })");
  assert.deepEqual(topicRows('filters'), ['top_b', 'top_a', 'top_archived']);

  nav.run("usage.changes.group({ target: { value: 'model' } })");
  const model = 'fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium';
  await nav.run(`respond(6, 1, ${JSON.stringify(model)})`);
  assert.equal(nav.run('usage.models.summary().chart.items[0].label'), model);
  assert.equal(nav.run('usage.models.summary().table.rows[1].label'), model);
});

test('fts-tree memory tab uses generic seg for overview, search, notes, and inspect, and keeps panel tab open across unique-group switch', async () => {
  const fragment = JSON.parse(readPlugin('fts-tree/console/pdl.json'));
  const seg = fragment.views['fts.memory'].blocks[0].items[0];
  assert.deepEqual([seg.type, seg.value, seg.options, seg.act], ['seg', '$.tab', '$.tabs', 'plugin:fts-tree/tab']);
  const searchSection = fragment.views['fts.search'].blocks[0];
  const [labelSearch, select] = searchSection.blocks[0].items;
  assert.equal(searchSection.blocks[0].items.length, 2);
  assert.deepEqual([labelSearch.type, labelSearch.use, labelSearch.props], ['component', 'labelSearch', '$.search']);
  assert.deepEqual([select.type, select.options, select.change, select.when], ['select', '$.modes', 'plugin:fts-tree/mode', '$.hasModes']);

  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/overlays.js');
  nav.run(`
    const memFrag = ${readPlugin('fts-tree/console/pdl.json')};
    defineI18nPack(memFrag.ns || 'ftsMemory', memFrag.i18n);
  `);
  nav.run(readPlugin('fts-tree/console/view.mjs').replace('export default', 'globalThis.mountFtsTree ='));
  nav.run(`
    let multiMode = true;
    const calls = [];
    const engineStatus = () => ({
      plugin: 'fts-tree', engineId: 'fts-tree', title: '树结构检索', about: '零模型',
      sync: { state: 'ready', syncedAt: 1735740000000, rebuiltAt: 1735736400000 },
      counts: { topic: 2, message: 10, note: 1, page: 3, file: 1 },
      modes: (multiMode ? ['graph', 'lexical'] : ['lexical']).map(id => ({ id, label: id })),
      engine: { state: 'ready', label: '零模型', tone: 'ok', rows: [{ label: '文档数', value: '17' }] },
    });
    let searchOverride = null;
    render = () => {};
    const memory = mountFtsTree({
      shown: () => true, key: id => id, dialog: () => {}, fail: error => { throw error; },
      t: (k, ...a) => tc('ftsMemory.' + k, ...a), tText: tcText, lang: () => S.lang,
      render: () => render(true),
      route: () => ({ route: S.route, tab: S.panel || null, topicId: HL.topic?.id || null, param: S.param ?? null, navSeq: NAV.seq, panelWide: !!S.panelWide }),
      isMessageDeleted: id => HL_DELETED.has(id),
      topicRef: hlTopicRef,
      line: hlLine,
      formatTime: hlMsgTime,
      search: { value: labelSearchValue, clear: labelSearchClear, pick: A.labelSearchPick },
      val,
      async request(method, path, body) {
        calls.push({ method, path, body });
        if (path === '/api/memory') return engineStatus();
        if (path.startsWith('/api/notes')) return [{ id: 'note_1', title: 'Rule', text: 'Keep it clean', tags: [], who: 'Owner', version: 1, state: 'active', updatedAt: 1735740000000, archived: false, path: '' }];
        if (path.startsWith('/api/memory/engines/fts-tree/inspect')) {
          return { documents: 17, passages: 20, entities: 5, indexBytes: 4096, edges: { total: 3, byKind: { parent: 1, topic_ref: 0, thread: 2, chat_link: 0 } } };
        }
        if (path.startsWith('/api/memory/search?')) {
          if (searchOverride) return searchOverride;
          const mode = new URLSearchParams(path.split('?')[1]).get('mode');
          return { by: mode || engineStatus().modes[0].id, total: 0, hits: [] };
        }
        return {};
      },
    });
  `);
  const vm = () => JSON.parse(nav.run('JSON.stringify(memory.models.view())'));
  const tick = () => nav.run('memory.events["memory.changed"]()');
  await tick();
  assert.deepEqual(vm().tabs.map((x: { v: string }) => x.v), ['overview', 'search', 'notes', 'inspect']);
  assert.equal(vm().tab, 'overview');
  assert.equal(vm().showOverview, true);
  assert.ok(vm().syncedAt && vm().syncedAt !== '—');
  assert.ok(vm().rebuiltAt && vm().rebuiltAt !== '—');
  assert.equal(vm().engineRows[0].value, '17');

  await nav.run('memory.actions.tab({ v: "search" })');
  assert.equal(vm().showSearch, true);
  assert.equal(vm().mode, 'graph');
  assert.equal(vm().hasModes, true);
  nav.run("labelSearchValue('memory').q = 'first query'");
  await nav.run('memory.actions.search()');
  await nav.run('memory.changes.mode({ target: { value: "lexical" } })');
  assert.match(nav.run('calls.at(-1).path'), /q=first\+query&mode=lexical$/);
  nav.run("labelSearchValue('memory').conds = [{type:'kind',id:'note'},{type:'kind',id:'file'},{type:'since',id:'2025-01-01',since:'2025-01-01'}]");
  await nav.run('memory.actions.search()');
  const filters = new URL(nav.run('calls.at(-1).path'), 'http://fixture').searchParams;
  assert.equal(filters.get('kinds'), 'note,file');
  assert.equal(filters.get('since'), '2025-01-01');
  nav.run("searchOverride = { by: 'exact', degraded: 'busy', partial: true, total: 9, hits: [] }");
  await nav.run('memory.actions.search()');
  assert.match(vm().by, /exact（已降级：并发检索较多，可稍后重试）.*至少 9 条/);
  nav.run("S.lang = 'en'");
  assert.match(vm().by, /exact \(fallback: busy, try again later\).*at least 9 found/);
  nav.run("S.lang = 'zh'");

  await nav.run('memory.actions.tab({ v: "notes" })');
  assert.equal(vm().showNotes, true);
  assert.equal(vm().notes.length, 1);
  assert.equal(vm().notes[0].title, 'Rule');

  await nav.run('memory.actions.tab({ v: "inspect" })');
  assert.equal(vm().showInspect, true);
  assert.equal(vm().inspectMetrics[0].value, '17');

  // Unique-group plugin swap (fts-tree -> memory-atlas) keeps an open topic memory panel tab alive.
  const navSwap = consoleNav(true);
  navSwap.load('pdl/engine/pdl-doc.js', 'pdl/library/tabs.js');
  const ftsPdl = JSON.parse(readPlugin('fts-tree/console/pdl.json'));
  const altPdl = {
    topicViews: [{ id: 'memory', view: 'ws.memory', title: 'Atlas', icon: 'memory', group: 'code', places: ['main', 'panel'] }],
    views: { 'page.memory': { page: true, route: 'memory', space: 'workspace', blocks: [] }, 'ws.memory': { blocks: [] } },
  };
  navSwap.run(`
    ENGINE_PARTS.pluginLoad = () => Promise.resolve({});
    PDL_SLOTS['panel.tools'] = { ...pdl.slots['panel.tools'], kids: [] };
    pdlBaseTake();
    hlPluginIndexApply([{ name: 'fts-tree', state: 'started' }], { 'fts-tree': ${JSON.stringify({ ...ftsPdl, revision: 'fts1' })} });
    fixtureTopics([{ id: 'top_swap', title: 'Swap', archivedAt: null }]);
    HL.topic = { id: 'top_swap', messages: [], live: {}, turns: {}, unread: [], attach: [], text: '', openFloors: new Set(), expandedRetries: new Set() };
    S.thread = 'top_swap';
    go('chat', { p: 'top_swap' });
    hlPanelApplyTopic('top_swap');
    ENGINE_PARTS.openTab('panel', 'memory');
  `);
  assert.equal(navSwap.run('S.panel'), 'memory');
  navSwap.run(`
    hlPluginIndexApply([{ name: 'memory-atlas', state: 'started' }], { 'memory-atlas': ${JSON.stringify({ ...altPdl, revision: 'atlas1' })} });
  `);
  assert.equal(navSwap.run('S.panel'), 'memory', 'swapping unique-group memory plugins preserves the open memory panel tab');
  assert.equal(navSwap.run("VIEW_ENTRIES.get('memory')?.plugin"), 'memory-atlas');
});

test('returning to a new topic closes the workbench consistently without disabling it for the next topic', () => {
  const nav = consoleNav(true);
  nav.run(`
    fixtureTopics([{ id: 'top_a', title: '主题 A', archivedAt: null }]);
    HL.topic = { id: 'top_a', messages: [], live: {}, turns: {}, unread: [], attach: [], text: '', openFloors: new Set(), expandedRetries: new Set() };
    S.thread = 'top_a';
    go('chat', { p: 'top_a' });
    hlPanelApplyTopic('top_a');
    S.panelWide = true;
    S.ws.pop = 'launcher';
  `);
  assert.equal(nav.run('S.panel'), 'overview');
  assert.equal(nav.run('REGION_TABS.panel.visible()'), true);

  nav.run('A.hlNew()');
  assert.equal(nav.run('HL.topic'), null);
  assert.equal(nav.run('S.thread'), null);
  assert.equal(nav.run('S.panel'), null);
  assert.equal(nav.run('S.panelWide'), false);
  assert.equal(nav.run('S.ws.pop'), null);
  assert.equal(nav.run('hlPanelProfiles().length'), 0);
  assert.equal(nav.run('REGION_TABS.panel.visible()'), false);
  assert.equal(nav.run("hlViewShown('memory')"), false);

  // Tracked dependency check: visible() reads S.thread so ctLeaf invalidates on topic <-> new topic.
  nav.run(`
    const reads = new Set();
    READ_SCOPES.push(reads);
    try { REGION_TABS.panel.visible(); } finally { READ_SCOPES.pop(); }
    globalThis._panelVisibleReads = Array.from(reads);
  `);
  assert.equal(nav.run('_panelVisibleReads.includes("~S.thread")'), true);

  // Opening the topic from another route restores its workbench.
  nav.run(`
    go('plans', {});
    HL.topic = { id: 'top_a', messages: [], live: {}, turns: {}, unread: [], attach: [], text: '', openFloors: new Set(), expandedRetries: new Set() };
    S.thread = 'top_a';
    hlPanelApplyTopic('top_a');
    go('chat', { p: 'top_a' });
  `);
  assert.equal(nav.run('S.panel'), 'overview');
  assert.equal(nav.run('REGION_TABS.panel.visible()'), true);
});

test('registered default workbench tabs are available beside the homepage and respect the topic and browser choices', () => {
  const nav = consoleNav(true);
  nav.run('hlFetch = async () => []; render = () => {};');
  mountConsolePlugin(nav, 'works');
  const { run } = nav;
  run(`
    document.visibilityState = 'hidden';
    const topic = { id: 'top_a', view: null };
    fixtureTopics([topic]);
    HL.topic = { id: topic.id, text: '' };
    registerView({ id: 'demo.panel', places: ['panel'], entry: true, defaultPanelTab: true });
    hlPanelApplyTopic(topic.id);
  `);
  assert.equal(run('S.panel'), 'overview');
  assert.equal(run("rtHas('panel', 'demo.panel')"), true);
  run(`
    topic.view = { panel: 'run', tabs: ['files'] };
    hlPanelApplyTopic(topic.id);
  `);
  assert.equal(run('S.panel'), 'run');
  assert.equal(run("rtHas('panel', 'files') && rtHas('panel', 'demo.panel')"), true);
  run(`
    A.hlPanel(); hlPanelRemember();
    topic.view = null;
    hlPanelApplyTopic(topic.id);
  `);
  assert.equal(run('S.panel'), null);
});

function workbenchBrowser(prefs = new Map<string, string>()) {
  const nav = consoleNav(true, prefs);
  nav.load('pdl/library/tabs.js');
  nav.run('hlFetch = async () => []; render = () => {};');
  mountConsolePlugin(nav, 'works');
  nav.run(`
    hlViewChanged = () => {};
    REGION_TABS.panel.afterSwitch = hlViewChanged;
    S.treeLoaded = {};
    document.visibilityState = 'hidden';
    render = () => hlPanelRemember();
    function visit(id, view) {
      if (!hlTopic(id)) hlRememberTopic({ id, title: id, view });
      HL.topic = { id }; S.thread = id;
      hlTopicVisitReset(); hlPanelApplyTopic(id); render();
    }
    function layout() {
      return { tabs: rtKeys('panel'), active: navTabCur('panel'), open: !!S.panel,
        width: S.ws.width, wide: S.panelWide, split: navTabs('panel').split || null };
    }
  `);
  return nav.run;
}

test('the narrow workbench starts closed, reopens the selected tab and keeps desktop visibility independent', () => {
  const run = workbenchBrowser();
  run(`
    function resizeDrawer(narrow) { DRAWER_MEDIA.matches = narrow; hlDrawerLayoutChanged(); }
    visit('alpha'); S.panel = 'run'; render();
    visit('beta'); A.hlPanel();
    resizeDrawer(true); visit('new');
  `);
  assert.equal(run('S.panel'), null);
  assert.equal(run('VM.hlTopicShell().panelClosed'), true);
  assert.equal(run('A.hlPanel(); S.panel'), 'overview');
  assert.equal(run("A.hlPanel(); hlPanelProfiles().some(p => p.id === 'new')"), false);
  assert.equal(run("visit('alpha'); S.panel"), null);
  assert.equal(run('A.hlPanel(); S.panel'), 'run');
  assert.equal(run('A.hlPanel(); A.hlPanel(); S.panel'), 'run');
  assert.equal(run("hlPanelApplyTopic('alpha'); S.panel"), 'run', 'reconciling a visible drawer keeps it open');
  assert.equal(run("A.hlPanel(); hlPanelApplyTopic('alpha'); S.panel"), null);
  assert.equal(run('resizeDrawer(false); S.panel'), 'run');
  assert.equal(run('resizeDrawer(true); S.panel'), null);
  run("visit('beta'); A.hlPanel(); S.panel = 'files'; render(); resizeDrawer(false)");
  assert.equal(run('S.panel'), null, 'choosing a tab in the drawer preserves a closed desktop layout');
  assert.equal(run("navTabCur('panel')"), 'files');
});

test('a narrow message link reveals the conversation even with a pinned tab or a different main view', () => {
  const run = workbenchBrowser();
  run(`
    DRAWER_MEDIA.matches = true;
    visit('alpha'); S.panel = 'run'; render(); TAB_OPS.pin({ k: 'run' }, 'panel');
    visit('beta');
    let jumped;
    hlJumpToMessage = (topic, mid) => { jumped = [topic.id, mid, hlEffectiveMain(), S.panel]; };
  `);
  assert.equal(run('S.panel'), null);
  assert.equal(run("navTabCur('panel')"), 'run');
  run("A.hlPanel(); hlOpen('chat-beta/msg_1')");
  assert.deepEqual(JSON.parse(run('JSON.stringify(jumped)')), ['beta', 'msg_1', 'chat', null]);
  assert.equal(run("S.navOpen = true; hlOpen('chat-beta/msg_1'); S.navOpen"), false, 'inbox navigation within a topic dismisses the left drawer');
  assert.equal(run("hlOpen('chat-beta?tab=run'); S.panel"), 'run', 'an explicit workbench link still opens the tab');
  run("visit('docs', { main: 'files', panel: 'chat' }); hlOpen('chat-docs/msg_2')");
  assert.deepEqual(JSON.parse(run('JSON.stringify(jumped)')), ['docs', 'msg_2', 'chat', null]);
  assert.equal(run("visit('docs'); hlEffectiveMain()"), 'files', 'the declared main view survives the jump');
  assert.equal(run('S.panel'), null);
});

test('only a deliberate single-touch swipe from the right edge clicks the visible drawer handle', () => {
  const nav = consoleNav(true);
  nav.run('const shellBoot = START.boot.length');
  nav.load('pdl/library/shell.js');
  const { run } = nav;
  run(`
    const listeners = {};
    document.addEventListener = (type, fn) => { listeners[type] = fn; };
    START.boot.slice(shellBoot).forEach(fn => fn());
    window.innerWidth = 390;
    window.getSelection = () => ({ isCollapsed: true });
    let clicks = 0;
    const handle = { offsetWidth: 24, click() { clicks++; }, parentElement: { contains: () => true } };
    const column = { querySelector: () => handle };
    const target = { parentElement: handle.parentElement, closest: sel => sel === '.main-col' ? column : null };
    function swipe(x, dx, dy, fingers = 1) {
      listeners.touchstart({ target, touches: Array(fingers).fill({ clientX: x, clientY: 250 }) });
      listeners.touchend({ touches: [], changedTouches: [{ clientX: x + dx, clientY: 250 + dy }] });
    }
    swipe(370, -150, 0);
    DRAWER_MEDIA.matches = true;
    swipe(180, -150, 0); swipe(370, -60, 180); swipe(370, -20, 0); swipe(370, -150, 0, 2);
    handle.offsetWidth = 0; swipe(370, -150, 0);
  `);
  assert.equal(run('clicks'), 0);
  assert.equal(run('handle.offsetWidth = 24; swipe(370, -110, 8); clicks'), 1);
});

test('workbench profiles restore tab order, selection, split, width and visibility independently across topics and reload', () => {
  const prefs = new Map<string, string>();
  const run = workbenchBrowser(prefs);
  run(`
    store.set('panelOff', true); store.set('panelTab', 'run'); store.set('wsW', 900);
    visit('alpha'); S.panel = 'run'; S.panel = 'files';
    TAB_OPS.order({ keys: ['files', 'run'] }, 'panel');
    TAB_OPS.split({}, 'panel'); TAB_OPS.splitPick({ k: 'run' }, 'panel');
    S.panelWide = true; RESIZERS.panel.commit(414); A.hlPanel();
  `);
  const alpha = { tabs: ['overview', 'files', 'run'], active: 'files', open: false, width: 414, wide: true,
    split: { left: 'files', right: 'run' } };
  assert.deepEqual(JSON.parse(run('JSON.stringify(layout())')), alpha);
  run("visit('beta');");
  assert.deepEqual(JSON.parse(run('JSON.stringify(layout())')), {
    tabs: ['overview'], active: 'overview', open: true, width: null, wide: false, split: null,
  });
  run("S.panel = 'preview'; render(); visit('alpha');");
  assert.deepEqual(JSON.parse(run('JSON.stringify(layout())')), alpha);
  const reloaded = workbenchBrowser(prefs);
  reloaded("visit('alpha')");
  assert.deepEqual(JSON.parse(reloaded('JSON.stringify(layout())')), alpha);
  reloaded("A.hlPanel(); visit('beta')");
  assert.deepEqual(JSON.parse(reloaded('JSON.stringify(layout())')), {
    tabs: ['overview', 'preview'], active: 'preview', open: true, width: null, wide: false, split: null,
  });
  assert.equal(reloaded("hlPanelProfiles().find(p => p.id === 'alpha').open"), true);
});

test('pinned workbench tabs persist across topics, stay active while carried open, and unpin on toggle or close', () => {
  const prefs = new Map<string, string>();
  const run = workbenchBrowser(prefs);
  run(`
    registerView({ id: 'plans', title: '规划', icon: 'list', places: ['panel'] });
    // Topic beta has its own saved closed profile with files tab.
    visit('beta'); S.panel = 'files'; render(); A.hlPanel();
    // In alpha, open plans and pin it across topics.
    visit('alpha'); S.panel = 'run'; S.panel = 'plans'; render();
    TAB_OPS.pin({ k: 'plans' }, 'panel');
  `);
  assert.deepEqual(JSON.parse(run('JSON.stringify(hlPanelPinned())')), ['plans']);
  // Pinned tab moves to front right after home.
  assert.deepEqual(JSON.parse(run('JSON.stringify(layout())')), {
    tabs: ['overview', 'plans', 'run'], active: 'plans', open: true, width: null, wide: false, split: null,
  });
  // Switching to beta keeps panel open on pinned plans while preserving beta's own files tab and saved profile.
  run("visit('beta');");
  assert.deepEqual(JSON.parse(run('JSON.stringify(layout())')), {
    tabs: ['overview', 'plans', 'files'], active: 'plans', open: true, width: null, wide: false, split: null,
  });
  assert.deepEqual(JSON.parse(run("JSON.stringify(hlPanelProfiles().find(p => p.id === 'beta'))")), {
    id: 'beta', tabs: ['files'], active: 'files', open: false, width: null, wide: false, split: null,
  });
  // Switching to an untouched topic gamma also carries pinned plans open.
  run("visit('gamma');");
  assert.deepEqual(JSON.parse(run('JSON.stringify(layout())')), {
    tabs: ['overview', 'plans'], active: 'plans', open: true, width: null, wide: false, split: null,
  });
  // Custom-main topic (e.g. travel main + chat panel): main stays travel, workbench keeps both pinned plans and default chat tab.
  run(`
    registerView({ id: 'travel', title: '旅行', icon: 'map', places: ['main', 'panel'] });
    visit('trip', { main: 'travel', panel: 'chat' });
  `);
  assert.equal(run("hlEffectiveMain('trip')"), 'travel');
  assert.deepEqual(JSON.parse(run('JSON.stringify(layout())')), {
    tabs: ['overview', 'plans', 'chat'], active: 'plans', open: true, width: null, wide: false, split: null,
  });
  // Jumping to a message in a custom-main topic reveals chat in the workbench while keeping pinned plans in the strip.
  run("ENGINE_PARTS.openTab('panel', 'chat'); render();");
  assert.deepEqual(JSON.parse(run('JSON.stringify(layout())')), {
    tabs: ['overview', 'plans', 'chat'], active: 'chat', open: true, width: null, wide: false, split: null,
  });
  // Switching back to pinned plans carries it again; switching to unpinned tab clears carry-over.
  run("visit('gamma'); S.panel = 'run'; render(); visit('beta');");
  assert.deepEqual(JSON.parse(run('JSON.stringify(layout())')), {
    tabs: ['overview', 'plans', 'files'], active: 'files', open: false, width: null, wide: false, split: null,
  });
  // Reload restores pinned tab even when plugin view registers after initial visit.
  const reloadedNav = consoleNav(true, prefs);
  reloadedNav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/blocks.js', 'pdl/library/tabs.js');
  reloadedNav.run('hlFetch = async () => []; render = () => {};');
  mountConsolePlugin(reloadedNav, 'works');
  reloadedNav.run(`
    hlViewChanged = () => {};
    REGION_TABS.panel.afterSwitch = hlViewChanged;
    S.treeLoaded = {};
    document.visibilityState = 'hidden';
    render = () => hlPanelRemember();
    function visit(id, view) {
      if (!hlTopic(id)) hlRememberTopic({ id, title: id, view });
      HL.topic = { id }; S.thread = id;
      hlTopicVisitReset(); hlPanelApplyTopic(id); render();
    }
    function layout() {
      return { tabs: rtKeys('panel'), active: navTabCur('panel'), open: !!S.panel,
        width: S.ws.width, wide: S.panelWide, split: navTabs('panel').split || null };
    }
  `);
  const reloaded = reloadedNav.run;
  reloaded("visit('alpha');");
  assert.equal(reloaded("rtHas('panel', 'plans')"), false);
  reloaded(`
    registerView({ id: 'plans', title: '规划', icon: 'list', places: ['panel'] });
    hlPanelReconcile();
  `);
  assert.deepEqual(JSON.parse(reloaded('JSON.stringify(layout())')), {
    tabs: ['overview', 'plans', 'run'], active: 'plans', open: true, width: null, wide: false, split: null,
  });
  // Verify chip rendering: selected pinned tab has pressed pin button; unselected pinned tab shows pin icon; temporary file tab has no pin button.
  const activeChip = reloaded("rtChip('panel', rtTab('panel', 'plans'))") as string;
  assert.match(activeChip, /data-pinned="true"/);
  assert.match(activeChip, /data-op="pin"[^>]*data-k="plans"/);
  assert.match(activeChip, /aria-pressed="true"/);
  reloaded("S.panel = 'run'; render();");
  const inactiveChip = reloaded("rtChip('panel', rtTab('panel', 'plans'))") as string;
  assert.match(inactiveChip, /data-pinned="true"/);
  assert.match(inactiveChip, /data-i="pin"/);
  reloaded("const tmp = hlResourceProvider().panelContent('file', { p: '0:notes.md' }); S.panel = tmp; render();");
  const tmpChip = reloaded("rtChip('panel', rtTab('panel', 'file:0:notes.md'))") as string;
  assert.doesNotMatch(tmpChip, /data-op="pin"/);
  // Closing a pinned tab unpins it so it does not reappear on next topic switch.
  reloaded("TAB_OPS.close({ k: 'plans' }, 'panel');");
  assert.deepEqual(JSON.parse(reloaded('JSON.stringify(hlPanelPinned())')), []);
  reloaded("visit('beta');");
  assert.equal(reloaded("rtHas('panel', 'plans')"), false);
  // Unpinning in beta preserves alpha's own saved plans tab and selection when returning to alpha.
  reloaded(`
    visit('alpha'); S.panel = 'plans'; render();
    TAB_OPS.pin({ k: 'plans' }, 'panel');
    visit('beta');
    TAB_OPS.pin({ k: 'plans' }, 'panel');
  `);
  assert.equal(reloaded("rtHas('panel', 'plans')"), true);
  assert.deepEqual(JSON.parse(reloaded('JSON.stringify(hlPanelPinned())')), []);
  reloaded("visit('alpha');");
  assert.deepEqual(JSON.parse(reloaded('JSON.stringify(layout())')), {
    tabs: ['overview', 'run', 'plans'], active: 'plans', open: true, width: null, wide: false, split: null,
  });
  // Untouched gamma does not retain plans after unpinning in beta.
  reloaded("visit('gamma');");
  assert.equal(reloaded("rtHas('panel', 'plans')"), false);
  // Resizing the workbench while viewing a carried pinned tab saves only the new width and preserves target's open=false, active, and split — both when the pinned tab is outside and inside the saved split.
  reloaded(`
    visit('delta'); S.panel = 'files'; S.panel = 'run'; render();
    TAB_OPS.split({}, 'panel'); TAB_OPS.splitPick({ k: 'files' }, 'panel');
    A.hlPanel();
    visit('epsilon'); S.panel = 'files'; S.panel = 'plans'; render();
    TAB_OPS.split({}, 'panel'); TAB_OPS.splitPick({ k: 'files' }, 'panel');
    A.hlPanel();
    visit('alpha'); S.panel = 'plans'; render();
    TAB_OPS.pin({ k: 'plans' }, 'panel');
    visit('delta');
    RESIZERS.panel.commit(584);
    visit('epsilon');
    RESIZERS.panel.commit(584);
  `);
  assert.deepEqual(JSON.parse(reloaded("JSON.stringify(hlPanelProfiles().find(p => p.id === 'delta'))")), {
    id: 'delta', tabs: ['files', 'run'], active: 'run', open: false, width: 584, wide: false, split: { left: 'run', right: 'files' },
  });
  assert.deepEqual(JSON.parse(reloaded("JSON.stringify(hlPanelProfiles().find(p => p.id === 'epsilon'))")), {
    id: 'epsilon', tabs: ['files', 'plans'], active: 'plans', open: false, width: 584, wide: false, split: { left: 'plans', right: 'files' },
  });
  reloaded("visit('alpha'); TAB_OPS.pin({ k: 'plans' }, 'panel'); visit('delta');");
  assert.deepEqual(JSON.parse(reloaded('JSON.stringify(layout())')), {
    tabs: ['overview', 'files', 'run'], active: 'run', open: false, width: 584, wide: false, split: { left: 'run', right: 'files' },
  });
  reloaded("visit('epsilon');");
  assert.deepEqual(JSON.parse(reloaded('JSON.stringify(layout())')), {
    tabs: ['overview', 'files', 'plans'], active: 'plans', open: false, width: 584, wide: false, split: { left: 'plans', right: 'files' },
  });
  // Closing a carried pin-only tab preserves target's original active tab and collapsed open=false state.
  reloaded(`
    registerView({ id: 'schedule', title: '日程', icon: 'calendar', places: ['panel'] });
    visit('zeta'); S.panel = 'files'; S.panel = 'schedule'; render(); A.hlPanel();
    visit('alpha'); S.panel = 'plans'; render(); TAB_OPS.pin({ k: 'plans' }, 'panel');
    visit('zeta');
    TAB_OPS.close({ k: 'plans' }, 'panel');
  `);
  assert.deepEqual(JSON.parse(reloaded("JSON.stringify(hlPanelProfiles().find(p => p.id === 'zeta'))")), {
    id: 'zeta', tabs: ['files', 'schedule'], active: 'schedule', open: false, width: null, wide: false, split: null,
  });
  reloaded("visit('alpha'); visit('zeta');");
  assert.deepEqual(JSON.parse(reloaded('JSON.stringify(layout())')), {
    tabs: ['overview', 'files', 'schedule'], active: 'schedule', open: false, width: null, wide: false, split: null,
  });
  // Adding a new tab while another local tab is displayed at the front due to pin preserves local relative tab order.
  reloaded(`
    visit('eta'); S.panel = 'run'; S.panel = 'files'; S.panel = 'plans'; render();
    visit('alpha'); S.panel = 'plans'; render(); TAB_OPS.pin({ k: 'plans' }, 'panel');
    visit('eta'); S.panel = 'schedule'; render();
    visit('alpha'); TAB_OPS.pin({ k: 'plans' }, 'panel');
    visit('eta');
  `);
  assert.deepEqual(JSON.parse(reloaded('JSON.stringify(layout())')), {
    tabs: ['overview', 'run', 'files', 'plans', 'schedule'], active: 'schedule', open: true, width: null, wide: false, split: null,
  });
});

test('the 100 workbench slots evict the least recently modified layout, even after a read-only visit', () => {
  const prefs = new Map<string, string>();
  const run = workbenchBrowser(prefs);
  run(`
    for (let n = 1; n <= 110; n++) visit('untouched' + n);
  `);
  assert.equal(run('hlPanelProfiles().length'), 0);
  run(`
    for (let n = 1; n <= 100; n++) { visit('t' + n); S.panel = 'files'; render(); }
    visit('t1'); S.panel = 'run'; render();
    visit('t2'); render();
  `);
  assert.equal(run('hlPanelProfiles().length'), 100);
  assert.equal(run('hlPanelProfiles().at(-1).id'), 't1');
  const reload = workbenchBrowser(prefs);
  reload("visit('t2'); visit('t101'); A.hlPanel();");
  assert.deepEqual(JSON.parse(reload('JSON.stringify(hlPanelProfiles().map(p => p.id))')),
    [...Array.from({ length: 98 }, (_, i) => 't' + (i + 3)), 't1', 't101']);
  assert.equal(reload("visit('t1'); S.panel"), 'run');
  assert.equal(reload("visit('t2'); S.panel"), 'overview');
});

test('temporary content and navigation histories stay in their own visit while unavailable saved views can arrive later', () => {
  const run = workbenchBrowser();
  run(`
    let available = true;
    registerView({ id: 'lazy.panel', places: ['panel'], available: () => available });
    visit('alpha');
    S.panel = 'files'; S.panel = 'lazy.panel'; render();
    const tab = hlResourceProvider().panelContent('file', { p: '0:private.md' });
    S.panel = tab;
    NAV.st[navTabKey('panel', tab)] = [navLayer('detail', { url: '/private' })];
    NAV.fwd[navTabKey('panel', 'preview')] = [navLayer('preview-detail')];
    render(); visit('beta'); available = false; visit('alpha');
  `);
  assert.equal(run("JSON.stringify(hlPanelProfiles()).includes('private')"), false);
  assert.equal(run("Object.hasOwn(NAV.fwd, navTabKey('panel','preview')) || Object.hasOwn(NAV.st, navTabKey('panel',tab))"), false);
  assert.equal(run('S.panel'), 'overview');
  assert.equal(run("rtHas('panel',tab)"), false);
  run("available = true; hlPanelReconcile();");
  assert.deepEqual(JSON.parse(run("JSON.stringify([S.panel,rtKeys('panel')])")), ['lazy.panel', ['overview','files','lazy.panel']]);
  run("available = false; visit('beta'); visit('alpha'); S.panel = 'run'; available = true; hlPanelReconcile();");
  assert.equal(run('S.panel'), 'run');
  run(`
    S.panel = 'lazy.panel'; render();
    available = false; hlPanelReconcile(); render();
  `);
  assert.equal(run('S.panel'), 'overview');
  run("available = true; hlPanelReconcile();");
  assert.equal(run('S.panel'), 'lazy.panel');
  run("store.set(HL_PANEL_PROFILES, { broken: true }); visit('another');");
  assert.equal(run('S.panel'), 'overview');
});

test('a declared workspace keeps focus and its temporary chat panel closes when chat is centered', () => {
  const nav = consoleNav(true);
  nav.run('hlFetch = async () => []; render = () => {};');
  mountConsolePlugin(nav, 'works');
  const { run } = nav;
  run(`
    document.visibilityState = 'hidden';
    const topic = { id: 'top_a', view: null };
    fixtureTopics([topic]);
    HL.topic = { id: topic.id, text: 'draft' };
    hlPanelApplyTopic(topic.id);
    ENGINE_PARTS.deferRender(true);
  `);
  assert.equal(run('S.panel'), 'overview');
  run(`
    topic.view = { main: 'files', panel: 'chat' };
    hlPanelApplyTopic(topic.id);
    ENGINE_PARTS.deferRender(true);
    topic.view = { main: 'run', panel: 'chat' };
  `);
  assert.equal(run('hlEffectiveMain()'), 'files');
  assert.equal(run('S.panel'), 'chat');
  run("REGION_TABS.panel.onReveal('chat')");
  assert.equal(run('hlPanelProfiles().length'), 0);
  run("A.hlMainPick({ v: 'chat' }); ENGINE_PARTS.deferRender(true)");
  assert.equal(run('hlEffectiveMain()'), 'chat');
  assert.equal(run('S.panel'), null);
  assert.equal(run('HL.topic.text'), 'draft');
  run(`
    S.panel = 'overview'; hlPanelRemember();
    A.hlMainPick({ v: 'run' }); ENGINE_PARTS.deferRender(true);
    A.hlMainPick({ v: 'chat' }); ENGINE_PARTS.deferRender(true);
  `);
  assert.equal(run('S.panel'), 'overview');
  assert.equal(run("hlPanelProfiles()[0].open"), true);
});

test('one composer carries the floor it writes to and there is no second inline composer', () => {
  assert.equal(pdl.views['chat.reply'], undefined);
  const peerReply = pdl.nodes['chat.node/peer'].body.find((b: { data?: string }) => b.data === '@reply');
  const typingReply = pdl.nodes['chat.node/typing'].body.find((b: { data?: string }) => b.data === '@reply');
  assert.equal(peerReply, undefined);
  assert.equal(typingReply, undefined);

  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/capsules.js', 'pdl/library/page.js', 'pdl/library/blocks.js');
  nav.run(`
    Object.assign(PDL_VIEWS, pdl.views);
    HL.owner = { id: 'owner', name: '我', handle: 'me', kind: 'person' };
    HL.members = [{ id: 'agy', name: 'Gemini', handle: 'agy', enabled: true, kind: 'agent' }];
    fixtureTopics([{ id: 'top_c', title: '共享输入框', archivedAt: null }]);
    HL.topic = {
      id: 'top_c', text: '楼内草稿', attach: [], live: {}, turns: {}, unread: [],
      messages: [{ id: 'm1', seq: 1, from: { kind: 'member', id: 'agy' }, createdAt: 1000, content: 'hi', parts: [], thread: 'm1' },
        { id: 'm2', seq: 2, from: { kind: 'member', id: 'agy' }, createdAt: 1001, content: 'there', parts: [], thread: 'm1' }],
      openFloors: new Set(), expandedRetries: new Set()
    };
    HU.floor = { thread: 'm1', mid: 'm2' };
    globalThis._mainHtml = pdlView('view.composer');
  `);
  const mainHtml = nav.run('_mainHtml') as string;
  assert.match(mainHtml, /id="hl-input"[^>]*data-input="hlCompose"/);
  const addMenu = mainHtml.match(/data-menu="(pdl:[^"]+)"[^>]*aria-label="添加"/)?.[1];
  assert.ok(addMenu);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(MENU_LIVE[' + JSON.stringify(addMenu) + '].map(item => [item.label, item.act, item.data.input]))')), [
    ['选择工作目录', 'hlComposerDir', 'hl-input'],
    ['添加附件', 'hlAttach', 'hl-input'],
  ]);
  assert.match(mainHtml, /class="send"[^>]*data-act="send"/);
  assert.match(mainHtml, /class="lanes"/);
  assert.match(mainHtml, /data-act="hlFloorClear"/);
  assert.match(mainHtml, /楼内草稿/);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(VM.hlStream().items.map(i => i.mid))')),
    ['m1', 'm2'], 'a floor with one reply stays visible while composing');
});

test('the one composer keeps the same draft when picking a floor and clears it after sending', async () => {
  const nav = consoleNav(true);
  nav.run(`
    const posts = [];
    let rev = 0;
    hlFetch = async (method, path, body) => {
      if (method === 'GET') return { revision: rev, text: '', replyTo: null, quote: null, refs: [] };
      if (method === 'PUT') { rev = body.revision + 1; return { revision: rev, text: body.text, replyTo: body.replyTo, quote: body.quote, refs: body.refs }; }
      posts.push({ method, path, body });
      rev = body.draftRevision + 1;
      return { draft: { revision: rev, text: '', replyTo: null, quote: null, refs: [] } };
    };
    hlComposeRefs = () => [];
    hlAttachmentRow = () => null;
    hlAttachKeep = hlDropComposeRefs = () => {};
    HL.owner = { id: 'owner', name: '我', handle: 'me', kind: 'person' };
    HL.members = [{ id: 'agy', name: 'Gemini', handle: 'agy', enabled: true, kind: 'agent' }];
    fixtureTopics([{ id: 'top_send', title: '发送', archivedAt: null }]);
    HL.topic = { id: 'top_send', text: '主输入', attach: [], live: {}, turns: {}, unread: [], participants: [],
      messages: [{ id: 'm1', seq: 1, from: { kind: 'member', id: 'agy' }, createdAt: 1, content: 'hi', parts: [], thread: 'm1' },
        { id: 'm2', seq: 2, from: { kind: 'member', id: 'agy' }, createdAt: 2, content: 'there', parts: [], thread: 'm1', replyTo: 'm1' }],
      openFloors: new Set(), expandedRetries: new Set() };
    HU.newText = ''; HU.quote = '';
  `);
  await nav.run('A.send()');
  await nav.run("HL.topic.text = '另写'; A.hlReply({ mid: 'm2' }); A.send()");
  const posts = JSON.parse(nav.run('JSON.stringify(posts)'));
  assert.deepEqual(posts.map((p: any) => [p.path, p.body.content, p.body.replyTo ?? null]), [
    ['/api/topics/top_send/messages', '主输入', null],
    ['/api/topics/top_send/messages', '另写', 'm2'],
  ]);
  assert.equal(nav.run('HL.topic.text'), '', 'sending clears the channel draft');
  assert.equal(nav.run('HU.floor'), null, 'sending on a floor returns the composer to the main line');
  assert.equal(nav.run('VM.hlComposer().inputId'), 'hl-input');
  assert.equal(nav.run("VM.hlChat().items[0].reply"), undefined);
});

test('preview links use exact attachment names and keep numbered prose literal in both languages', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/message.js');
  const name = '架构 [v2] `review` + $& "<draft>".png';
  const attachments = [{ name, path: 'attachments/' + name, size: 100 }, { name: 'notes [1].txt', path: 'attachments/notes [1].txt', size: 12 }];
  const content = [
    '[' + name + '] [notes [1].txt] [File 2] [图片1] [附件2] [Image 1] [File 9]',
    '`[notes [1].txt]`',
    '```',
    '[notes [1].txt]',
    '```',
  ].join('\n');
  nav.run(`
    HL.topic = { id: 'top_attach', attach: ${JSON.stringify(attachments)} };
    const message = { from: { kind: 'member', id: 'owner' }, attachments: HL.topic.attach.map(a => a.path), content: ${JSON.stringify(content)} };
  `);
  const label = '架构 [v2] `review` + $&amp; &quot;&lt;draft&gt;&quot;.png';
  for (const lang of ['zh', 'en']) {
    const html = nav.run(`S.lang = '${lang}'; hlMdInvalidate(); hlMdMsg(message)`) as string;
    const links = [...html.matchAll(/data-act="hlFileShow" data-path="([^"]+)"[^>]*>([^<]*)<\/button>/g)]
      .map(([, path, text]) => [path, text]);
    assert.deepEqual(links, [
      ['attachments/' + label, label],
      [attachments[1]!.path, attachments[1]!.name],
    ]);
    assert.ok(html.includes('[File 2] [图片1] [附件2] [Image 1] [File 9]'));
    assert.ok(html.includes('<code>[notes [1].txt]</code>'));
    assert.ok(html.includes('<pre><code>[notes [1].txt]</code></pre>'));
    assert.deepEqual(JSON.parse(nav.run("JSON.stringify(hlAttachmentRow(HL.topic, 'hl-input').items.map(a => a.name))")), attachments.map((a) => a.name));
    assert.ok((nav.run('msgThumbs(hlThumbs(message.attachments))') as string).includes('data-tip="' + label + '"'));
  }
});

test('click, selection deletion and chip removal treat a filename mark as one attachment', () => {
  const nav = consoleNav(true);
  const names = ['image (95).png', '架构 [v2] (96)+$.png', 'image (97).png'];
  const [first, middle, last] = names.map((name) => '[' + name + ']');
  const content = `看 [图片1] ${first} ${middle} ${last} 和 ${middle} 最后`;
  const start = content.indexOf(middle!), end = start + middle!.length;
  nav.run(`
    const files = ${JSON.stringify(names)}.map(name => ({ name, path: 'attachments/' + name }));
    HL.topic = { id: 'top_attach', attach: files, text: ${JSON.stringify(content)} };
    const editor = {
      id: 'hl-input', value: HL.topic.text,
      setSelectionRange(start, end, direction = 'none') {
        this.selectionStart = start;
        this.selectionEnd = end;
        this.selectionDirection = direction;
      }
    };
    document.getElementById = () => editor;
    hlDraftSchedule = render = () => {};
  `);
  const selection = () => JSON.parse(nav.run('JSON.stringify([editor.selectionStart, editor.selectionEnd])'));
  assert.equal(nav.run("hlDraftMarks(HL.topic, '[图片1]').length"), 0);
  assert.equal(nav.run(`
    editor.setSelectionRange(5, 5);
    let prevented = false;
    hlComposerBeforeInput({ target: editor, inputType: 'deleteContentBackward', cancelable: true, preventDefault() { prevented = true; } });
    prevented
  `), false, 'backspace in numbered prose is ordinary text editing');
  nav.run(`editor.setSelectionRange(${start + 5}, ${start + 5}); hlDraftMarkSelection(editor)`);
  assert.deepEqual(selection(), [end, end]);
  nav.run(`editor.setSelectionRange(${start + 2}, ${end - 2}); hlDraftMarkSelection(editor)`);
  assert.deepEqual(selection(), [start, end]);
  nav.run("hlComposerBeforeInput({ target: editor, inputType: 'deleteContentBackward', cancelable: true, preventDefault() {} })");
  assert.equal(nav.run('editor.value'), `看 [图片1] ${first} ${last} 和 最后`);
  assert.deepEqual(selection(), [start, start]);
  const remaining = () => JSON.parse(nav.run('JSON.stringify(HL.topic.attach.map(a => a.name))'));
  assert.deepEqual(remaining(), [names[0], names[2]]);
  nav.run(`editor.value = ${JSON.stringify(`${first} ${middle} ${last} `)}; HL.topic.attach = files; A.hlAttachDrop({ input: 'hl-input', path: files[1].path });`);
  assert.equal(nav.run('editor.value'), `${first} ${last} `);
  assert.deepEqual(remaining(), [names[0], names[2]]);
});

test('typing and plain text paste replace the whole attachment selection while replying to a floor', () => {
  const nav = consoleNav(true);
  nav.run(`
    const file = { name: '楼内核对 [草案].txt', path: 'attachments/楼内核对 [草案].txt' };
    const mark = '[' + file.name + ']';
    HL.topic = { id: 'top_attach', text: '', attach: [] };
    hlDraftSchedule = render = () => {};
    function overwrite(mode, text) {
      HU.floor = { thread: 'floor', mid: 'floor' };
      HL.topic.text = mark + ' 留下 ' + mark + ' ';
      HL.topic.attach = [file];
      const editor = {
        id: 'hl-input', value: HL.topic.text, selectionStart: 2, selectionEnd: mark.length - 1,
        setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
      };
      const event = {
        target: editor, inputType: 'insertText', data: text, cancelable: true,
        clipboardData: { files: [], getData: () => text },
        preventDefault() { this.handled = true; }
      };
      if (mode === 'paste') hlComposerPaste(event); else hlComposerBeforeInput(event);
      return JSON.stringify({ handled: event.handled, text: HL.topic.text, value: editor.value,
        names: HL.topic.attach.map(a => a.name), floor: HU.floor.thread, caret: editor.selectionStart });
    }
  `);
  for (const [mode, text] of [['type', '改成文字'], ['paste', '粘贴纯文本'], ['paste', '[楼内核对 [草案].txt]']]) {
    assert.deepEqual(JSON.parse(nav.run(`overwrite(${JSON.stringify(mode)}, ${JSON.stringify(text)})`)), {
      handled: true, text: text + ' 留下 ', value: text + ' 留下 ', names: [], floor: 'floor', caret: text!.length,
    });
  }
});

test('a running turn turns the composer button into stop only when the channel draft is empty', () => {
  const nav = consoleNav(true);
  nav.run(`
    HL.owner = { id: 'owner', name: '我', handle: 'me', kind: 'person' };
    HL.members = [{ id: 'agy', name: 'Gemini', handle: 'agy', enabled: true, kind: 'agent' }];
    fixtureTopics([{ id: 'top_c', title: '发送', archivedAt: null, view: null }]);
    HL.topic = { id: 'top_c', messages: [], live: { x: { messageId: 'm', memberId: 'agy', parts: [], startedAt: 1 } }, turns: {}, unread: [], attach: [], text: '草稿',
      openFloors: new Set(), expandedRetries: new Set(), participants: [] };
  `);
  assert.equal(nav.run('VM.hlComposer().stop'), false);
  nav.run("HL.topic.text = ''");
  assert.equal(nav.run('VM.hlComposer().stop'), true);
  nav.run("HL.topic.attach = [{ path: 'attachments/a.txt', name: 'a.txt', size: 1 }]");
  assert.equal(nav.run('VM.hlComposer().stop'), false);
  nav.run("HL.topic.attach = []");
  nav.run(`
    HL.topic.messages = [{ id: 'm2', createdAt: 1, from: { kind: 'member', id: 'agy' }, content: 'hi', parts: [], thread: 'm2', read: [] }];
    HU.floor = { thread: 'm2', mid: 'm2' };
  `);
  assert.equal(nav.run('VM.hlComposer().stop'), true, 'an empty draft with a floor target still stops');
  nav.run("HL.topic.text = '草稿'");
  assert.equal(nav.run('VM.hlComposer().stop'), false, 'a non-empty draft sends instead');
  nav.run("HL.topic.text = ''; HL.topic.attach = [{ path: 'attachments/a.txt', name: 'a.txt', size: 1 }]");
  assert.equal(nav.run('VM.hlComposer().stop'), false);
});

test('a floor folds from three replies by default, keeps two, and always shows what waits for the person', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js');
  nav.run(`
    HL.owner = { id: 'owner', name: '我', handle: 'me', kind: 'person' };
    HL.members = [{ id: 'agy', name: 'Gemini', handle: 'agy', enabled: true, kind: 'agent' }];
    fixtureTopics([{ id: 'top_floor', title: '楼', archivedAt: null }]);
    const reply = (n, extra) => Object.assign({ id: 'r' + n, seq: n, createdAt: n, from: { kind: 'member', id: 'agy' }, content: '回复' + n, parts: [], thread: 'm1' }, extra || {});
    const floorMessages = [{ id: 'm1', seq: 0, createdAt: 0, from: { kind: 'member', id: 'owner' }, content: '主题', parts: [] },
      reply(1), reply(2), reply(3), reply(4), reply(5), reply(6)];
    HL.topic = { id: 'top_floor', text: '', attach: [], live: {}, turns: {}, unread: [], openFloors: new Set(), closedFloors: new Set(), expandedRetries: new Set(), foldSeq: 6,
      messages: floorMessages.slice(0, 3) };
  `);
  const mids = () => JSON.parse(nav.run('JSON.stringify(VM.hlStream().items.map(i => i.mid))'));
  assert.deepEqual(mids(), ['m1', 'r1', 'r2'], 'a floor with only two replies stays open');
  nav.run('HL.topic.messages = floorMessages.slice(0, 4); hlStreamMarkDirty()');
  assert.deepEqual(mids(), ['m1', 'floor:omit:m1:0', 'r2', 'r3'], 'a floor with three replies keeps the latest two');
  assert.equal(nav.run("VM.hlStream().items.find(i => i.mid === 'floor:omit:m1:0').floorSummary.toggle.anchor"), 'next', 'opening omitted replies keeps the next message in place');
  nav.run(`
    HLP.config = { groups: [{ scope: 'settings', fields: [
      { key: 'chat.floorFoldAt', value: 1 },
      { key: 'chat.floorTail', value: 0 },
    ] }] };
    HL.topic.messages = floorMessages;
    hlStreamMarkDirty();
  `);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(VM.hlStream().items.map(i => i.mid))')),
    ['m1'], 'configured 1/0 collapses ordinary historical replies completely without a duplicate omit row');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(VM.hlStream().items[0].floor)')),
    { label: '6 条回复 · 展开', open: false, toggle: true, alert: false });
  nav.run("A.hlFloorToggle({ mid: 'm1' })");
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(VM.hlStream().items.map(i => i.mid))')),
    ['m1', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6'], 'opening the floor shows every reply');
  assert.equal(nav.run("store.get('open-floors:top_floor', null)"), null, 'manual expansion stays in memory instead of localStorage');
  nav.run("A.hlFloorToggle({ mid: 'm1' })");
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(VM.hlStream().items.map(i => i.mid))')),
    ['m1'], 'folding it again by hand returns to the collapsed head');
  nav.run("HL.topic.closedFloors = new Set()");
  nav.run("HL.topic.openFloors.delete('m1'); HL.topic.unread = [{ messageId: 'r2', memberId: 'agy' }]");
  assert.equal(nav.run('VM.hlStream().items[0].floor.alert'), false, 'an agent unread does not raise the owner alert');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(VM.hlStream().items.map(i => i.mid))')), ['m1'], 'an agent unread stays folded');
  nav.run("HL.topic.unread = [{ messageId: 'r2', memberId: 'owner' }]");
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(VM.hlStream().items.map(i => i.mid))')),
    ['m1', 'floor:omit:m1:0', 'r2', 'floor:omit:m1:1'], 'an owner unread reply stays visible between omit markers');
  assert.equal(nav.run('VM.hlStream().items[0].floor.alert'), true);
  // Explicit settings control both fold threshold and visible tail.
  nav.run(`
    HLP.config = { groups: [{ scope: 'settings', fields: [
      { key: 'chat.floorFoldAt', value: 6 },
      { key: 'chat.floorTail', value: 3 },
    ] }] };
    HL.topic.unread = [];
    hlStreamMarkDirty();
  `);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(VM.hlStream().items.map(i => i.mid))')),
    ['m1', 'floor:omit:m1:0', 'r4', 'r5', 'r6'], 'configured 6/3 keeps the head, omit marker, and newest three');
  assert.match(nav.run("VM.hlStream().items[1].floorSummary.toggle.text"), /省略 3 条/);
  nav.run("HL.topic.unread = [{ messageId: 'r2', memberId: 'owner' }]; hlStreamMarkDirty()");
  const items = JSON.parse(nav.run('JSON.stringify(VM.hlStream().items.map(i => i.mid))'));
  assert.ok(items.includes('r2'), 'the unread reply is not folded away');
  assert.ok(items.includes('r5'), 'the newest reply is not folded away');
  nav.run("A.hlReply({ mid: 'r2' }); HL.topic.text = '继续写'; A.hlReply({ mid: 'r5' })");
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify([HU.floor.thread, HU.floor.mid, HL.topic.text])')), ['m1', 'r5', '继续写'], 'replying to another message in the same floor updates replyTo while keeping the channel draft');
  // A single-reply floor whose only reply is waiting for the owner or streaming cannot hide anything, so it offers no no-op fold button.
  nav.run(`
    HLP.config = { groups: [{ scope: 'settings', fields: [
      { key: 'chat.floorFoldAt', value: 1 },
      { key: 'chat.floorTail', value: 0 },
    ] }] };
    HL.topic.messages = [
      { id: 'm1', seq: 0, createdAt: 0, from: { kind: 'member', id: 'owner' }, content: '主题', parts: [] },
      { id: 'r1', seq: 1, createdAt: 1, from: { kind: 'member', id: 'agy' }, content: '回复1', parts: [], thread: 'm1' },
    ];
    HL.topic.unread = [{ messageId: 'r1', memberId: 'owner' }];
    HL.topic.openFloors = new Set(); HL.topic.closedFloors = new Set();
    hlStreamMarkDirty();
  `);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(VM.hlStream().items.map(i => i.mid))')), ['m1', 'r1']);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(VM.hlStream().items[0].floor)')),
    { label: '1 条回复 · 收起', open: true, toggle: false, alert: true });
});

test('a long floor loads one older slice at a time without changing the main list cursor', async () => {
  const { run } = messageNavigation();
  run(`
    const slice = (start, size) => Array.from({length:size}, (_, i) => historyMessage(start+i,
      {thread:'msg_1', replyTo:'msg_1', floorEarlier:i ? undefined : start-1}));
    HL.topic = channel('top_here', [historyMessage(1), ...slice(32,20)]);
    HL.topic.foldSeq=51;
    HL.topic.before=51;
    HL.topic.openFloors.add('msg_1');
    const requested=[];
    hlFetch=async (method,url)=>{ requested.push(url); return slice(12,20); };
    hlStreamMarkDirty();
  `);
  const earlier = () => JSON.parse(run("JSON.stringify(VM.hlStream().items.find(x=>x.floorSummary?.toggle?.act==='hlFloorEarlier').floorSummary.toggle)"));
  assert.equal(earlier().args.before, 32);
  assert.match(earlier().text, /30/);
  await run("A.hlFloorEarlier(" + JSON.stringify(earlier().args) + ")");
  assert.equal(run('requested.length'),1);
  assert.match(run('requested[0]'),/thread=msg_32&before=32&limit=20/);
  assert.equal(run('HL.topic.before'),51);
  assert.equal(run('HL.topic.messages.length'),41);
  assert.equal(earlier().args.before,12);
  assert.match(earlier().text, /10/);
});

test('a long floor jumps to a local window, expands omitted runs in 10-item steps, and collapses in one click', async () => {
  const { run } = messageNavigation();
  run(`
    const replies = Array.from({ length: 50 }, (_, i) => historyMessage(i + 2, { thread: 'msg_1', replyTo: 'msg_1', content: '回复' + (i + 1) }));
    HL.topic = channel('top_here', [historyMessage(1, { content: '楼主' }), ...replies]);
    HL.topic.closedFloors = new Set();
    HL.topic.revealedFloors = new Map();
    HL.topic.foldSeq = 51;
    HLP.config = { groups: [{ scope: 'settings', fields: [
      { key: 'chat.floorFoldAt', value: 1 },
      { key: 'chat.floorTail', value: 3 },
    ] }] };
    hlStreamMarkDirty();
  `);
  const mids = () => JSON.parse(run('JSON.stringify(VM.hlStream().items.map(i => i.mid))'));
  const omits = () => JSON.parse(run("JSON.stringify(VM.hlStream().items.filter(i => i.floorSummary).map(i => ({ text: i.floorSummary.toggle.text, act: i.floorSummary.toggle.act, args: i.floorSummary.toggle.args })))"));

  assert.deepEqual(mids(), ['msg_1', 'floor:omit:msg_1:0', 'msg_49', 'msg_50', 'msg_51']);
  assert.deepEqual(omits(), [{ text: '省略 47 条', act: 'hlFloorExpandRun', args: { mid: 'msg_1', start: 0, end: 47 } }]);

  // Explicit jump to reply #30 (msg_31) reveals only the 3-reply window [msg_31..msg_33] without exploding all 50.
  await run("hlJumpToMessage(HL.topic, 'msg_31')");
  assert.equal(run('HL.topic.openFloors.has("msg_1")'), false, 'jumping into a 50-reply floor does not open the entire floor');
  assert.deepEqual(mids(), ['msg_1', 'floor:omit:msg_1:0', 'msg_31', 'msg_32', 'msg_33', 'floor:omit:msg_1:1', 'msg_49', 'msg_50', 'msg_51']);
  assert.deepEqual(omits(), [
    { text: '省略 29 条', act: 'hlFloorExpandRun', args: { mid: 'msg_1', start: 0, end: 29 } },
    { text: '省略 15 条', act: 'hlFloorExpandRun', args: { mid: 'msg_1', start: 32, end: 47 } },
  ]);
  assert.equal(run('VM.hlStream().items[0].floor.open'), true, 'floor head switches to collapse once replies are manually revealed');

  // Clicking the top omit run expands the 10 replies right above msg_31 (msg_21..msg_30), leaving the bottom omit run untouched.
  run("A.hlFloorExpandRun({ mid: 'msg_1', start: 0, end: 29 })");
  assert.deepEqual(omits(), [
    { text: '省略 19 条', act: 'hlFloorExpandRun', args: { mid: 'msg_1', start: 0, end: 19 } },
    { text: '省略 15 条', act: 'hlFloorExpandRun', args: { mid: 'msg_1', start: 32, end: 47 } },
  ]);
  assert.ok(mids().includes('msg_21') && mids().includes('msg_30') && !mids().includes('msg_20'));

  // Clicking the middle omit run expands 10 replies downward from msg_33 (msg_34..msg_43), leaving 5 omitted below.
  run("A.hlFloorExpandRun({ mid: 'msg_1', start: 32, end: 47 })");
  assert.deepEqual(omits(), [
    { text: '省略 19 条', act: 'hlFloorExpandRun', args: { mid: 'msg_1', start: 0, end: 19 } },
    { text: '省略 5 条', act: 'hlFloorExpandRun', args: { mid: 'msg_1', start: 42, end: 47 } },
  ]);
  assert.ok(mids().includes('msg_34') && mids().includes('msg_43') && !mids().includes('msg_44'));

  // Clicking the remaining 5-reply omit run reveals all 5 and removes that omit bar.
  run("A.hlFloorExpandRun({ mid: 'msg_1', start: 42, end: 47 })");
  assert.deepEqual(omits(), [{ text: '省略 19 条', act: 'hlFloorExpandRun', args: { mid: 'msg_1', start: 0, end: 19 } }]);

  // One click on the floor head collapses the whole floor back to default tail.
  run("A.hlFloorToggle({ mid: 'msg_1' })");
  assert.deepEqual(mids(), ['msg_1', 'floor:omit:msg_1:0', 'msg_49', 'msg_50', 'msg_51']);
  assert.equal(run('VM.hlStream().items[0].floor.open'), false);

  // With floorTail=0, the head expands the newest 10 replies and the alert badge reveals only the target reply.
  run(`
    HLP.config = { groups: [{ scope: 'settings', fields: [
      { key: 'chat.floorFoldAt', value: 1 },
      { key: 'chat.floorTail', value: 0 },
    ] }] };
    HL.topic.openFloors = new Set();
    HL.topic.closedFloors = new Set();
    HL.topic.revealedFloors = new Map();
    hlStreamMarkDirty();
  `);
  assert.deepEqual(mids(), ['msg_1']);
  run("A.hlFloorToggle({ mid: 'msg_1' })");
  assert.deepEqual(mids(), ['msg_1', 'floor:omit:msg_1:0', 'msg_42', 'msg_43', 'msg_44', 'msg_45', 'msg_46', 'msg_47', 'msg_48', 'msg_49', 'msg_50', 'msg_51']);
  assert.deepEqual(omits(), [{ text: '省略 40 条', act: 'hlFloorExpandRun', args: { mid: 'msg_1', start: 0, end: 40 } }]);
  run("A.hlFloorToggle({ mid: 'msg_1' })");
  assert.deepEqual(mids(), ['msg_1']);

  run("HL.topic.unread = [{ messageId: 'msg_31', memberId: 'owner' }]; HL.topic.closedFloors = new Set(); hlStreamMarkDirty()");
  await run("A.hlFloorOpen({ mid: 'msg_1' })");
  assert.equal(run('HL.topic.openFloors.has("msg_1")'), false);
  assert.deepEqual(mids(), ['msg_1', 'floor:omit:msg_1:0', 'msg_31', 'floor:omit:msg_1:1']);
  assert.deepEqual(omits(), [
    { text: '省略 29 条', act: 'hlFloorExpandRun', args: { mid: 'msg_1', start: 0, end: 29 } },
    { text: '省略 20 条', act: 'hlFloorExpandRun', args: { mid: 'msg_1', start: 30, end: 50 } },
  ]);

  // Jumping to the last reply when floorTail=1 already keeps it visible does not flip the floor head to collapse; one click expands 10.
  run(`
    HLP.config = { groups: [{ scope: 'settings', fields: [
      { key: 'chat.floorFoldAt', value: 1 },
      { key: 'chat.floorTail', value: 1 },
    ] }] };
    HL.topic.unread = [];
    HL.topic.openFloors = new Set();
    HL.topic.closedFloors = new Set();
    HL.topic.revealedFloors = new Map();
    hlStreamMarkDirty();
  `);
  assert.deepEqual(mids(), ['msg_1', 'floor:omit:msg_1:0', 'msg_51']);
  assert.equal(run('VM.hlStream().items[0].floor.open'), false);
  await run("hlJumpToMessage(HL.topic, 'msg_51')");
  assert.deepEqual(mids(), ['msg_1', 'floor:omit:msg_1:0', 'msg_51']);
  assert.equal(run('VM.hlStream().items[0].floor.open'), false, 'jumping to an already-visible tail reply leaves floor head in expand state');
  run("A.hlFloorToggle({ mid: 'msg_1' })");
  assert.deepEqual(omits(), [{ text: '省略 39 条', act: 'hlFloorExpandRun', args: { mid: 'msg_1', start: 0, end: 39 } }]);
  assert.equal(run('VM.hlStream().items[0].floor.open'), true, 'a single click on floor head expands the next 10 replies and switches to collapse');
});

test('concurrent live replies do not consume floorTail quota and always keep their same-floor trigger visible', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js');
  nav.run(`
    HL.owner = { id: 'owner', name: '我', handle: 'me', kind: 'person' };
    HL.members = [
      { id: 'a', name: 'A', handle: 'a', enabled: true, kind: 'agent' },
      { id: 'b', name: 'B', handle: 'b', enabled: true, kind: 'agent' },
      { id: 'c', name: 'C', handle: 'c', enabled: true, kind: 'agent' },
    ];
    fixtureTopics([{ id: 'top_live_m', title: '并发', archivedAt: null }]);
    const reply = (n, extra) => Object.assign({ id: 'r' + n, seq: n, createdAt: n, from: { kind: 'member', id: 'a' }, content: '回复' + n, parts: [], thread: 'm1', replyTo: 'm1' }, extra || {});
    const turn = (id, memberId, replyTo) => ({ messageId: id, turnId: 't_' + id, memberId, startedAt: 100, seq: null, thread: 'm1', replyTo, read: [replyTo], parts: [] });
    HL.topic = { id: 'top_live_m', text: '', attach: [], turns: {}, unread: [], openFloors: new Set(), closedFloors: new Set(), revealedFloors: new Map(), expandedRetries: new Set(), foldSeq: 10,
      live: { live1: turn('live1', 'a', 'r6'), live2: turn('live2', 'b', 'r6'), live3: turn('live3', 'c', 'r6') },
      messages: [
        { id: 'm1', seq: 0, createdAt: 0, from: { kind: 'member', id: 'owner' }, content: '楼主', parts: [] },
        reply(1), reply(2), reply(3), reply(4), reply(5),
        reply(6, { from: { kind: 'member', id: 'owner' }, content: '@a @b @c 一起看' }),
      ] };
    HLP.config = { groups: [{ scope: 'settings', fields: [
      { key: 'chat.floorFoldAt', value: 1 },
      { key: 'chat.floorTail', value: 1 },
    ] }] };
  `);
  const mids = () => JSON.parse(nav.run('JSON.stringify(VM.hlStream().items.map(i => i.mid))'));

  // m=1 with 3 live replies: live turns do not eat m=1, and trigger r6 + all 3 live replies stay visible.
  assert.deepEqual(mids(), ['m1', 'floor:omit:m1:0', 'r6', 'live1', 'live2', 'live3']);

  // m=0 (default): trigger r6 STILL stays visible alongside the 3 live replies.
  nav.run("HLP.config.groups[0].fields[1].value = 0; hlStreamMarkDirty()");
  assert.deepEqual(mids(), ['m1', 'floor:omit:m1:0', 'r6', 'live1', 'live2', 'live3']);

  // 1 member finishes and saves r7 while 2 remain live on r6: under m=1, r6 (trigger) + r7 (newest saved) + live2 + live3 ALL stay visible.
  nav.run(`
    HLP.config.groups[0].fields[1].value = 1;
    delete HL.topic.live.live1;
    HL.topic.messages.push({ id: 'r7', seq: 7, createdAt: 7, from: { kind: 'member', id: 'a' }, content: 'A 已完成', parts: [], thread: 'm1', replyTo: 'r6' });
    hlStreamMarkDirty();
  `);
  assert.deepEqual(mids(), ['m1', 'floor:omit:m1:0', 'r6', 'r7', 'live2', 'live3']);

  // A live turn replying directly to the floor head under m=0 does not drag unrelated historical replies into view.
  nav.run(`
    HLP.config.groups[0].fields[1].value = 0;
    HL.topic.live = { live_head: { messageId: 'live_head', turnId: 't_h', memberId: 'b', startedAt: 200, seq: null, thread: 'm1', replyTo: 'm1', read: ['m1'], parts: [] } };
    hlStreamMarkDirty();
  `);
  assert.deepEqual(mids(), ['m1', 'floor:omit:m1:0', 'live_head']);
});

test('a message the person sends stays below a floor whose reply is still being written', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js');
  nav.run(`
    HL.owner = { id: 'owner', name: '我', handle: 'me', kind: 'person' };
    HL.members = [{ id: 'agy', name: 'Gemini', handle: 'agy', enabled: true, kind: 'agent' }];
    fixtureTopics([{ id: 'top_live', title: '楼', archivedAt: null }]);
    HL.topic = { id: 'top_live', chatView: 'floors', text: '', attach: [], turns: {}, unread: [], openFloors: new Set(['m1']), closedFloors: new Set(), expandedRetries: new Set(), foldSeq: 3,
      live: { msg_w: { messageId: 'msg_w', turnId: 'turn_w', memberId: 'agy', startedAt: 30, seq: null, thread: 'm1', replyTo: 'r1', read: ['r1'], parts: [] } },
      messages: [
        { id: 'm1', seq: 1, createdAt: 10, from: { kind: 'member', id: 'owner' }, content: '楼主', parts: [] },
        { id: 'r1', seq: 2, createdAt: 20, from: { kind: 'member', id: 'owner' }, content: '楼里追问', parts: [], thread: 'm1', replyTo: 'm1' },
        { id: 'n1', seq: 3, createdAt: 40, from: { kind: 'member', id: 'owner' }, content: '主线新消息', parts: [] }] };
  `);
  const order = () => JSON.parse(nav.run('JSON.stringify(VM.hlStream().items.map(i => i.mid))'));
  assert.deepEqual(order(), ['m1', 'r1', 'msg_w', 'n1'], 'the new message stays last while the floor reply streams');
  nav.run(`HL.topic.live.msg_w.read = ['r1', 'n1']`);
  assert.deepEqual(order(), ['m1', 'r1', 'msg_w', 'n1'], 'reading the new message does not move the floor');
  nav.run(`
    const turn = HL.topic.live.msg_w;
    hlUpdateMessage(HL.topic, { id: turn.messageId, turnId: turn.turnId, seq: 4, createdAt: 50,
      from: { kind: 'member', id: 'agy' }, content: '完整回复', parts: [], thread: turn.thread, replyTo: turn.replyTo });
    delete HL.topic.live.msg_w;
  `);
  assert.deepEqual(order(), ['n1', 'm1', 'r1', 'msg_w'], 'the saved reply moves its floor below the main-line message');
});

test('deleting a streaming reply’s trigger keeps new main-line messages below the floor', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js');
  nav.run(`
    HL.owner = { id: 'owner', name: '我', handle: 'me', kind: 'person' };
    HL.members = [{ id: 'agy', name: 'Gemini', handle: 'agy', enabled: true, kind: 'agent' }];
    fixtureTopics([{ id: 'top_live', title: '楼', archivedAt: null }]);
    const makeMessage = (id, seq, thread = null) => ({
      id, seq, thread, createdAt: seq * 10, from: { kind: 'member', id: 'owner' }, content: id, parts: [],
    });
    HL.topic = {
      id: 'top_live', chatView: 'floors', text: '', attach: [], turns: {}, unread: [], foldSeq: 5,
      openFloors: new Set(['head']), closedFloors: new Set(), expandedRetries: new Set(),
      live: { writing: { messageId: 'writing', turnId: 'turn_w', memberId: 'agy', startedAt: 45, seq: null,
        thread: 'head', replyTo: 'trigger', read: ['trigger'], parts: [{ type: 'text', text: '仍在输出' }] } },
      messages: [makeMessage('head', 1), makeMessage('earlier-main', 2), makeMessage('prior', 3, 'head'),
        makeMessage('trigger', 4, 'head'), makeMessage('new-main', 5)],
    };
    const remove = (id) => hlMsgRemoved({ id, topicId: HL.topic.id });
  `);
  const order = () => JSON.parse(nav.run('JSON.stringify(VM.hlStream().items.map(i => i.mid))'));
  assert.deepEqual(order(), ['earlier-main', 'head', 'prior', 'trigger', 'writing', 'new-main']);
  nav.run("remove('trigger')");
  assert.deepEqual(order(), ['earlier-main', 'head', 'prior', 'writing', 'new-main'],
    'the floor still sorts by its latest saved reply');
  nav.run("HL.topic.messages.push(makeMessage('next-main', 6))");
  assert.deepEqual(order(), ['earlier-main', 'head', 'prior', 'writing', 'new-main', 'next-main']);
  nav.run("remove('head'); remove('prior')");
  assert.deepEqual(order(), ['deleted-head:head', 'writing', 'earlier-main', 'new-main', 'next-main'],
    'a floor with no visible saved messages remains visible ahead of saved history');
  nav.run(`
    HL.topic.live.detached = { messageId: 'detached', turnId: 'turn_d', memberId: 'agy', startedAt: 70,
      seq: null, read: ['next-main'], parts: [] };
  `);
  assert.deepEqual(order(), ['deleted-head:head', 'writing', 'earlier-main', 'new-main', 'next-main', 'detached'],
    'a standalone streaming reply still appears at the end');
});

test('replies that arrive while the person reads a floor never fold it', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js');
  nav.run(`
    HL.owner = { id: 'owner', name: '我', handle: 'me', kind: 'person' };
    HL.members = [{ id: 'agy', name: 'Gemini', handle: 'agy', enabled: true, kind: 'agent' }];
    fixtureTopics([{ id: 'top_live', title: '楼', archivedAt: null }]);
    const reply = (n) => ({ id: 'r' + n, seq: n + 1, createdAt: n, from: { kind: 'member', id: n % 2 ? 'owner' : 'agy' }, content: '回复' + n, parts: [], thread: 'm1' });
    HL.topic = { id: 'top_live', text: '', attach: [], live: {}, turns: {}, unread: [], openFloors: new Set(), closedFloors: new Set(), expandedRetries: new Set(), foldSeq: 1,
      messages: [{ id: 'm1', seq: 1, createdAt: 0, from: { kind: 'member', id: 'owner' }, content: '主题', parts: [] }] };
    for (let n = 1; n <= 9; n++) HL.topic.messages.push(reply(n));
  `);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(VM.hlStream().items.map(i => i.mid))')),
    ['m1', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9'], 'replies arriving while reading stay open');
  nav.run('HL.topic.foldSeq = 10; hlStreamMarkDirty()');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(VM.hlStream().items.map(i => i.mid))')),
    ['m1', 'floor:omit:m1:0', 'r8', 'r9'], 'reopening with the defaults keeps the newest two replies');
  nav.run(`
    HLP.config = { groups: [{ scope: 'settings', fields: [
      { key: 'chat.floorFoldAt', value: 6 },
      { key: 'chat.floorTail', value: 3 },
    ] }] };
    hlStreamMarkDirty();
  `);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(VM.hlStream().items.map(i => i.mid))')),
    ['m1', 'floor:omit:m1:0', 'r7', 'r8', 'r9'], 'with 6/3 configured, reopening folds to the newest three');
});

test('conversation quotes elide adjacent turns while notices keep their source links', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js');
  nav.run(`
    HL.owner = { id: 'owner', name: '我', handle: 'me', kind: 'person' };
    HL.members = [{ id: 'agy', name: 'Gemini', handle: 'agy', enabled: true, kind: 'agent' }];
    fixtureTopics([{ id: 'top_q', title: '引用', archivedAt: null }]);
    HL.topic = { id: 'top_q', text: '', attach: [], live: {}, turns: {}, unread: [], openFloors: new Set(['f']), expandedRetries: new Set(),
      messages: [
        { id: 'a', createdAt: 1, from: { kind: 'member', id: 'owner' }, content: 'A', parts: [] },
        { id: 'b', createdAt: 2, from: { kind: 'member', id: 'agy' }, content: 'B', parts: [], replyTo: 'a' },
        { id: 'q', createdAt: 2.5, from: { kind: 'member', id: 'owner' }, content: '引用B', parts: [], replyTo: 'b' },
        { id: 'f', createdAt: 3, from: { kind: 'member', id: 'owner' }, content: '楼', parts: [] },
        { id: 'f1', createdAt: 4, from: { kind: 'member', id: 'agy' }, content: 'F1', parts: [], thread: 'f', replyTo: 'f' },
        { id: 'f2', createdAt: 5, from: { kind: 'member', id: 'agy' }, content: 'F2', parts: [], thread: 'f', replyTo: 'f1' },
        { id: 'f3', createdAt: 6, from: { kind: 'member', id: 'agy' }, content: 'F3', parts: [], thread: 'f', replyTo: 'f' },
        { id: 'f4', createdAt: 7, from: { kind: 'member', id: 'agy' }, content: 'F4', parts: [], thread: 'f', replyTo: 'f1' },
        ...['f4', 'f', 'previousPage', 'deleted'].map((id, i) => ({ id: 'job' + i, createdAt: 8 + i,
          from: { kind: 'member', id: 'background' }, content: 'status', parts: [], thread: 'f', threadable: false,
          replyTo: id, replyToDeleted: id === 'deleted' }))
      ] };
  `);
  const quote = (mid: string) => nav.run(`JSON.stringify(VM.hlStream().items.find(i => i.mid === '${mid}').quote)`);
  assert.equal(quote('b'), 'null', 'replying to the line above needs no quote bar');
  assert.equal(JSON.parse(quote('q')).mid, 'b', 'an explicit main-line quote by the owner stays visible even for the message above');
  assert.equal(quote('f2'), 'null', 'replying to the reply above needs no quote bar');
  assert.equal(quote('f3'), 'null', 'the floor head is already above the whole floor');
  assert.equal(JSON.parse(quote('f4')).mid, 'f1', 'jumping back to an older reply keeps the quote');
  assert.equal(JSON.parse(quote('job0')).mid, 'f4', 'the notice links to the adjacent triggering message');
  assert.equal(JSON.parse(quote('job1')).mid, 'f', 'the notice links even when the floor head is the trigger');
  assert.equal(JSON.parse(quote('job2')).mid, 'previousPage', 'a source on another page stays navigable');
  assert.equal(quote('job3'), 'null', 'a deleted source leaves no dead link on a notice');
});

test('the console names a message by the gist the host sends, falling back to its text', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/message.js');
  nav.run(`
    HL.owner = { id: 'owner', name: '我', handle: 'me', kind: 'person' };
    HL.members = [{ id: 'agy', name: 'Gemini', handle: 'agy', enabled: true, kind: 'agent' }];
    fixtureTopics([{ id: 'top_g', title: '摘录', archivedAt: null }]);
    HL.topic = { id: 'top_g', text: '', attach: [], live: {}, turns: {}, unread: [], openFloors: new Set(), expandedRetries: new Set(),
      messages: [
        { id: 'H', createdAt: 1, from: { kind: 'member', id: 'agy' }, content: '我先读一下 RFC。\\n\\n菜单顺序改好了', gist: '菜单顺序改好了，提交在 1b799c6d。\\n\\n细节如下', parts: [] },
        { id: 'X', createdAt: 2, from: { kind: 'member', id: 'owner' }, content: '别的话题', parts: [] },
        { id: 'B', createdAt: 3, from: { kind: 'member', id: 'owner' }, content: '顺带问一句', parts: [] },
        { id: 'R', createdAt: 4, from: { kind: 'member', id: 'agy' }, content: '都在这楼回', parts: [], thread: 'H', replyTo: 'H', read: ['B'] },
        { id: 'Q', createdAt: 5, from: { kind: 'member', id: 'owner' }, content: '追问', parts: [], replyTo: 'H', quote: true }
      ] };
  `);
  const item = (mid: string) => JSON.parse(nav.run(`JSON.stringify(VM.hlStream().items.find(i => i.mid === '${mid}'))`));
  assert.equal(item('B').via.title, '菜单顺序改好了，提交在 1b79…', 'the unified-reply pill names the floor by its gist');
  assert.equal(item('Q').quote.text, '菜单顺序改好了，提交在 1b799c6d。', 'the quote bar shows the first line of the gist');
  nav.run("delete HL.topic.messages[0].gist");
  assert.equal(item('Q').quote.text, '我先读一下 RFC。', 'a message not yet given a gist keeps its opening line');
});

test('a main-line message answered inside another floor says so and goes there', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/message.js');
  nav.run(`
    HL.owner = { id: 'owner', name: '我', handle: 'me', kind: 'person' };
    HL.members = [{ id: 'agy', name: 'Gemini', handle: 'agy', enabled: true, kind: 'agent' }];
    fixtureTopics([{ id: 'top_u', title: '统一回复', archivedAt: null }]);
    HL.topic = { id: 'top_u', text: '', attach: [], live: {}, turns: {}, unread: [], openFloors: new Set(), expandedRetries: new Set(),
      messages: [
        { id: 'A', createdAt: 1, from: { kind: 'member', id: 'owner' }, content: '[image (95).png] [image (96).png] 系统提示词怎么注入', gist: '系统提示词怎么注入', attachments: ['attachments/image (95).png', 'attachments/image (96).png'], parts: [] },
        { id: 'B', createdAt: 2, from: { kind: 'member', id: 'owner' }, content: '补充：要给楼主摘录', parts: [] },
        { id: 'R', createdAt: 3, from: { kind: 'member', id: 'agy' }, content: '都按 A 那楼回', parts: [], thread: 'A', replyTo: 'A', read: ['A', 'B'] }
      ] };
  `);
  const via = JSON.parse(nav.run("JSON.stringify(VM.hlStream().items.find(i => i.mid === 'B').via)"));
  assert.equal(via.icon, 'relayOut');
  assert.equal(via.dir, 'floor');
  assert.equal(via.act, 'msgJump');
  assert.equal(via.args.mid, 'R');
  assert.equal(via.title, '系统提示词怎么注入');
  assert.equal(via.sub, '· Gemini');
  assert.match(via.tip, /Gemini/);
  assert.match(via.tip, /统一回复/);
  assert.equal(nav.run("VM.hlStream().items.find(i => i.mid === 'A').via"), null);
  nav.run("HL.topic.messages[0].content = '[图片1] 讨论'; HL.topic.messages[0].gist = '[图片1] 讨论'; HL.topic.messages[0].attachments = []");
  assert.equal(nav.run("VM.hlStream().items.find(i => i.mid === 'B').via.title"), '[图片1] 讨论');
  nav.run("HL.topic.messages[1].parts = [{ type: 'reference', dir: 'in', title: '来源', address: 'chat-source' }]");
  assert.equal(nav.run("VM.hlStream().items.find(i => i.mid === 'B').via.args.a"), 'chat-source');
  nav.run("HL.topic.messages[1].parts[0].address = 'chat-top_source/msg_receipt'");
  const backlink = JSON.parse(nav.run("JSON.stringify(VM.hlStream().items.find(i => i.mid === 'B').via)"));
  assert.deepEqual(backlink, {
    icon: 'relayIn', dir: 'in', title: '来源', act: 'hlGo', args: { a: 'chat-top_source/msg_receipt' }, tip: '来自主题「来源」 · 点击前往',
  });

  nav.run(`
    HL.topic.messages = [
      { id: 'A', createdAt: 1, from: { kind: 'member', id: 'owner' }, content: '系统提示词怎么注入', parts: [] },
      { id: 'B', createdAt: 2, from: { kind: 'member', id: 'owner' }, content: '补充一句', parts: [] }
    ];
    HL.topic.live = {
      R2: { messageId: 'R2', memberId: 'agy', startedAt: 3, parts: [], thread: 'A', replyTo: 'A', read: ['A', 'B'] }
    };
  `);
  const runningVia = JSON.parse(nav.run("JSON.stringify(VM.hlStream().items.find(i => i.mid === 'B').via)"));
  assert.equal(runningVia.dir, 'floor');
  assert.equal(runningVia.sub, '· Gemini 处理中');
  assert.match(runningVia.tip, /一并处理/);
});

test('inline relay parts render inside one reply and main-line cards link back to their source floor', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/identity.js', 'pdl/library/page.js', 'pdl/library/message.js', 'pdl/library/blocks.js');
  nav.run(`
    HL.owner = { id: 'owner', name: '我', handle: 'me', kind: 'person' };
    HL.members = [{ id: 'agy', name: 'Gemini', handle: 'agy', enabled: true, kind: 'agent', color: '#6b8' }, { id: 'codex', name: 'Dex', handle: 'codex', enabled: true, kind: 'agent', color: '#86b' }];
    fixtureTopics([{ id: 'top_u', title: '统一回复', archivedAt: null }]);
    HL.topic = { id: 'top_u', text: '', attach: [], live: {}, turns: {}, unread: [], openFloors: new Set(['A']), expandedRetries: new Set(),
      messages: [
        { id: 'A', createdAt: 1, from: { kind: 'member', id: 'owner' }, content: '[图片1] 面包屑左对齐', parts: [] },
        { id: 'R', createdAt: 2, from: { kind: 'member', id: 'agy' }, content: '先看下\\n\\n↗ [导航](#chat-top_nav/msg_1) · Dex 交给导航\\n\\n继续查',
          thread: 'A', replyTo: 'A', parts: [
            { type: 'text', text: '先看下' },
            { type: 'reference', dir: 'out', address: 'chat-top_nav/msg_1', title: '导航', recipients: ['Dex'], summary: '交给导航' },
            { type: 'text', text: '继续查' }
          ] },
        { id: 'R0', createdAt: 2.5, from: { kind: 'member', id: 'agy' }, content: '↗ [导航](#chat-top_nav/msg_2) 纯派活',
          thread: 'A', replyTo: 'A', parts: [
            { type: 'reference', dir: 'out', address: 'chat-top_nav/msg_2', title: '导航', recipients: ['Dex'], summary: '纯派活' }
          ] },
        { id: 'C', createdAt: 3, from: { kind: 'member', id: 'agy' }, content: '选一个', thread: null, replyTo: null,
          parts: [
            { type: 'card', kind: 'choice', title: '用哪个方案？', options: [{ id: '1', label: 'A' }], rev: 0, state: 'pending' },
            { type: 'reference', dir: 'in', address: 'chat-top_u/A', title: '面包屑左对齐' }
          ] },
        { id: 'C2', createdAt: 4, from: { kind: 'member', id: 'agy' }, content: '选另一个', thread: null, replyTo: null,
          parts: [
            { type: 'card', kind: 'choice', title: '旧楼卡', options: [{ id: '1', label: 'B' }], rev: 0, state: 'pending' },
            { type: 'reference', dir: 'in', address: 'chat-top_u/missing_head', title: '原楼' }
          ] }
      ] };
  `);
  const items = JSON.parse(nav.run("JSON.stringify(VM.hlStream().items)"));
  const reply = items.find((i: { mid?: string }) => i.mid === 'R');
  assert.equal(reply.via, null, 'inline relay parts do not duplicate author-row via');
  assert.equal(reply.segs.length, 3);
  assert.match(reply.segs[0].html, /先看下/);
  assert.equal(reply.segs[1].html, undefined, 'inline relay seg passes structured via data to PDL');
  assert.deepEqual(reply.segs[1].via, {
    dir: 'out', title: '导航', act: 'hlGo', args: { a: 'chat-top_nav/msg_1' },
    icon: 'relayOut', sub: '· Dex', summary: '交给导航',
    tip: '发往主题「导航」（Dex）\n交给导航\n点击查看原文',
  });
  const viaHtml = String(nav.run(`PDL_BLOCKS.via({ type: 'via', via: '@via', when: '@via' }, ${JSON.stringify(reply.segs[1])}, ${JSON.stringify(reply)})`));
  assert.match(viaHtml, /^<div class="msg-via-block"><button type="button" class="msg-via" data-dir="out"/);
  assert.match(viaHtml, /data-act="hlGo"/);
  assert.match(viaHtml, /chat-top_nav\/msg_1/);
  assert.match(viaHtml, /msg-via-pill/);
  assert.match(viaHtml, /Dex/);
  assert.match(viaHtml, /msg-via-sum">交给导航/);
  assert.match(reply.segs[2].html, /继续查/);

  const pureRelay = items.find((i: { mid?: string }) => i.mid === 'R0');
  assert.equal(pureRelay.via, null);
  assert.equal(pureRelay.segs[0].via.summary, '纯派活');
  assert.ok(pureRelay.inFloor, 'pure-relay floor reply keeps floor marker without clobbering via');
  assert.ok(!pureRelay.segs.some((s: { html?: string }) => s.html?.includes('无输出')), 'pure-relay reply does not show no-output placeholder');

  const cardItem = items.find((i: { mid?: string }) => i.mid === 'C');
  assert.deepEqual(cardItem.via, {
    icon: 'relayIn', dir: 'in', title: '面包屑左对齐', act: 'hlGo', args: { a: 'chat-top_u/A' }, tip: '来自「面包屑左对齐」那一楼 · 点击查看原楼',
  });
  const missingHeadCard = items.find((i: { mid?: string }) => i.mid === 'C2');
  assert.equal(missingHeadCard.via.title, '原楼');
  assert.equal(missingHeadCard.via.args.a, 'chat-top_u/missing_head');

  const retried = JSON.parse(nav.run(`
    const original = HL.topic.messages.find(m => m.id === 'R');
    HL.topic.live = { R: { messageId: 'R', turnId: 'turn_retry', memberId: 'agy', startedAt: 5, replyTo: 'A', thread: 'A',
      priorParts: original.parts.length, read: [], parts: original.parts.concat([
        { type: 'reference', dir: 'out', address: 'chat-top_other/msg_2', title: '另一主题', summary: '补充交办' },
        { type: 'text', text: '原位续写' }
      ])
    } };
    JSON.stringify(VM.hlStream().items.filter(i => i.mid === 'R').map(i => i.segs.map(s => s.html || s.via?.summary || '')));
  `));
  assert.equal(retried.length, 1);
  assert.equal(retried[0].length, 5);
  for (const [index, label] of ['先看下', '交给导航', '继续查', '补充交办', '原位续写'].entries()) {
    assert.ok(retried[0][index].includes(label));
  }

  nav.run(`
    HL.topic.messages = [
      { id: 'M1', createdAt: 1, from: { kind: 'member', id: 'owner' }, to: ['agy'], content: '第一件事', parts: [] },
      { id: 'M2', createdAt: 2, from: { kind: 'member', id: 'owner' }, to: ['agy'], content: '第二件独立的事', parts: [] }
    ];
    HL.topic.live = {
      R1: { messageId: 'R1', memberId: 'agy', startedAt: 3, parts: [], thread: 'M1', replyTo: 'M1', read: ['M1'] }
    };
    HL.topic.unread = [{ messageId: 'M2', memberId: 'agy', from: { kind: 'member', id: 'owner' }, deferred: true }];
  `);
  const deferredItem = JSON.parse(nav.run("JSON.stringify(VM.hlStream().items.find(i => i.mid === 'M2'))"));
  assert.deepEqual(deferredItem.delivery, [{ who: { kind: 'member', id: 'agy' }, state: 'deferred' }]);
  assert.equal(deferredItem.via, null, 'deferred message is not marked as unified-replied in floor M1');

  const liveReply = JSON.parse(nav.run("JSON.stringify(VM.hlStream().items.find(i => i.mid === 'R1'))"));
  assert.equal(liveReply.kind, 'typing');
  assert.deepEqual(liveReply.actx, { mid: 'R1', archived: false, running: true, memberId: 'agy', canReply: false, canStop: true });
  const settledMsg = JSON.parse(nav.run("JSON.stringify(VM.hlStream().items.find(i => i.mid === 'M1'))"));
  assert.equal(settledMsg.actx.canStop, false);
  const stopKid = pdl.slots['chat.msg'].kids.find((k: { id: string }) => k.id === 'msg.stop');
  assert.deepEqual(stopKid?.open, { action: 'hlStopOne', args: { id: '@memberId' } });
  assert.equal(stopKid?.when, '@canStop');
  assert.deepEqual(pdl.nodes['chat.node/typing'].acts, { slot: 'chat.msg', ctx: '@actx' });
  for (const name of ['peer', 'typing']) {
    const block = pdl.nodes['chat.node/' + name].body.at(-1);
    const html = nav.run(`pvControl(${JSON.stringify(block)}, { mid: 'R', turnId: 'turn_retry', foot: '模型', steps: '115 步', usage: '输入 2' }, {})`);
    assert.match(html, /模型 · <button .*data-act="hlRunTurnOpen".*data-mid="R".*data-turn-id="turn_retry".*>115 步<\/button> · 输入 2/);
    assert.doesNotMatch(nav.run(`pvControl(${JSON.stringify(block)}, { foot: '模型' }, {})`), /<button| · /);
  }
  const liveCanShow = (kid: { when?: unknown }) => nav.run(`pdlWhen(${JSON.stringify(kid.when ?? null)}, ${JSON.stringify(liveReply.actx)})`);
  const settledCanShow = (kid: { when?: unknown }) => nav.run(`pdlWhen(${JSON.stringify(kid.when ?? null)}, ${JSON.stringify(settledMsg.actx)})`);
  const kids = pdl.slots['chat.msg'].kids as { id: string; when?: unknown }[];
  assert.deepEqual(kids.filter(liveCanShow).map((k) => k.id), ['msg.stop', 'msg.copy', 'msg.copyId']);
  assert.deepEqual(kids.filter(settledCanShow).map((k) => k.id), ['msg.copy', 'msg.copyId', 'msg.reply', 'msg.quote', 'msg.promote', 'msg.delete'], 'M1 heads the floor R1 answers in');
});

test('Escape preserves reply and quote targets, and their remove buttons keep the channel draft in place', () => {
  const nav = consoleNav(true);
  nav.run(`
    HL.owner = { id: 'owner', name: '我', handle: 'me', kind: 'person' };
    HL.members = [{ id: 'agy', name: 'Gemini', handle: 'agy', enabled: true, kind: 'agent' }];
    fixtureTopics([{ id: 'top_a', title: '归属', archivedAt: null }]);
    const file = { name: 'keep.txt', path: 'attachments/keep.txt', size: 4 };
    HL.topic = { id: 'top_a', text: '已有正文 [keep.txt]', attach: [file], live: {}, turns: {}, unread: [], openFloors: new Set(), expandedRetries: new Set(),
      draft: { revision: 1, text: '已有正文 [keep.txt]', replyTo: null, quote: null, refs: [] },
      messages: [
        { id: 'm1', createdAt: 1, from: { kind: 'member', id: 'owner' }, content: '楼一', parts: [] },
        { id: 'm2', createdAt: 2, from: { kind: 'member', id: 'agy' }, content: '回', parts: [], thread: 'm1', replyTo: 'm1' },
        { id: 'm3', createdAt: 3, from: { kind: 'member', id: 'agy' }, content: '楼二', parts: [] }
      ] };
    HL.drafts = [];
    hlDraftSchedule = () => {};
    function pressComposerEscape() {
      const input = { dataset: { onEsc: VM.hlComposer().on.esc } };
      keyDeclared({ key: 'Escape', target: input, preventDefault() {} });
    }
  `);
  assert.equal(nav.run("VM.hlStream().items.find(i => i.mid === 'm1').actx.canReply"), true, 'the person can answer their own message');
  nav.run("A.hlReply({ mid: 'm2' })");
  assert.equal(nav.run('HU.floor.thread'), 'm1');
  assert.equal(nav.run('HU.floor.mid'), 'm2');
  assert.equal(nav.run('HL.topic.text'), '已有正文 [keep.txt]', 'replying keeps existing composer text');
  assert.equal(nav.run('HL.topic.attach.length'), 1, 'replying keeps existing attachments');
  assert.equal(nav.run('VM.hlComposer().hasFloor'), true);
  nav.run("A.hlReply({ mid: 'm3' })");
  assert.equal(nav.run('HU.floor.thread'), 'm3');
  assert.equal(nav.run('HL.topic.text'), '已有正文 [keep.txt]', 'switching floors keeps the same draft');
  nav.run('pressComposerEscape()');
  assert.equal(nav.run('HU.floor?.mid'), 'm3', 'Esc keeps the selected reply');
  assert.equal(nav.run('S.popConfirm == null'), true);
  assert.equal(nav.run('HL.topic.text'), '已有正文 [keep.txt]');
  nav.run("A.hlQuote({ mid: 'm3' })");
  nav.run('pressComposerEscape()');
  assert.equal(nav.run('HU.quote'), 'm3');
  assert.equal(nav.run('HL.topic.text'), '已有正文 [keep.txt]');
  nav.run('A.hlQuoteClear()');
  assert.equal(nav.run('HU.quote'), '');
  assert.equal(nav.run('HL.topic.text'), '已有正文 [keep.txt]');
  nav.run("A.hlReply({ mid: 'm1' }); A.hlFloorClear()");
  assert.equal(nav.run('HU.floor'), null, 'the pill clears the floor target');
  assert.equal(nav.run('HL.topic.text'), '已有正文 [keep.txt]');
});

test('opening a plugin route resolves through its canonical panel.tools entry and falls back when workbench is unavailable', () => {
  const nav = consoleNav(true);
  mountConsolePlugin(nav, 'inbox');
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/tabs.js');
  const memoryPdl = JSON.parse(readPlugin('fts-tree/console/pdl.json'));
  nav.run(`
    const selected = [];
    ENGINE_PARTS.pluginLoad = () => Promise.resolve({});
    PDL_SLOTS['panel.tools'] = { ...pdl.slots['panel.tools'], kids: [] };
    pdlBaseTake();
    hlPluginIndexApply([{ name: 'fts-tree', state: 'started' }, { name: 'inbox', state: 'started' }], { 'fts-tree': ${JSON.stringify({ ...memoryPdl, revision: 'fts-tree' })}, inbox: PDL_PLUGIN_FRAGS.inbox });
    PLUG_INDEX.get('fts-tree').ui = { select: id => selected.push(id) };
    fixtureTopics([{ id: 'top_here', title: '当前主题', archivedAt: null }]);
    HL.topic = { id: 'top_here', messages: [], live: {}, turns: {}, unread: [], attach: [], text: '', openFloors: new Set(), expandedRetries: new Set() };
    S.thread = 'top_here';
    go('chat', { p: 'top_here' });
    S.popOn['inbox.drawer'] = true;
    hlPanelApplyTopic(HL.topic.id);
    S.panel = null; hlPanelRemember();
  `);
  assert.equal(nav.run("pdlPageDecl('memory')"), 'plugin:fts-tree/panel.memory');
  assert.equal(nav.run("pdlOpenOf('plugin:fts-tree/panel.memory').target"), 'panel');

  nav.run("A['plugin:inbox/go']({ a: 'memory' });");
  assert.deepEqual(nav.state(), ['workspace', '#chat-top_here', ['chat']]);
  assert.equal(nav.run('S.panel'), 'memory');
  assert.equal(nav.run("!!S.popOn['inbox.drawer']"), false);
  assert.equal(nav.run("hlPanelRemember(); hlPanelProfiles()[0].active"), 'memory');

  // If the topic already shows memory as its main view, stay on the topic and still run after().
  nav.run("HU.mainTabs = {}; HU.mainTabs.top_here = { tabs: ['memory'], open: 'memory', declared: 'memory', picked: true }; S.panel = null; S.popOn['inbox.drawer'] = true; A['plugin:inbox/go']({ a: 'memory' });");
  assert.deepEqual(nav.state(), ['workspace', '#chat-top_here', ['chat']]);
  assert.equal(nav.run('S.panel'), null);
  assert.equal(nav.run("!!S.popOn['inbox.drawer']"), false);

  // Without an open topic, the canonical entry falls back to its standalone page.
  nav.run("HU.mainTabs = {}; A.hlNew(); hlOpen('#memory');");
  assert.deepEqual(nav.state(), ['workspace', '#memory', ['memory']]);
});

test('a topic view can say it has no composer of its own', () => {
  const { run } = consoleNav(true);
  run(`
    const topic = { id: 'top_nocompose', title: 't', messages: [], live: {}, unread: [], text: '', attach: [], expandedRetries: new Set(), turns: {}, openFloors: new Set() };
    fixtureTopics([topic]);
    HL.topic = topic;
    topic.localView = { snapshot: { exists: true, spec: { composer: false } } };
  `);
  assert.equal(run("hlTopicViewSpec('top_nocompose').composer"), false);
  assert.equal(run('VM.hlComposer().compose'), false);
  run("HL.topic.localView = { snapshot: { exists: true, spec: { title: 'x' } } }");
  assert.equal(run('VM.hlComposer().compose'), true);
});

test('a sub-topic starts with a sentence in the composer, under the topic it came from', () => {
  const nav = consoleNav(true);
  nav.run(`
    fixtureTopics([{ id: 'top_p', title: '父主题', archivedAt: null }]);
    HL.topic = { id: 'top_p', messages: [], live: {}, turns: {}, unread: [], attach: [], text: '草稿', openFloors: new Set(), expandedRetries: new Set() };
    HL.members = [{ id: 'mem_a', name: 'Ann', handle: 'ann', enabled: true }];
    A.hlSubNew({ id: 'top_p' });
  `);
  assert.equal(nav.run('HL.topic'), null, 'the composer is for the new topic');
  assert.equal(nav.run('HU.newParent'), 'top_p');
  assert.match(nav.run('VM.hlComposer().placeholder'), /父主题/, 'what is typed goes under that parent');
  nav.run('A.hlNew()');
  assert.equal(nav.run('HU.newParent'), '', 'a plain new topic forgets it');
});

test('file selection returns host references on loopback and browser files on another device', async () => {
  const { run, load } = consoleNav();
  load('pdl/engine/platform.js', 'pdl/platform/web.js');
  run(`
    window.top = window;
    location.hostname = 'localhost';
    const options = {title: 'Choose', accept: '.zip', multiple: true};
    const local = [{path: '/local/test.zip', url: 'file:///local/test.zip'}];
    let finish;
    hlFetch = (method, path, body) => {
      if (method !== 'POST' || path !== '/api/console/files/pick' || JSON.stringify(body) !== JSON.stringify(options)) throw new Error('wrong native request');
      return new Promise(resolve => { finish = resolve; });
    };
  `);
  const first = run('hlPickFileSources(options)');
  assert.equal((await run('hlPickFileSources(options)')).length, 0);
  run('finish(local)');
  assert.equal(await first, run('local'));
  const stale = run('hlPickFileSources(options)');
  run("location.hash = '#another'; finish(local)");
  assert.equal((await stale).length, 0);

  run(`
    location.hostname = 'remote.example';
    const browserFile = { name: 'test.zip' }, events = {};
    let input;
    document.createElement = () => input = { addEventListener(k, fn) {events[k] = fn;}, click() {} };
  `);
  const remote = run('hlPickFileSources(options)');
  assert.equal(run("input.type === 'file' && input.accept === '.zip' && input.multiple"), true);
  run('input.files = [browserFile]; events.change()');
  assert.equal((await remote)[0].file, run('browserFile'));
  const cancelled = run('hlPickFileSources(options)');
  run('events.cancel()');
  assert.equal((await cancelled).length, 0);
});

test('the overview commits only a confirmed native folder to the topic that opened the picker', async () => {
  const { run } = consoleNav(true);
  run(`
    window.top = window;
    location.hostname = 'localhost';
    HL.topic = { id: 'top_a' };
    const requests = [], errors = [];
    let finish, fail;
    hlFail = err => errors.push(err.message);
    hlAboutRead = () => {};
    hlFetch = (method, path, body) => {
      requests.push([method, path, body]);
      if (path === '/api/console/directory/pick') return new Promise((ok, bad) => { finish = ok; fail = bad; });
      return Promise.resolve({});
    };
  `);
  const first = run('A.hlOverviewAddDir()');
  await run('A.hlOverviewAddDir()');
  assert.equal(run('requests.length'), 1, 'one dialog per click sequence');
  run('finish({ path: null })');
  await first;
  const second = run('A.hlOverviewAddDir()');
  run("HL.topic = { id: 'top_b' }; finish({ path: '/discarded' })");
  await second;
  const failed = run('A.hlOverviewAddDir()');
  run("fail(new Error('Folder picker unavailable'))");
  await failed;
  assert.deepEqual(JSON.parse(run('JSON.stringify(errors)')), ['Folder picker unavailable']);
  const picked = run('A.hlOverviewAddDir()');
  run("finish({ path: '/projects/我的 项目' })");
  await picked;
  assert.deepEqual(JSON.parse(run('JSON.stringify(requests)')), [
    ...Array(4).fill(['POST', '/api/console/directory/pick', { title: run("tc('hl.overview.addDir')") }]),
    ['POST', '/api/topics/top_b/refs', { path: '/projects/我的 项目' }],
  ]);
});

test('a remote console accepts a folder on the host', async () => {
  const nav = consoleNav(true);
  nav.run(`
    window.top = window;
    location.hostname = 'remote.example';
    HL.topic = { id: 'top_remote' };
    render = hlAboutRead = () => {};
    const requests = [];
    hlFetch = async (method, path, body) => {
      if (path.endsWith('/roots')) return [];
      requests.push([method, path, body]);
      return { path: '/remote/目录' };
    };
  `);
  mountConsolePlugin(nav, 'works');
  const { run } = nav;
  run(`A.hlOverviewAddDir();`);
  assert.equal(run('S.dialog.fields[0].label'), '宿主上的目录路径');
  assert.equal(run('requests.length'), 0);
  await run("document.getElementById = () => ({ value: '/remote/目录' }); S.dialog.on()");
  assert.deepEqual(JSON.parse(run('JSON.stringify(requests)')), [
    ['GET', '/api/fs/dirs?path=' + encodeURIComponent('/remote/目录'), null],
    ['POST', '/api/topics/top_remote/refs', { path: '/remote/目录' }],
  ]);
});

test('directory marks travel with new drafts, and the first upload creates the child with only its remaining directories', async () => {
  const nav = consoleNav(true);
  const kept = '/projects/项目 100% [kept]';
  const removed = '/projects/removed';
  await nav.run(`
    fixtureTopics([{ id: 'top_parent', title: '父主题', archivedAt: null }]);
    HL.topic = null;
    HU.newParent = 'top_parent';
    const kept = ${JSON.stringify(kept)}, removed = ${JSON.stringify(removed)};
    const editor = { id: 'hl-input', value: '第一句 ', selectionStart: 4, selectionEnd: 4,
      setSelectionRange(from, to) { this.selectionStart = from; this.selectionEnd = to; } };
    document.getElementById = id => id === editor.id ? editor : null;
    window.top = window;
    location.hostname = 'localhost';
    const pickRequests = [];
    const choices = [null, kept, removed];
    hlFetch = async (method, path, body) => { pickRequests.push([method, path, body]); return { path: choices.shift() }; };
    render = go = hlPaintDraftMarks = () => {};
    focusField = (id, position) => { if (position != null) editor.setSelectionRange(position, position); };
    A.hlComposerDir({ input: 'hl-input' });
  `);
  assert.equal(nav.run('editor.value'), '第一句 ', 'cancelling leaves the draft untouched');
  await nav.run("A.hlComposerDir({ input: 'hl-input' })");
  await nav.run("A.hlComposerDir({ input: 'hl-input' })");
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(pickRequests)')),
    Array(3).fill(['POST', '/api/console/directory/pick', { title: '选择工作目录' }]));
  await nav.run(`
    hlComposerBeforeInput({ target: editor, inputType: 'deleteContentBackward', cancelable: true, preventDefault() {} });
    const saved = localStorage.getItem('hostlet.newDraft');
    const requests = [];
    hlFetch = async (method, path, body) => { requests.push([method, path, body]); return { id: 'top_child' }; };
    hlOpenTopic = async id => { HL.topic = { id, text: '', attach: [], draft: { revision: 0 } }; };
    globalThis.fetch = async (path, init) => {
      requests.push([init.method, path]);
      return { ok: true, json: async () => ({ path: 'attachments/proof.txt', name: 'proof.txt' }) };
    };
    // Render the newly opened editor after the draft moves from localStorage to the child.
    go = () => { editor.value = HL.topic.text; editor.setSelectionRange(editor.value.length, editor.value.length); };
    hlAddComposerFiles('hl-input', [{ file: { name: 'proof.txt' } }]);
  `);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(hlTakeDirectories(saved))')), { content: '第一句 ', directories: [kept] });
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(requests.slice(0, 2))')), [
    ['POST', '/api/topics', { parentId: 'top_parent', refs: [kept] }],
    ['POST', '/api/topics/top_child/attachments?name=proof.txt'],
  ]);
  assert.equal(nav.run('HL.topic.text'), '第一句 [proof.txt] ');
  assert.equal(nav.run("localStorage.getItem('hostlet.newDraft')"), null);
  nav.run('hlCancelDraftSave(HL.topic.id)');
});

test('a floor head becomes a subtopic: the composer starts it under this topic, and its first words are handed over from the floor', async () => {
  const nav = consoleNav(true);
  nav.run(`
    HL.owner = { id: 'owner', name: '我', handle: 'me', kind: 'person' };
    HL.members = [{ id: 'mem_a', name: 'Ann', handle: 'ann', enabled: true, kind: 'agent', canReceive: true }];
    fixtureTopics([{ id: 'top_p', title: '父主题', archivedAt: null }]);
    HL.topic = { id: 'top_p', live: {}, turns: {}, unread: [], attach: [], text: '', openFloors: new Set(['H']), expandedRetries: new Set(), messages: [
      { id: 'H', seq: 1, createdAt: 1, from: { kind: 'member', id: 'owner' }, to: ['mem_a'], content: '一段越聊越长的讨论', parts: [] },
      { id: 'R', seq: 2, createdAt: 2, from: { kind: 'member', id: 'mem_a' }, to: [], content: '回复', replyTo: 'H', thread: 'H', parts: [] },
      { id: 'S', seq: 3, createdAt: 3, from: { kind: 'member', id: 'owner' }, to: ['mem_a'], content: '主线另一条', parts: [] }
    ] };
  `);
  const promotable = () => JSON.parse(nav.run('JSON.stringify(VM.hlStream().items.map(i => [i.mid, !!i.actx?.canPromote]))'));
  assert.deepEqual(promotable(), [['H', true], ['R', false], ['S', false]], 'only a message replied under heads a floor');
  nav.run("HL.topic.chatView = 'timeline'");
  assert.deepEqual(promotable(), [['H', true], ['R', false], ['S', false]], 'the time-ordered view offers it on the same head');
  const kid = pdl.slots['chat.msg'].kids.find((k: { id: string }) => k.id === 'msg.promote');
  assert.deepEqual(kid, { id: 'msg.promote', title: 't:hl.msg.promote', icon: 'branch', open: { action: 'hlPromote', args: { mid: '@mid' } }, when: '@canPromote' });

  nav.run("A.hlPromote({ mid: 'H' })");
  assert.equal(nav.run('HL.topic'), null, 'the composer is for the new subtopic');
  assert.equal(nav.run('JSON.stringify([HU.newParent, HU.newFrom])'), JSON.stringify(['top_p', { topic: 'top_p', thread: 'H', head: '一段越聊越长的讨论' }]));
  assert.match(nav.run('VM.hlComposer().placeholder'), /一段越聊越长的讨论/);
  assert.match(nav.run('VM.hlStream().intro'), /一段越聊越长的讨论.*父主题/);

  await nav.run(`
    globalThis.calls = [];
    render = () => {};
    hlFetch = async (method, path, body) => { calls.push([method, path, body]); return path === '/api/topics' ? { id: 'top_new' } : {}; };
    hlOpenTopic = async (id) => { HL.topic = { id, messages: [], live: {}, turns: {}, unread: [], attach: [], text: '', openFloors: new Set(), expandedRetries: new Set() }; };
    HU.newText = '@ann\u2063 接着把方案写完';
    A.send();
  `);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(calls)')), [
    ['POST', '/api/topics', { parentId: 'top_p' }],
    ['POST', '/api/topics/top_new/relay', { fromTopic: 'top_p', fromThread: 'H', content: '@ann\u2063 接着把方案写完' }],
  ], 'one hand-over from the floor, not a second plain message');
  assert.equal(nav.run('JSON.stringify([HL.topic.id, HU.newParent, HU.newFrom, HU.newText, HL.topic.text])'), JSON.stringify(['top_new', '', null, '', '']));
  nav.run("A.hlSubNew({ id: 'top_p' })");
  assert.equal(nav.run('HU.newFrom'), null, 'a plain subtopic is not a promotion');
});

test('the conversation selects a visible range and moves the selected messages in one request', async () => {
  const nav = consoleNav(true);
  nav.run(`
    HL.owner = { id: 'owner', name: '我', handle: 'me', kind: 'person' };
    HL.members = [{ id: 'mem_a', name: 'Ann', handle: 'ann', enabled: true, kind: 'agent', canReceive: true }];
    fixtureTopics([{ id: 'top_p', title: '父主题', archivedAt: null }]);
    HL.topic = { id: 'top_p', live: {}, turns: {}, unread: [], attach: [], text: '', openFloors: new Set(['H']), expandedRetries: new Set(), before: 4, more: true, messages: [
      { id: 'H', seq: 4, createdAt: 4, from: { kind: 'member', id: 'owner' }, to: ['mem_a'], content: '归档怎么做', parts: [] },
      { id: 'S', seq: 5, createdAt: 5, from: { kind: 'member', id: 'owner' }, to: ['mem_a'], content: '日程怎么排', parts: [] },
      { id: 'R', seq: 6, createdAt: 6, from: { kind: 'member', id: 'mem_a' }, to: [], content: '日程这样排', replyTo: 'S', thread: 'H', parts: [] },
      { id: 'R2', seq: 7, createdAt: 7, from: { kind: 'member', id: 'mem_a' }, to: [], content: '周三开始', thread: 'H', parts: [] }
    ] };
  `);
  assert.equal(pdl.slots['chat.msg'].kids.some((k: { id: string }) => k.id === 'msg.move'), false);
  nav.run(`
    render = () => {};
    A.hlSelectMessages();
    A.streamPick({ mid: 'R' });
    A.streamPick({ mid: 'R2' }, null, { shiftKey: true });
  `);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(VM.hlStream().items.map(i => [i.mid, i.picked]))')),
    [['S', false], ['H', false], ['R', true], ['R2', true]]);
  assert.equal(nav.run('VM.hlStream().selection.count'), '已选 2 条');

  nav.run("dialog = (d) => { globalThis.opened = d; }; A.hlMove()");
  assert.equal(nav.run('opened.kind'), 'hlMove');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(VM.hlMove().rows.map(r => [r.id, r.title]))')), [['', '主线'], ['S', '日程怎么排']], 'not the floor it is already on');
  await nav.run(`
    render = () => {};
    hlFetch = async (method, path) => {
      if (method !== 'GET' || path !== '/api/topics/top_p/messages?view=floors&before=4&summary=true') throw new Error(path);
      return [{ id: 'E', seq: 1, createdAt: 1, from: { kind: 'member', id: 'owner' }, to: [], content: '更早的话题', parts: [] }];
    };
    A.hlEarlier();
    HL.topic.earlierPromise;
  `);
  assert.equal(nav.run('VM.hlMove().more'), false);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(VM.hlMove().rows.map(r => r.id))')), ['', 'S', 'E']);
  await nav.run(`
    globalThis.calls = []; globalThis.jumped = [];
    render = () => {};
    A.msgJump = (d) => jumped.push(d.mid);
    hlFetch = async (method, path, body) => {
      calls.push([method, path, body]);
      return HL.topic.messages.filter(m => m.id === 'R' || m.id === 'R2').map(m => ({ ...m, thread: 'S' }));
    };
    A.hlMoveTo({ thread: 'S' });
  `);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify([calls, jumped, HL.topic.messages.filter(m => m.thread === "S").map(m => m.id)])')),
    [[['POST', '/api/messages/R/move', { replyTo: 'S', ids: ['R2'] }]], ['R'], ['R', 'R2']]);
  assert.equal(nav.run('VM.hlStream().selection'), null);
});

test('the conversation is not repeated beside itself, and comes back as a side tab for another main view', () => {
  const nav = consoleNav(true);
  nav.run('hlFetch = async () => []; render = () => {};');
  mountConsolePlugin(nav, 'works');
  const { run } = nav;
  run(`
    const topic = { id: 'top_tabs', title: 't', view: null };
    fixtureTopics([topic, { id: 'top_other', title: 'o' }]);
    HL.topic = { id: topic.id, text: '' };
    ENGINE_PARTS.tabVisible = () => [];
    hlPanelApplyTopic(topic.id);
    ENGINE_PARTS.deferRender(true);
  `);
  assert.equal(run('hlEffectiveMain()'), 'chat');
  assert.equal(run("REGION_TABS.panel.exists('chat')"), false, 'no chat tab while the conversation is the main view');
  run("A.hlMainPick({ v: 'files' }); ENGINE_PARTS.deferRender(true)");
  assert.equal(run('hlEffectiveMain()'), 'files');
  assert.equal(run("REGION_TABS.panel.exists('chat')"), true, 'the side conversation sits beside a view');
  assert.equal(run('S.panel'), 'chat');
});

test('files in the main pane opens the target directory and first file, and never overrides manual sidebar expansion', async () => {
  const nav = consoleNav(true);
  const { run } = nav;
  run(`
    const topic = { id: 'top_read', title: 't', view: { main: 'files', panel: 'chat', args: { dir: '0:artifacts/guide' } } };
    fixtureTopics([topic, { id: 'top_other', title: 'o' }]);
    HL.topic = { id: topic.id, text: 'draft' };
    ENGINE_PARTS.tabVisible = () => [];
    hlFetch = async (_method, url) => {
      if (url.endsWith('/roots')) return [{ root: '0', name: '主题目录', dir: '/t' }];
      if (url.includes('/files?')) {
        const dir = new URLSearchParams(url.slice(url.indexOf('?') + 1)).get('dir') || '';
        if (dir === '') return [{ name: 'artifacts', path: 'artifacts', dir: true }];
        if (dir === 'artifacts') return [{ name: 'guide', path: 'artifacts/guide', dir: true }];
        if (dir === 'artifacts/guide') return [
          { name: '子目录', path: 'artifacts/guide/子目录', dir: true, size: 0 },
          { name: '01-第一次.md', path: 'artifacts/guide/01-第一次.md', dir: false, size: 1024 },
          { name: '02-第二次.md', path: 'artifacts/guide/02-第二次.md', dir: false, size: 2048 },
          { name: '附录.pdf', path: 'artifacts/guide/附录.pdf', dir: false, size: 4096 }
        ];
        return [];
      }
      return { kind: 'text', text: '' };
    };
    render = () => {};
  `);
  mountConsolePlugin(nav, 'works');
  run(`
    hlMainReset('top_read');
    hlPanelApplyTopic('top_read');
    ENGINE_PARTS.deferRender(true);
  `);
  assert.equal(run('hlMainViewAllowed("reading")'), false, 'custom reading view is gone');
  assert.equal(pdl.views['ws.reading'], undefined, 'ws.reading template is removed');
  assert.equal(run('hlView("files", "main").view'), 'ws.files');
  assert.equal(run('hlEffectiveMain()'), 'files');
  assert.equal(run('S.panel'), 'chat', 'the conversation stays at the side');
  run("VM['plugin:works/hlFiles']()");
  await flushConsolePromises();
  const model = JSON.parse(run('JSON.stringify(VM["plugin:works/hlFiles"]())')) as {
    picked: boolean;
    file: { key: string } | null;
    tree: Record<string, Array<{ path: string; cur?: boolean }>>;
  };
  assert.equal(run("!!S.folds['tree:hl-files']['0:'] && !!S.folds['tree:hl-files']['0:artifacts'] && !!S.folds['tree:hl-files']['0:artifacts/guide']"), true, 'target directory chain is expanded');
  assert.equal(model.picked, true);
  assert.equal(model.file?.key, '0:artifacts/guide/01-第一次.md', 'first file in target directory is opened');
  assert.equal(model.tree['0:artifacts/guide'].find((item) => item.path === '0:artifacts/guide/01-第一次.md')?.cur, true, 'active file is marked current in tree');
  run("A['plugin:works/hlFilePickClose']()");
  assert.equal(run("VM['plugin:works/hlFiles']().picked"), false, 'closing the file returns to the tree without re-auto-picking');
  run("A['plugin:works/hlFileOpen']({ p: '0:artifacts/guide/附录.pdf', here: true })");
  assert.equal(run("VM['plugin:works/hlFiles']().file.key"), '0:artifacts/guide/附录.pdf');

  // Entering files main view from chat performs one-shot normal collapse; manual expand persists across reloads and topic switches.
  run(`
    const fresh = { id: 'top_chat', title: 'c', view: null };
    fixtureTopicAdd(fresh);
    HL.topic = { id: fresh.id, text: '' };
    hlMainReset(fresh.id);
    HU.navCollapsed = false; store.set('navCollapsed', false);
    A.hlMainPick({ v: 'files' });
  `);
  assert.equal(run('hlNavHidden()'), true, 'entering files main view collapses the sidebar once');
  assert.equal(run("store.get('navCollapsed')"), true);
  run('A.hlNavShow()');
  assert.equal(run('hlNavHidden()'), false, 'user can expand the sidebar');
  assert.equal(run("store.get('navCollapsed')"), false);
  // Switching back to a topic declared with main: files must NOT re-collapse the sidebar.
  run("HL.topic = { id: 'top_read', text: '' }; hlMainReset('top_read'); hlPanelApplyTopic('top_read'); ENGINE_PARTS.deferRender(true);");
  assert.equal(run('hlEffectiveMain()'), 'files');
  assert.equal(run('hlNavHidden()'), false, 're-entering a files-main topic keeps user-expanded sidebar open');
});

test('view-backed draggable popups unwrap the display:contents vw-view shell to drag the real frame', () => {
  const nav = consoleNav(true);
  const res = JSON.parse(nav.run(`
    const host = {
      dataset: { pop: 'hl.inbox' },
      closest: sel => sel.includes('.pop-host') ? host : null,
      firstElementChild: null,
    };
    const pop = {
      classList: { contains: c => c === 'pop' },
      parentElement: null,
      closest: sel => sel.includes('.pop-host') ? host : null,
      contains: n => n === pop || n === child || n === title || n === field,
      attrs: {},
      style: { props: {}, setProperty(k, v) { this.props[k] = v; } },
      setAttribute(k, v) { this.attrs[k] = v; },
      hasAttribute(k) { return k in this.attrs; },
    };
    const child = { closest: sel => sel.includes('.pop-host') ? host : null };
    const title = { closest: sel => sel.includes('.pop-host') ? host : sel === '[data-pop-handle]' ? title : null };
    const field = { closest: sel => sel.includes('.pop-host') ? host : sel.includes('input') ? field : null };
    const vw = {
      classList: { contains: c => c === 'vw-view' },
      parentElement: host,
      firstElementChild: pop,
      contains: n => n === vw || n === pop || n === child,
    };
    pop.parentElement = vw;
    host.firstElementChild = vw;
    PDL_POPUPS['hl.inbox'] = { view: 'hl.inbox', drag: true };
    const frame = popFrameOf(child);
    const provider = EDGE_DRAG[0];
    const normal = provider.find(child), handle = provider.find(title);
    const protectsField = provider.find(field) === null;
    const sess = provider.start(frame, { clientX: 100, clientY: 120 });
    sess.move({ clientX: 180, clientY: 195 });
    JSON.stringify({
      isPop: frame === pop,
      edge: normal.el === pop && !normal.whole,
      title: handle.el === pop && handle.whole,
      protectsField,
      dragPos: S.dragPos['hl.inbox'],
      dragged: pop.hasAttribute('data-dragged'),
      vars: pop.style.props,
    });
  `) as string);
  assert.deepEqual(res, {
    isPop: true,
    edge: true,
    title: true,
    protectsField: true,
    dragPos: { x: 80, y: 75 },
    dragged: true,
    vars: { '--drag-x': '80px', '--drag-y': '75px' },
  });
});

test('a main window holds tabs: one has no strip, a second adds it, and the visit choice is not the topic default', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js');
  nav.run('hlFetch = async () => []; render = () => {};');
  mountConsolePlugin(nav, 'works');
  const { run } = nav;
  assert.equal(nav.run("REGION_TABS.panel.acts('files').icon"), 'panelLeft');
  run(`
    const topic = { id: 'top_tabs2', title: 't', view: null };
    fixtureTopics([topic, { id: 'top_other2', title: 'o' }]);
    HL.topic = { id: topic.id, text: '' };
    hlMainReset(topic.id);
    ENGINE_PARTS.tabVisible = () => [];
    hlPanelApplyTopic(topic.id);
    ENGINE_PARTS.deferRender(true);
  `);
  assert.deepEqual(JSON.parse(run('JSON.stringify(VM.hlTopicHead().mainTabs)')), [{ k: 'chat', label: 't', on: true }], 'the conversation tab carries the topic title');
  assert.equal(run('VM.hlTopicHead().showMainTabs'), false, 'one tab has no strip');
  assert.equal(run('VM.hlTopicHead().showTitle'), true, 'the topic title stays in the header while there is one tab');
  run("A.hlMainPick({ v: 'files' }); ENGINE_PARTS.deferRender(true)");
  assert.equal(run('hlEffectiveMain()'), 'files');
  assert.equal(run('VM.hlTopicHead().showMainTabs'), true);
  assert.equal(run('VM.hlTopicHead().showTitle'), false, 'the tabs carry the title once there are more');
  assert.deepEqual(JSON.parse(run('JSON.stringify(VM.hlTopicHead().mainTabs.map((t) => [t.k, t.on]))')), [['chat', false], ['files', true]]);
  run("A.hlMainTab({ k: 'chat' }); ENGINE_PARTS.deferRender(true)");
  assert.equal(run('hlEffectiveMain()'), 'chat');
  assert.equal(run('VM.hlTopicHead().showMainTabs'), true, 'the opened view stays as a tab');
  run("A.hlMainClose({ k: 'files' }); ENGINE_PARTS.deferRender(true)");
  assert.equal(run('VM.hlTopicHead().showMainTabs'), false, 'closing back to one hides the strip');
  assert.equal(run('VM.hlTopicHead().showTitle'), true);
  run(`
    topic.view = { main: 'files', panel: 'chat' };
    HL.topic.localView = { snapshot: { exists: false } };
  `);
  assert.equal(run('hlEffectiveMain()'), 'chat', 'an explicit tab choice is not replaced by a new default');
  run("hlMainReset(topic.id); A.hlMainPlace({ k: 'run' })");
  assert.equal(run('S.dialog && S.dialog.title'), '放到主窗口');
  assert.equal(run('S.dialog.text || ""'), '');
  const actions = JSON.parse(run("JSON.stringify(S.dialog.acts.map(([, spec]) => spec.data))")) as string[];
  assert.deepEqual(actions.map(data => data.match(/data-mode="([^"]+)"/)?.[1]), ['add', 'replace']);
  run("A.hlMainPlaceDo({ k: 'run', mode: 'replace' })");
  assert.deepEqual(JSON.parse(run('JSON.stringify(hlMainState().tabs)')), ['run'], 'replacing the current tab leaves one tab');
  assert.equal(run('hlEffectiveMain()'), 'run');
  run("A.hlMainPlaceDo({ k: 'files', mode: 'add' })");
  assert.deepEqual(JSON.parse(run('JSON.stringify([hlMainState().tabs, hlEffectiveMain()])')), [['run', 'files'], 'files']);
  assert.equal(run('fixtureTopicAt(0).view.main'), 'files', 'placing a tab never writes the topic view');
});

test('dropping on the topic header reuses the tab placement command and is scoped to the open topic', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/tabs.js', 'pdl/library/buttons.js', 'pdl/library/icons.js', 'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/blocks.js');
  const { run } = nav;
  const header = pdl.views['topic.header'].blocks.find((b: { key: string }) => b.key === 'chat.header.bar');
  assert.equal(header.dropAct, 'hlMainPlace');
  run(`
    fixtureTopics([{id:'a', title:'A'}, {id:'b', title:'B'}]); HL.topic = {id:'a'};
    registerView({id:'side-only', places:['panel'], title:'Side tab'});
    render = () => {};
  `);
  const drop = run("rtDragAttrs('panel','run')");
  assert.match(drop, /data-drag-act="hlMainPlace"/);
  assert.match(drop, /data-k="run"/);
  assert.equal(run("rtDragAttrs('panel','side-only')"), '');
  assert.match(run("rtDragAttrs('panel','overview')"), /data-drag-act="hlMainPlace"/);
  const bar = run("PDL_BLOCKS.toolbar({key:'main',kind:'actions',items:[],dropAct:'hlMainPlace'}, {}, {})");
  assert.match(bar, /data-drop-act="hlMainPlace"/);
  run("A.hlMainPlace({k:'run'})");
  assert.match(run('S.dialog.acts[0][1].data'), /data-topic="a"/);
  run("HL.topic = {id:'b'}; A.hlMainPlaceDo({topic:'a',k:'run',mode:'replace'})");
  assert.deepEqual(JSON.parse(run('JSON.stringify(hlMainState().tabs)')), ['chat']);
});

test('reordering retargets sibling animation from its visible position and respects reduced motion', () => {
  const { run } = consoleNav(true);
  const frames = JSON.parse(run(`
    let offset = 0, layout = 0, reduced = false;
    motionOff = () => reduced; ms = () => 150;
    const frames = [];
    const sibling = {
      getBoundingClientRect: () => ({left: layout + offset, top: 0}),
      animate(keys) {
        frames.push(keys[0].transform);
        return {cancel() {offset = 0;}};
      }
    };
    const outside = {};
    const strip = {children:[outside,sibling]};
    flipMove(strip, () => {layout = 40;}, outside);
    offset = -10; // The next drag step starts 10 px before the last destination.
    flipMove(strip, () => {layout = 60;}, outside);
    reduced = true;
    flipMove(strip, () => {layout = 90;}, outside);
    JSON.stringify([frames,layout])
  `));
  assert.deepEqual(frames, [['translate(-40px,0px)', 'translate(-30px,0px)'],90]);
});

test('a declared main view is entered once when it arrives, and leaving the topic starts from it again', () => {
  const nav = consoleNav(true);
  nav.run('hlFetch = async () => []; render = () => {};');
  mountConsolePlugin(nav, 'works');
  const { run } = nav;
  run(`
    const topic = { id: 'top_default', title: 't', view: null };
    fixtureTopics([topic, { id: 'top_other3', title: 'o' }]);
    HL.topic = { id: topic.id, text: '' };
    hlMainReset(topic.id);
    ENGINE_PARTS.tabVisible = () => [];
    hlPanelApplyTopic(topic.id);
  `);
  assert.equal(run('hlEffectiveMain()'), 'chat');
  run("fixtureTopicAt(0).view = { main: 'files', panel: 'chat' }; VM.hlTopicShell()");
  assert.equal(run('hlEffectiveMain()'), 'files', 'the first declaration is entered from the conversation');
  run("fixtureTopicAt(0).view = { main: 'run', panel: 'chat' }; VM.hlTopicShell()");
  assert.equal(run('hlEffectiveMain()'), 'files', 'a later edit does not take the workbench away');
  run("fixtureTopicAt(0).view = { main: 'files', panel: 'chat' }; hlMainReset('top_default')");
  assert.equal(run('hlEffectiveMain()'), 'files', 'leaving and returning starts from the declared view');
});

test('the project file tree switches between side-by-side and taking turns by the room it has', async () => {
  const nav = consoleNav(true);
  const { run } = nav;
  run(`
    const topic = { id: 'top_rooms', title: 't', view: { main: 'files', panel: 'chat' } };
    fixtureTopics([topic, { id: 'top_other4', title: 'o' }]);
    HL.topic = { id: topic.id, text: '' };
    hlFetch = async (_method, url) => {
      if (url.endsWith('/roots')) return [{ root: '0', name: '主题目录', dir: '/t' }];
      if (url.includes('/files?')) {
        const dir = new URLSearchParams(url.slice(url.indexOf('?') + 1)).get('dir') || '';
        if (dir === '') return [{ name: 'artifacts', path: 'artifacts', dir: true }];
        if (dir === 'artifacts') return [
          { name: '01.md', path: 'artifacts/01.md', dir: false, size: 10 },
          { name: '02.pdf', path: 'artifacts/02.pdf', dir: false, size: 20 }
        ];
        return [];
      }
      if (url.includes('/file?') && url.includes('02.pdf')) return { kind: 'viewer', viewer: '/example-pdf' };
      return new Promise(function () {});
    };
    ENGINE_PARTS.tabVisible = () => [];
    render = () => {};
  `);
  mountConsolePlugin(nav, 'works');
  run(`
    hlMainReset('top_rooms');
    hlPanelApplyTopic('top_rooms');
    VM['plugin:works/hlFiles']();
  `);
  await flushConsolePromises();
  assert.equal(run("VM['plugin:works/hlFiles']().picked"), true, 'opening files in main auto-picks the first file in 0:artifacts');
  assert.equal(run("VM['plugin:works/hlFiles']().file.key"), '0:artifacts/01.md');
  const filesPanes = (worksPdl.views['ws.files'].blocks[1] as { panes: Array<any> }).panes;
  assert.equal(filesPanes.length, 2);
  assert.equal(filesPanes[0].blocks.some((b: { id?: string }) => b.id === 'hl-files'), true);
  assert.equal(filesPanes[1].blocks.some((b: { id?: string }) => b.id === 'ws.file'), true);
  assert.deepEqual([filesPanes[0].max, filesPanes[1].min, !!filesPanes[1].fill], [300, 520, false]);
  assert.deepEqual([filesPanes[1].when, filesPanes[1].back.act], ['$.picked', 'plugin:works/hlFilePickClose']);
  run("A['plugin:works/hlFilePickClose']()");
  assert.equal(run("VM['plugin:works/hlFiles']().picked"), false, 'back from the document returns to the tree');
  run("A['plugin:works/hlFileOpen']({ p: '0:artifacts/02.pdf', here: true })");
  assert.equal(run("VM['plugin:works/hlFiles']().file.key"), '0:artifacts/02.pdf');

  run(`
    S.panel = 'files';
    A['plugin:works/hlFileOpen']({ p: '0:artifacts/01.md', here: true });
  `);
  assert.equal(run("VM['plugin:works/hlFiles']().file.key"), '0:artifacts/01.md', 'the project tree reads the file in place');
  run("A['plugin:works/hlFileOpen']({ p: '0:artifacts/02.pdf', here: true })");
  assert.equal(run("VM['plugin:works/hlFiles']().file.key"), '0:artifacts/02.pdf', 'another file takes the same pane');
  await run(`
    A.hlMainPick({ v: 'chat' }); S.panel = 'overview';
    globalThis.opened = null;
    ENGINE_PARTS.openTab = (r, k) => { opened = [r, k]; };
    A['plugin:works/hlFileOpen']({ p: '0:artifacts/02.pdf' });
  `);
  assert.equal(run('opened[1]'), 'file:0:artifacts/02.pdf', 'outside the files view a file still gets its tab');
  const filePanes = (worksPdl.views['ws.files'].blocks.find((b: { type: string }) => b.type === 'panes') as { panes: Array<any> }).panes;
  assert.deepEqual([filePanes[0].max, filePanes[1].min, !!filePanes[1].fill, filePanes[1].back.act], [300, 520, false, 'plugin:works/hlFilePickClose']);
});

test('a current trajectory group beyond the page boundary includes its heading and rows without selecting a step', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/identity.js', 'pdl/library/rows.js', 'pdl/library/blocks.js');
  const group = pdl.frags.trajList[1].group;
  const render = (count: number) => nav.run(`
    PDL_BLOCKS.list({ id: 'trace-' + ${count}, groups: '$.gs', row: { key: '@key', title: '@title', cur: '@cur' }, group: ${JSON.stringify(group)} },
      {}, { gs: [
        { id: 'before', title: 'Earlier', items: Array.from({ length: 20 }, (_, i) => ({ key: 'a' + i, title: 'A' + i })) },
        { id: 'chosen', title: 'Chosen', keep: true, cur: true, go: 'chat-t/m1',
          items: Array.from({ length: ${count} }, (_, i) => ({ key: 'b' + i, title: 'Step-' + i })) },
        { id: 'after', title: 'Later', items: Array.from({ length: 40 }, (_, i) => ({ key: 'c' + i, title: 'C' + i })) }
      ] })`) as string;
  for (const n of [0, 27]) {
    const html = render(n);
    assert.match(html, /lr-section-label[^>]*aria-current="true"[^>]*>.*?Chosen/);
    assert.equal(html.match(/aria-current="true"/g)?.length, 1);
    assert.match(html, /data-act="hlGo"[^>]*data-a="chat-t\/m1"/);
    if (n) assert.match(html, /Step-26/);
    assert.doesNotMatch(html, /C39/);
  }
});

test('a grouped list declares hover actions on its group headings', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/identity.js', 'pdl/library/rows.js', 'pdl/library/blocks.js');
  const html = nav.run(`PDL_BLOCKS.list({ groups: '$.gs', row: { key: '@key', title: '@title' },
    group: { acts: [{ icon: 'jump', label: 'Go', act: 'hlGo', args: { a: '@go' }, when: '@go' }] } },
    {}, { gs: [
      { key: 'one', title: 'First', go: 'chat-t/m1', items: [{ key: 'a', title: 'A' }] },
      { key: 'two', title: 'Second', items: [{ key: 'b', title: 'B' }] },
    ] })`) as string;
  const heads = html.split('lr-section-label').slice(1);
  assert.equal(heads.length, 2);
  assert.match(heads[0]!, /class="lr-section-acts"><button[^>]*data-act="hlGo"[^>]*data-a="chat-t\/m1"/);
  assert.match(heads[0]!, /First/, 'the group keeps its own title when the template does not give one');
  assert.doesNotMatch(heads[1]!, /lr-section-acts|tabindex/);
  assert.match(heads[0]!, /^[^>]*tabindex="0"/, 'a heading with actions takes keyboard focus');
});

test('the panes block works out columns from the components and stacks a trail when the room runs out', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/identity.js', 'pdl/library/rows.js', 'pdl/library/blocks.js');
  const html = (width: number) => nav.run(`PDL_BLOCKS.panes({ panes: [
    { key: 'list', title: 'List', min: 200, max: 320, blocks: [{ type: 'text', text: 'left' }] },
    { key: 'doc', title: 'Doc', min: 300, back: { act: 'nothing', args: {} }, blocks: [{ type: 'text', text: 'right' }] } ] },
    { viewport: { width: ${width}, gap: 16 } }, { viewport: { width: ${width}, gap: 16 } })`) as string;
  assert.match(html(900), /grid-template-columns:320px 564px/, 'gap 16 is taken out of the two columns');
  const narrow = html(500);
  assert.match(narrow, /vw-panes-stack/);
  assert.match(narrow, /List/);
  assert.match(narrow, /Doc/);
  assert.doesNotMatch(narrow, /class="lr-text">left</, 'only the top pane is drawn');
  assert.match(narrow, /aria-label="返回 List"/);
  assert.equal(narrow.match(/data-act="nothing"/g)?.length, 2, 'both the arrow and the preceding label go to the list');
  assert.equal(nav.run(`PDL_BLOCKS.panes({ panes: [{ min: 200, max: 320, blocks: [{ type: 'text', text: 'only' }] }] }, {}, { viewport: { width: 900, gap: 16 } })`).includes('grid-template-columns:900px'), true, 'a single pane takes the room');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(paneWidths([{min:200,max:320},{min:300,fill:true}], 900))')), [200, 700]);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(paneWidths([{min:200,max:320},{min:300}], 900))')), [320, 580]);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(paneWidths([{min:200,max:320},{min:400}], 1200))')), [320, 880]);
  const four = nav.run(
    "const four = ['First', 'Second', 'Third', 'Fourth'].map((title, i) => ({ key: String(i), title, min: 100, back: i ? { act: 'leave' + i, args: { i: String(i) } } : undefined, blocks: [{ type: 'text', text: title + ' body' }] })); PDL_BLOCKS.panes({ panes: four }, {}, { viewport: { width: 210 } })"
  ) as string;
  assert.match(four, /btn-icon back" data-act="leave3"/);
  assert.match(four, /data-act="leave1" data-i="1"[^>]+data-tip="First"/);
  assert.match(four, /data-act="leave2" data-i="2"[^>]+data-tip="Second"/);
  assert.match(four, /data-act="leave3" data-i="3"[^>]+data-tip="Third"/);
  assert.match(four, /aria-current="page"[^>]*>.*>Fourth<\/span>/);
  assert.doesNotMatch(four, /Third body/);
});

test('pane resize updates columns directly and queues a redraw only on a mode crossing', () => {
  const nav = consoleNav();
  nav.load('pdl/library/registry.js', 'pdl/library/feedback.js', 'pdl/library/blocks.js');
  const result = JSON.parse(nav.run(`
    pdlUnitsVerify(true);
    const frames = [], cols = [];
    requestAnimationFrame = fn => frames.push(fn);
    globalThis.getComputedStyle = () => ({ columnGap: '24px' });
    let redraws = 0, resets = 0, stack = false;
    render = () => redraws++;
    renderForget = () => resets++;
    const target = { isConnected: true, closest: () => null,
      classList: { contains: () => stack }, style: {},
      dataset: { paneTracks: JSON.stringify(Array.from({ length: 4 }, () => ({ min: 200 }))) } };
    const size = width => {
      paneResize([{ target, contentRect: { width } }]);
      cols.push(target.style.gridTemplateColumns);
    };
    size(872);
    size(912);
    const sameMode = frames.length;
    size(871);
    size(800);
    const queued = frames.length;
    frames.shift()();
    stack = true;
    size(810);
    const stillStacked = frames.length;
    size(872);
    frames.shift()();
    pdlUnitsVerifyRun();
    JSON.stringify({ cols: cols.slice(0, 2), sameMode, queued, stillStacked, redraws, resets, verification: pdlUnitsVerifyLog() })
  `));
  assert.deepEqual(result, {
    cols: ['200px 200px 200px 200px', '210px 210px 210px 210px'],
    sameMode: 0, queued: 1, stillStacked: 0, redraws: 2, resets: 2, verification: [],
  });
});

test('a reconnecting stream replaces the live list and settles a reply the host interrupted', async () => {
  const nav = consoleNav(true);
  nav.run(`
    S.route = 'chat';
    fixtureTopics([{ id: 'top_live', title: 'Live' }]);
    HL.topic = { id: 'top_live', messages: [], live: {
      msg_old: { messageId: 'msg_old', turnId: 'turn_old', memberId: 'g', parts: [], startedAt: 1 },
      msg_ghost: { messageId: 'msg_ghost', turnId: 'turn_ghost', memberId: 'g', parts: [], startedAt: 1 },
    }, turns: {}, runTurns: {
      turn_ghost: { id: 'turn_ghost', replyId: 'msg_ghost', memberId: 'g', status: 'running', endedAt: null },
      turn_kept: { id: 'turn_kept', replyId: 'msg_kept', memberId: 'g', status: 'completed', endedAt: 1 },
    }, unread: [], attach: [], text: '' };
    hlVisibleMessages = function (xs) { return xs; };
    hlVisibleUnread = function (xs) { return xs; };
    hlParticipantsRead = function () {};
    hlMarkDeletedRefs = function (x) { return x; };
    hlDrawSoon = function () {};
    hlFetch = async function (method, path) {
      if (path.endsWith('/state?from=1&view=floors&summary=true')) return {
        messages: [
          { id: 'msg_old', seq: 1, createdAt: 1, turnId: 'turn_old', from: { kind: 'member', id: 'g' }, content: 'partial', parts: [], status: 'failed', terminal: { status: 'failed', reason: '宿主重启中断' } },
        ],
        through: 1, live: [{ messageId: 'msg_new', turnId: 'turn_new', memberId: 'g', parts: [], startedAt: 2 }], unread: [],
        turns: [{ id: 'turn_old', replyId: 'msg_old', memberId: 'g', status: 'failed', startedAt: 1, endedAt: 3 }],
      };
      return [];
    };
  `);
  await nav.run('hlResyncTopic()');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(Object.keys(HL.topic.live))')), ['msg_new'], 'the live list is replaced, not merged');
  const old = JSON.parse(nav.run("JSON.stringify(HL.topic.messages.find(function (m) { return m.id === 'msg_old'; }))"));
  assert.deepEqual(old.terminal, { status: 'failed', reason: '宿主重启中断' }, 'the interrupted reply says it ended');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(Object.keys(HL.topic.turns))')), ['turn_old']);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(Object.keys(HL.topic.runTurns))')), ['turn_kept']);
});

test('same-message attempts keep one chat row and late events leave the current output alone', () => {
  const run = consoleTrajectory();
  listenForTurnEvents(run);
  run(`
    const oldParts = [{ type: 'text', text: 'partial' }, { type: 'tool', id: 't1', name: 'old step', status: 'done' }];
    const oldReply = { ...first, seq: 1, topicId: 'here', status: 'failed', turnId: 'turn-old', content: 'partial', parts: oldParts,
      terminal: { status: 'failed', reason: 'interrupted' } };
    const oldTurn = { id: 'turn-old', topicId: 'here', memberId: 'helper', replyId: 'first', sessionId: 's-one',
      startedAt: 1, endedAt: 5, status: 'failed', error: 'interrupted', trace: { parts: oldParts, read: [] } };
    const nextParts = [{ type: 'text', text: 'resumed' }];
    const live = { turnId: 'turn-new', topicId: 'here', memberId: 'helper', messageId: 'first', seq: 1, priorParts: 2,
      startedAt: 5, parts: oldParts };
    const ended = { turn: oldTurn, message: oldReply };
    HL.topic.messages.splice(0, 1, oldReply);
    HL.topic.turns = { 'turn-old': oldTurn };
    emit('turn.started', { turn: live });
    emit('turn.stream', { topicId: 'here', messageId: 'first', turnId: 'turn-new', index: 2, part: nextParts[0] });
    emit('turn.stream', { topicId: 'here', messageId: 'first', turnId: 'turn-new', index: 2, offset: 7, delta: ' work' });
    emit('turn.stream', { topicId: 'here', messageId: 'first', turnId: 'turn-new', index: 2, offset: 7, delta: ' work' });
    emit('turn.stream', { topicId: 'here', messageId: 'first', turnId: 'turn-old', index: 2, delta: ' stale' });
    emit('turn.model', { topicId: 'here', messageId: 'first', turnId: 'turn-old', model: 'stale' });
    emit('turn.ended', ended);
  `);
  assert.equal(run('HL.topic.live.first.parts[2].text'), 'resumed work');
  assert.equal(run('HL.topic.live.first.model'), undefined);
  assert.equal(run("chat().items.filter(x => x.mid === 'first').length"), 1);
  assert.equal(run("chat().items.find(x => x.mid === 'first').note"), '');
  run(String.raw`
    const output = HL.topic.live.first.parts;
    const completion = { ...oldTurn, id: 'turn-new', startedAt: 5, status: 'completed', error: null,
      trace: { parts: output.slice(2), read: [] } };
    const done = { ...oldReply, status: 'completed', terminal: undefined, turnId: completion.id, content: 'partial\n\nresumed work', parts: output };
    emit('message.changed', { message: done });
    emit('turn.ended', { turn: completion, message: done });
    emit('turn.ended', ended);
    emit('message.changed', { message: oldReply });
  `);
  assert.equal(run('HL.topic.live.first'), undefined);
  assert.equal(run('HL.topic.messages[0].turnId'), 'turn-new');
  assert.deepEqual(JSON.parse(run(`JSON.stringify(chat().traj.filter(g => g.mid === 'first').map(g => [g.id, g.items.filter(x => x.kind === 'say').map(x => x.text)]))`)), [
    ['turn-old', ['partial']], ['turn-new', ['resumed work']],
  ]);
  assert.equal(run("hlRunTurn(HL.topic, oldTurn, done).key"), 'turn-old');
  assert.equal(run("hlRunTurn(HL.topic, completion, done).go"), 'chat-here/first');
  run("A.hlRunTurnOpen({ mid: 'first', turnId: 'turn-old' })");
  assert.equal(run('chat().traj.find(g => g.cur).id'), 'turn-old');
  assert.equal(run('chat().trajDetail.none'), true);
  run("A.hlRunTurnOpen({ mid: 'first', turnId: 'turn-new' })");
  assert.equal(run('chat().traj.find(g => g.cur).id'), 'turn-new');
  assert.equal(run('chat().trajDetail.none'), true);
});

test('reconnect refreshes the settled attempt of an already loaded older reply', async () => {
  const run = consoleTrajectory();
  run(`
    S.route = 'chat';
    const before = { ...first, seq: 1, turnId: 'old', status: 'processing' };
    const recent = { ...second, seq: 60, turnId: 'unrelated', status: 'completed' };
    const page = Array.from({ length: 58 }, (_, i) => ({ id: 'recent_' + i, seq: 2 + i })).concat(recent);
    const renewed = { ...before, turnId: 'new', status: 'completed', content: 'old and added' };
    HL.topic.messages = [before, recent];
    HL.topic.before = 1;
    HL.topic.live = { first: { messageId: 'first', turnId: 'old', parts: [], startedAt: 1 } };
    hlParticipantsRead = hlDrawSoon = () => {};
    hlFetch = async (_method, path) => {
      if (path !== '/api/topics/here/state?from=1&view=floors&summary=true') throw new Error('Unexpected request: ' + path);
      return { messages: [renewed, ...page], through: 60, live: [], unread: [], turns: [{ id: 'new', replyId: 'first', endedAt: 5 }] };
    };
  `);
  await run('hlResyncTopic()');
  assert.equal(run('HL.topic.live.first'), undefined);
  assert.equal(run('HL.topic.messages[0].turnId'), 'new');
  assert.equal(run('HL.topic.messages[0].content'), 'old and added');
});

test('reconnect keeps arrivals after the snapshot, once and in sequence with missed messages', async () => {
  const { run } = messageNavigation();
  listenForTurnEvents(run);
  run(`
    hlParticipantsRead = () => {};
    const history = Array.from({ length: 53 }, (_, i) => historyMessage(i + 1, { topicId: 'top_here' }));
    const deleted = historyMessage(55, { topicId: 'top_here' });
    HL.topic = channel('top_here', history.slice(0, 51).concat(deleted));
    HL.topic.more = false;   // The earlier page was already read to the start.
    const arrival = historyMessage(56, { topicId: 'top_here' });
    HL.topic.live = { old: { messageId: 'old', turnId: 'turn_old', parts: [] } };
    let releaseSnapshot;
    hlFetch = async (_, path) => {
      if (path.endsWith('/state?from=1&view=floors&summary=true')) return new Promise(resolve => { releaseSnapshot = resolve; });
      throw new Error('Unexpected request: ' + path);
    };
    const reading = hlResyncTopic();
  `);
  run(`
    emit('message.appended', { message: history.at(-1) }); // Already in the snapshot.
    emit('message.appended', { message: arrival });       // Committed after it was read.
  `);
  assert.equal(run('HL.topic.messages.at(-1).id'), 'msg_56');
  run('releaseSnapshot({ messages: history, through: 55, live: [], unread: [], turns: [] })');
  await run('reading');
  assert.deepEqual(JSON.parse(run('JSON.stringify(HL.topic.messages.map(m => m.seq))')), [...Array.from({ length: 53 }, (_, i) => i + 1), 56]);
  assert.equal(run('HL.topic.before'), 1);
  assert.equal(run('HL.topic.more'), false);
  assert.equal(run('Object.keys(HL.topic.live).length'), 0);
});

test('a newer reconnect keeps the range start and ignores the older snapshot', async () => {
  const { run } = messageNavigation();
  listenForTurnEvents(run);
  run(`
    hlParticipantsRead = () => {};
    const history = Array.from({ length: 500 }, (_, i) => historyMessage(i + 1, { topicId: 'top_here' }));
    HL.topic = channel('top_here', history.slice(19, 119));
    const requests = [];
    let releaseFirst;
    hlFetch = async (_, path) => {
      requests.push(path);
      return new Promise(resolve => { releaseFirst = resolve; });
    };
    const firstRead = hlResyncTopic();
    emit('message.appended', { message: history[360] });
    hlFetch = async (_, path) => {
      requests.push(path);
      return { messages: history.slice(19), through: 500, live: [], unread: [], turns: [] };
    };
    const secondRead = hlResyncTopic();
  `);
  await run('secondRead');
  run("releaseFirst({ messages: [], through: 360, live: [{ messageId: 'old', turnId: 'old' }], unread: [], turns: [] })");
  await run('firstRead');
  assert.deepEqual(JSON.parse(run('JSON.stringify(requests)')), Array(2).fill('/api/topics/top_here/state?from=20&view=floors&summary=true'));
  assert.deepEqual(JSON.parse(run('JSON.stringify(HL.topic.messages.map(m => m.seq))')), Array.from({ length: 481 }, (_, i) => i + 20));
  assert.equal(run('HL.topic.before'), 20);
  assert.equal(run('HL.topic.more'), true);
  assert.equal(run('Object.keys(HL.topic.live).length'), 0);
});

test('a delayed reconnect cannot update a topic after clicking away and reopening it', async () => {
  const { run, state } = messageNavigation();
  run(`
    hlParticipantsRead = hlDrawSoon = () => {};
    const original = HL.topic;
    let releaseSnapshot;
    hlFetch = async (_, path) => {
      if (path.endsWith('/state?from=1&view=floors&summary=true')) return new Promise(resolve => { releaseSnapshot = resolve; });
      throw new Error('Unexpected request: ' + path);
    };
    const reconnect = hlResyncTopic();
    hlFetch = async (_, path) => {
      if (path.endsWith('/messages?view=floors&summary=true')) return [historyMessage(path.includes('top_other') ? 2 : 3)];
      if (path.endsWith('/state')) return { live: [], unread: [] };
      if (path.endsWith('/draft')) return { text: '' };
      return [];
    };
  `);
  await run("A.hlTopic({ id: 'top_other' })");
  assert.deepEqual(state(), ['workspace', '#chat-top_other', ['chat']]);
  await run("A.hlTopic({ id: 'top_here' })");
  assert.deepEqual(state(), ['workspace', '#chat-top_here', ['chat']]);
  run('releaseSnapshot({ messages: [historyMessage(1)], through: 1, live: [], unread: [], turns: [] })');
  await run('reconnect');
  assert.equal(run('HL.topic === original'), false);
  assert.equal(run('original.messages.length'), 0);
  assert.equal(run('JSON.stringify(HL.topic.messages.map(m => m.seq))'), '[3]');
});

test('switching host.lang re-renders historical notices, inbox, composer, and plugin views live', async () => {
  const nav = consoleNav(true);
  mountConsolePlugin(nav, 'inbox');
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/tabs.js');
  const memoryPdl = JSON.parse(readPlugin('fts-tree/console/pdl.json'));
  nav.run(`
    defineI18n('zh', { host: { system: '系统', notice: { defaultMember: { changedTo: '已切换为「{name}」。' } } } });
    defineI18n('en', { host: { system: 'System', notice: { defaultMember: { changedTo: 'Switched to "{name}".' } } } });
    PDL_SLOTS['panel.tools'] = { ...pdl.slots['panel.tools'], kids: [] };
    pdlBaseTake();
    hlPluginIndexApply([{ name: 'fts-tree', state: 'started' }, { name: 'inbox', state: 'started' }], { 'fts-tree': ${JSON.stringify({ ...memoryPdl, revision: 'fts-tree' })}, inbox: PDL_PLUGIN_FRAGS.inbox });
    globalThis.__langNotice = {
      id: 'ntc_1', from: { kind: 'system', id: 'members' }, at: Date.now(),
      text: '已切换为「Sample」。',
      i18n: { key: 'host.notice.defaultMember.changedTo', args: { name: 'Sample' } },
      open: 'memory',
    };
    hlFetch = (method, path) => Promise.resolve(path === '/api/notices' ? [globalThis.__langNotice] : []);
    fixtureTopics([{ id: 'top_1', title: 'Demo', archivedAt: null }]);
    HL.topic = { id: 'top_1', messages: [], live: {}, turns: {}, unread: [], attach: [], text: '', openFloors: new Set(), expandedRetries: new Set() };
  `);
  inboxEvent(nav, 'notices.changed');
  await flushConsolePromises();
  assert.match(nav.run("VM['plugin:inbox/drawer']().groups.find(g => g.key === 'notices').items[0].title") as string, /系统 · 已切换为「Sample」/);
  assert.equal(nav.run("REGION_TABS.panel.title('memory')"), '记忆');
  assert.match(nav.run('VM.hlComposer().placeholder') as string, /写下你想做的事/);

  nav.run("hlApplyLang('en')");
  assert.match(nav.run("VM['plugin:inbox/drawer']().groups.find(g => g.key === 'notices').items[0].title") as string, /System · Switched to "Sample"/);
  assert.equal(nav.run("VM['plugin:inbox/drawer']().groups.find(g => g.key === 'notices').title"), 'Notices');
  assert.equal(nav.run("REGION_TABS.panel.title('memory')"), 'Memory');
  assert.match(nav.run('VM.hlComposer().placeholder') as string, /Write what you want to work on/);
});

test('failed empty replies omit the no-output placeholder while keeping reason, retry, and footer in zh and en', () => {
  const nav = consoleNav(true);
  nav.run(`
    HL.members = [{ id: 'kimi', name: 'Umbra', handle: 'kimi', kind: 'agent', enabled: true }];
    fixtureTopics([{ id: 'top_1', title: 'Demo', archivedAt: null }]);
    HL.topic = {
      id: 'top_1',
      messages: [
        { id: 'msg_fail', turnId: 'turn_fail', from: { kind: 'member', id: 'kimi' }, content: '', parts: [], status: 'failed', terminal: { status: 'failed', reason: '模型不可用' }, createdAt: 1700000000000 },
        { id: 'msg_cancel', turnId: 'turn_cancel', from: { kind: 'member', id: 'kimi' }, content: '', parts: [], status: 'canceled', terminal: { status: 'canceled', reason: null }, createdAt: 1700000003000 },
        { id: 'msg_empty_ok', from: { kind: 'member', id: 'kimi' }, content: '', parts: [], status: 'completed', createdAt: 1700000006000 },
      ],
      live: {},
      turns: {
        turn_cancel: { id: 'turn_cancel', replyId: 'msg_cancel', memberId: 'kimi', startedAt: 3001, endedAt: 4000 },
        turn_fail: { id: 'turn_fail', replyId: 'msg_fail', memberId: 'kimi', model: 'kimi-code/k3.1-pro', startedAt: 1000, endedAt: 3000 },
      },
      unread: [], attach: [], text: '', openFloors: new Set(), expandedRetries: new Set(),
    };
  `);
  const readItems = () => JSON.parse(nav.run(`JSON.stringify(VM.hlStream().items.map(it => ({
    mid: it.mid, segs: it.segs, note: it.note, canRetry: it.canRetry, foot: it.foot,
  })))`) as string);

  const zhItems = readItems();
  assert.deepEqual(zhItems[0].segs, []);
  assert.equal(zhItems[0].note, '失败：模型不可用');
  assert.equal(zhItems[0].canRetry, true, 'the failed reply is eligible even after the later cancellation');
  assert.equal(zhItems[0].foot, 'kimi-code/k3.1-pro · 用时 2 秒');
  assert.deepEqual(zhItems[1].segs, []);
  assert.equal(zhItems[1].note, '已取消');
  assert.equal(zhItems[1].canRetry, true);
  assert.equal(zhItems[2].segs.length, 1);
  assert.match(zhItems[2].segs[0].status.text, /（没有输出）/);

  nav.run("hlApplyLang('en')");
  const enItems = readItems();
  assert.deepEqual(enItems[0].segs, []);
  assert.equal(enItems[0].note, 'Failed: 模型不可用');
  assert.equal(enItems[0].canRetry, true);
  assert.equal(enItems[0].foot, 'kimi-code/k3.1-pro · Took 2s');
  assert.equal(enItems[2].segs.length, 1);
  assert.match(enItems[2].segs[0].status.text, /\(no output\)/);
});

test('a queued retry shows the original reason and an active reply link until it starts', async () => {
  const run = consoleTrajectory();
  listenForTurnEvents(run);
  run(`
    S.route = 'chat';
    const failed = { ...first, topicId: 'here', seq: 1, turnId: 'turn_old', status: 'failed',
      terminal: { status: 'failed', reason: '连接中断' } };
    const blocker = { turnId: 'turn_busy', topicId: 'here', memberId: 'helper', messageId: 'busy', startedAt: 3, parts: [] };
    const queued = { topicId: 'here', memberId: 'helper', replyId: 'first', turnId: 'turn_old', waitingOnTurnId: 'turn_busy', queuedAt: 4 };
    HL.topic.messages = [failed, { ...second, seq: 2 }];
    HL.topic.live = { busy: blocker };
    HL.topic.expandedRetries = new Set();
    hlParticipantsRead = () => {};
    const row = () => VM.hlStream().items.find(x => x.mid === 'first');
    const snap = () => ({ live: [blocker], queuedRetries: [queued], unread: [], messages: HL.topic.messages, turns: [], through: 2 });
    hlFetch = async (method) => method === 'POST' ? { queued } : snap();
  `);
  assert.equal(run('row().canRetry'), true);
  assert.equal(run('row().noteTone'), 'warn');
  await run("A.hlRetry({ mid: 'first', turnId: 'turn_old' })");
  assert.equal(run('row().canRetry'), false);
  assert.equal(run('row().noteTone'), 'info');
  assert.match(run('row().note'), /连接中断.*重试已排队/);
  assert.equal(run('row().waitingOnMid'), 'busy');

  run('HL.topic.queuedRetries = {}');
  await run('hlResyncTopic()');
  assert.equal(run('row().waitingOnMid'), 'busy', 'the reconnect snapshot restores the queue');
  run("hlApplyLang('en')");
  assert.match(run('row().note'), /Failed: 连接中断.*Retry queued/);
  run(`
    let respond;
    HL.topic.queuedRetries = {};
    hlFetch = () => new Promise(resolve => { respond = resolve; });
    const pending = A.hlRetry({ mid: 'first', turnId: 'turn_old' });
    HL.topic.queuedRetries = { first: queued };
    emit('turn.started', { turn: { ...blocker, messageId: 'first', turnId: 'turn_new', seq: 1, startedAt: 5 } });
    respond({ queued });
  `);
  await run('pending');
  assert.equal(run('HL.topic.queuedRetries.first'), undefined, 'a late response cannot put a running attempt back in the queue');
  assert.equal(run('row().note'), '');
});

test('login directly from Keys mounts the command terminal even on a fresh console page', async () => {
  const nav = consoleNav(true);
  nav.run(`globalThis.render = () => {};
    const loginToasts = [];
    globalThis.__loginToasts = loginToasts;
    globalThis.toast = (text) => loginToasts.push(text);
    let saved = false, deferStatus = false, pendingStatus = null, statusCalls = 0;
    globalThis.__statusCalls = () => statusCalls;
    document.addEventListener = function (name, fn) { if (name === 'visibilitychange') globalThis.__visibilityChanged = fn; };
    const account = { id: 'account_a', name: 'Work', adapter: 'work', adapterTitle: 'Work client', method: 'login', methodName: 'Login', dir: '/profiles/work' };
    globalThis.hlFetch = async (method, path, body, signal) => {
      if (method === 'POST') return { path: '/api/terminals/fixture' };
      if (path === '/api/keys') return [account];
      if (path === '/api/keys/account_a/status') {
        statusCalls++;
        if (deferStatus) return new Promise((resolve) => { pendingStatus = { resolve, signal }; });
        return { loggedIn: saved, quota: false, canLogin: true };
      }
      if (path === '/api/keys/accounts/local' || path === '/api/keys/tiers') return [];
      return [];
    };`);
  mountConsolePlugin(nav, 'keys');
  nav.run("go('keys')");
  await nav.run("A['plugin:keys/readQuotaAccounts']()");
  await nav.run("A['plugin:keys/hlAccountLogin']({ id: 'account_a' })");
  assert.equal(nav.run('S.dialog.commandTerminal.path'), '/api/terminals/fixture');
  assert.equal(nav.run('S.dialog.layout'), 'viewport');
  assert.match(nav.run('S.dialog.text') as string, /profiles\/work/);
  assert.equal(nav.run('S.dialog.body.id'), 'ws.terminal');
  await nav.run('S.dialog.commandTerminal.onExit({code: 0})');
  assert.ok(nav.run('S.dialog'), 'an exit without a saved credential keeps its terminal');
  await nav.run('saved = true; S.dialog.commandTerminal.onExit({code: 1})');
  assert.ok(nav.run('S.dialog'), 'an error exit remains visible');

  await nav.run(`(async () => {
    deferStatus = true;
    const done = S.dialog.commandTerminal.onExit({ code: 0 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (!pendingStatus) throw new Error('terminal confirmation did not read status');
    if (pendingStatus.signal?.aborted) throw new Error('terminal confirmation was tied to the row queue');
    const confirmation = pendingStatus;
    pendingStatus = null;
    deferStatus = false;
    PLUG_INDEX.get('keys').ui.events['keys.login_changed']({ id: 'account_a' });
    confirmation.resolve({ loggedIn: true, quota: false, canLogin: true });
    await done;
  })()`);
  assert.equal(nav.run('S.dialog'), null);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(__loginToasts)') as string), ['已登录「Work」']);

  await nav.run("A['plugin:keys/hlAccountLogin']({ id: 'account_a' })");
  assert.ok(nav.run('S.dialog.commandTerminal'));
  await new Promise((r) => setTimeout(r, 10));
  const beforeHidden = Number(nav.run('__statusCalls()'));
  await nav.run(`(async () => {
    document.visibilityState = 'hidden';
    __visibilityChanged();
    deferStatus = true;
    const done = S.dialog.commandTerminal.onExit({ code: 0 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (!pendingStatus) throw new Error('hidden terminal confirmation did not read status');
    const confirmation = pendingStatus;
    pendingStatus = null;
    deferStatus = false;
    confirmation.resolve({ loggedIn: true, quota: false, canLogin: true });
    await done;
  })()`);
  assert.equal(Number(nav.run('__statusCalls()')) - beforeHidden, 1, 'hidden completion uses one independent status read');
  assert.equal(nav.run('S.dialog'), null);
  assert.equal(JSON.parse(nav.run('JSON.stringify(__loginToasts)') as string).length, 2);
  await nav.run(`(async () => {
    document.visibilityState = 'visible';
    __visibilityChanged();
    await new Promise((resolve) => setTimeout(resolve, 10));
  })()`);
  assert.match(nav.run("VM['plugin:keys/page']().accounts[0].sub") as string, /已保存登录/);
});

test('keys page shows local defaults and managed accounts together with deduplicated quotas, expands details, and refreshes on demand', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/icons.js', 'pdl/library/identity.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js',
    'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/blocks.js', 'pdl/library/rows.js');
  nav.run(`
    Object.assign(PDL_VIEWS, pdl.views);
    Object.assign(PDL_ROWS, pdl.rows);
    HL.members = [
      { id: 'm_codex_off', name: 'Dex Backup', handle: 'codex2', kind: 'agent', adapter: 'codex', key: '', enabled: false, options: { command: 'codex' } },
      { id: 'm_codex_on', name: 'Dex', handle: 'codex', kind: 'agent', adapter: 'codex', key: '', enabled: true, options: {} },
      { id: 'm_codex_custom', name: 'Dex Work', handle: 'codex_work', kind: 'agent', adapter: 'codex', key: '', enabled: true, options: { command: '/opt/codex-work' } },
      { id: 'm_codex_env', name: 'Dex Other Login', handle: 'codex_other', kind: 'agent', adapter: 'codex', key: '', enabled: true, options: {}, env: { CODEX_HOME: '/profiles/native' } },
      { id: 'm_echo', name: 'Echo', handle: 'echo', kind: 'agent', adapter: 'echo', key: '', enabled: false, options: {} },
      { id: 'm_claude', name: 'Clay', handle: 'claude', kind: 'agent', adapter: 'claude', key: '', enabled: true, options: {} },
      { id: 'm_kimi_key', name: 'Umbra Key', handle: 'kimi_key', kind: 'agent', adapter: 'kimi', key: 'key_kimi', enabled: true, options: {} },
      { id: 'm_codex_key', name: 'Dex Key', handle: 'codex_key', kind: 'agent', adapter: 'codex', key: 'key_openai', enabled: true, options: {} },
    ];
    let codexPct = 18;
    let managedSnapshot;
    let finishColdProbe;
    const extraKeys = [];
    globalThis.__extraKeys = extraKeys;
    const requests = [];
    globalThis.__requests = requests;
    globalThis.render = () => {};
    globalThis.hlDrawSoon = () => {};
    globalThis.hlFetch = (method, path) => {
      requests.push(method + ' ' + path);
      path = path.replace(/&fresh=true$/, '');
      if (path === '/api/keys') {
        return Promise.resolve([
          { id: 'key_kimi', name: 'Kimi Coding', protocol: 'openai', endpoint: 'https://api.kimi.com/coding/v1' },
          { id: 'key_openai', name: 'Gateway', protocol: 'openai-responses', endpoint: 'https://gateway.example/v1' },
        ].concat(extraKeys));
      }
      if (path === '/api/keys/accounts/local') return Promise.resolve([
        { key: 'codex', adapter: 'codex', adapterTitle: 'Codex', icon: '/clients/codex.svg', color: '#123C34', quota: true, customCmd: '', members: ['m_codex_off', 'm_codex_on'], rep: 'm_codex_on' },
        { key: 'codex:/opt/codex-work', adapter: 'codex', adapterTitle: 'Codex', icon: '/clients/codex.svg', color: '#123C34', quota: true, customCmd: '/opt/codex-work', members: ['m_codex_custom'], rep: 'm_codex_custom' },
        { key: 'local-env:fixture', adapter: 'codex', adapterTitle: 'Codex', icon: '/clients/codex.svg', color: '#123C34', quota: true, configured: true, customCmd: '', members: ['m_codex_env'], rep: 'm_codex_env' },
        { key: 'claude', adapter: 'claude', adapterTitle: 'Claude', icon: '/clients/claude.svg', color: '#C96A4B', quota: false, customCmd: '', members: ['m_claude'], rep: 'm_claude' },
      ]);
      if (path === '/api/keys/key_kimi/status') return Promise.resolve({ quotaMember: 'm_kimi_key' });
      if (path === '/api/keys/key_openai/status') return Promise.resolve({ quotaMember: 'm_codex_key' });
      if (path === '/api/keys/account_w/status') return Promise.resolve({ loggedIn: true, quota: false, canLogin: true });
      if (path === '/api/keys/account_c/status') return Promise.resolve({ loggedIn: true, quota: true, canLogin: true });
      if (path === '/api/keys/tiers') return Promise.resolve({ account_good: 'Pro' });
      if (path === '/api/adapters') {
        return Promise.resolve([
          { name: 'codex', title: 'Codex', memberTemplate: { name: 'Dex', avatarPath: '/avatars/codex.svg' }, capabilities: { detect: true, quota: true, command: 'codex', keys: ['openai-responses'] }, detected: { installed: true, version: 'codex-cli 0.42.0' } },
          { name: 'claude', title: 'Claude', memberTemplate: { name: 'Clay', avatarPath: '/avatars/claude.svg' }, capabilities: { detect: true, quota: false, command: 'claude', keys: ['anthropic'] }, detected: { installed: true, version: '2.1.0' } },
          { name: 'kimi', title: 'Kimi', memberTemplate: { name: 'Umbra', avatarPath: '/avatars/kimi.svg' }, capabilities: { detect: true, quota: true, command: 'kimi acp', keys: ['openai'] }, detected: { installed: true, version: '2.6.3' } },
          { name: 'echo', title: 'Echo', capabilities: { detect: true, quota: false, command: '', keys: [] }, detected: { installed: true } },
        ]);
      }
      if (path === '/api/adapters/codex/quota/state?member=m_codex_on') {
        return Promise.resolve({ windows: [
          { label: '5 小时窗口', usedPercent: codexPct, resetsAt: Date.now() + 3600_000 },
          { label: '7 天窗口', usedPercent: 42, resetsAt: Date.now() + 3 * 86400_000 },
        ] });
      }
      if (path === '/api/adapters/codex/quota/state?member=m_codex_custom') {
        return Promise.resolve({ windows: [{ label: '5 小时窗口', usedPercent: 7, resetsAt: Date.now() + 1800_000 }] });
      }
      if (path === '/api/adapters/codex/quota/state?member=m_codex_env') {
        return Promise.resolve({ windows: [{ label: '5 小时窗口', usedPercent: 63 }], failure: { message: 'Codex 暂时无法读取账号额度' } });
      }
      if (path === '/api/adapters/kimi/quota/state?member=m_kimi_key') {
        return Promise.resolve({ windows: [{ label: '5 小时窗口', usedPercent: 25, resetsAt: Date.now() + 7200_000 }] });
      }
      if (path === '/api/adapters/codex/quota/state?member=m_codex_key') {
        return Promise.resolve({ windows: [], updatedAt: 1000 });
      }
      if (path === '/api/adapters/codex/quota/state?key=account_c') {
        return Promise.resolve(managedSnapshot || { windows: [], refreshing: false });
      }
      if (path === '/api/adapters/codex/quota?key=account_c') {
        return new Promise((resolve) => {
          finishColdProbe = () => {
            managedSnapshot = { windows: [{ label: '5h', usedPercent: 31 }], updatedAt: 1000, refreshing: false };
            resolve(managedSnapshot.windows);
          };
        });
      }
      return Promise.reject(new Error('unexpected ' + path));
    };
    globalThis.__bumpCodex = () => { codexPct = 33; };
    globalThis.__finishColdProbe = () => finishColdProbe?.();
  `);

  mountConsolePlugin(nav, 'keys');
  nav.run("go('keys')");
  await nav.run("A['plugin:keys/readQuotaAccounts']()");
  await new Promise((r) => setTimeout(r, 10));

  const vm = JSON.parse(nav.run("JSON.stringify(VM['plugin:keys/page']())") as string);
  assert.deepEqual(vm.accounts.map((s: any) => s.key), ['codex', 'codex:/opt/codex-work', 'local-env:fixture', 'claude']);
  assert.equal(vm.accounts[0].title, 'Codex');
  assert.match(vm.accounts[0].sub, /本机默认 · Dex Backup、Dex 在用/);
  assert.equal(vm.accounts[0].supportsQuota, true);
  assert.equal(vm.accounts[0].quota.id, 'm_codex_on');
  assert.deepEqual(vm.accounts[0].quota.rings.map((r: any) => r.num), [18, 42]);
  assert.equal(vm.accounts[0].quotaNote, '');
  assert.equal(vm.accounts[1].quota.id, 'm_codex_custom');
  assert.deepEqual(vm.accounts[1].quota.rings.map((r: any) => r.num), [7]);
  assert.match(vm.accounts[2].sub, /成员配置 · Dex Other Login 在用/);
  assert.deepEqual(vm.accounts[2].quota.rings.map((r: any) => r.num), [63]);
  assert.equal(vm.accounts[2].quotaNote, '', 'a quota read failure stays on the ring instead of an inline note');
  assert.match(vm.accounts[2].quota.rings[0].tip, /Codex 暂时无法读取账号额度/);
  assert.equal(vm.accounts[3].title, 'Claude');
  assert.equal(vm.accounts[3].supportsQuota, false);
  assert.equal(vm.accounts[3].quota, null);
  assert.equal(vm.accounts[3].quotaNote, '未提供额度');

  // API keys: Kimi Coding key displays its quota ring; ordinary Gateway key stays clean without an empty ring
  assert.equal(vm.keys[0].name, 'Kimi Coding');
  assert.deepEqual(vm.keys[0].quota.rings.map((r: any) => r.num), [25]);
  assert.equal(vm.keys[1].name, 'Gateway');
  assert.equal(vm.keys[1].quota, null);

  // Verify Claude never triggered a quota probe
  const reqs = JSON.parse(nav.run('JSON.stringify(__requests)') as string) as string[];
  assert.equal(reqs.some((r) => r.includes('/adapters/claude/quota')), false);
  assert.equal(reqs.filter((r) => r === 'GET /api/adapters/codex/quota/state?member=m_codex_on').length, 1);
  assert.equal(reqs.includes('GET /api/adapters/codex/quota?member=m_codex_key'), false, 'a successful empty snapshot is warm');

  // Expand Codex row and verify full rendered HTML includes hlMemberQuotas, Reset detail, and no-quota note for Claude
  nav.run("S.folds[FOLD_ROW + 'hl-accounts'] = 'codex'");
  const htmlZh = nav.run("pdlView('page.keys')") as string;
  assert.match(htmlZh, /客户端账号/);
  assert.doesNotMatch(htmlZh, /客户端订阅/);
  assert.match(htmlZh, /API 密钥/);
  assert.doesNotMatch(htmlZh, /data-member-quota|data-quota-member/);
  assert.match(htmlZh, /重置:/);
  assert.match(htmlZh, /未提供额度/);
  assert.match(htmlZh, /data-act="plugin:keys\/hlKeyQuotaRefresh" data-key="codex"[^>]*aria-label="刷新额度"/);
  assert.match(htmlZh, /data-act="plugin:keys\/hlKeyQuotaRefresh" data-key="key_kimi"[^>]*aria-label="刷新额度"/);
  assert.doesNotMatch(htmlZh, /data-act="plugin:keys\/hlKeyQuotaRefresh" data-key="claude"/);
  assert.doesNotMatch(htmlZh, /data-act="plugin:keys\/hlKeyQuotaRefresh" data-key="key_openai"/);
  assert.match(htmlZh, /data-act="plugin:keys\/hlKeyTry" data-id="key_kimi"[^>]*><svg[^>]*data-i="bolt"/);

  // Per-row refresh requests a background probe only for the requested target, marks that row busy, and updates its rings
  nav.run('__bumpCodex()');
  const beforeRowRefresh = JSON.parse(nav.run('JSON.stringify(__requests)') as string).length;
  await nav.run("A['plugin:keys/hlKeyQuotaRefresh']({ key: 'codex' })");
  const afterRowRefresh = (JSON.parse(nav.run('JSON.stringify(__requests)') as string) as string[]).slice(beforeRowRefresh);
  assert.deepEqual(afterRowRefresh, ['GET /api/adapters/codex/quota/state?member=m_codex_on&fresh=true']);
  const refreshed = JSON.parse(nav.run("JSON.stringify(VM['plugin:keys/page']())") as string);
  assert.deepEqual(refreshed.accounts[0].quota.rings.map((r: any) => r.num), [33, 42]);
  const beforeConfigured = JSON.parse(nav.run('JSON.stringify(__requests)') as string).length;
  await nav.run("A['plugin:keys/hlKeyQuotaRefresh']({ key: 'local-env:fixture' })");
  assert.deepEqual(JSON.parse(nav.run(`JSON.stringify(__requests.slice(${beforeConfigured}))`) as string),
    ['GET /api/adapters/codex/quota/state?member=m_codex_env&fresh=true']);

  // API key row refresh targets only that key's quota representative
  const beforeKeyRefresh = JSON.parse(nav.run('JSON.stringify(__requests)') as string).length;
  await nav.run("A['plugin:keys/hlKeyQuotaRefresh']({ key: 'key_kimi' })");
  const afterKeyRefresh = (JSON.parse(nav.run('JSON.stringify(__requests)') as string) as string[]).slice(beforeKeyRefresh);
  assert.deepEqual(afterKeyRefresh, ['GET /api/adapters/kimi/quota/state?member=m_kimi_key&fresh=true']);

  // Verify English i18n rendering and managed account per-row refresh + busy state
  nav.run("hlApplyLang('en')");
  const htmlEn = nav.run("pdlView('page.keys')") as string;
  assert.match(htmlEn, /Client accounts/i);
  assert.doesNotMatch(htmlEn, /Client subscriptions/);
  assert.match(htmlEn, /API keys/);
  assert.match(htmlEn, /No quota data/);
  assert.match(htmlEn, /data-act="plugin:keys\/hlKeyQuotaRefresh" data-key="codex"[^>]*aria-label="Refresh quota"/);
  nav.run(`__extraKeys.push(
      { id: 'account_w', name: 'Work', adapter: 'claude', adapterTitle: 'Claude', method: 'login', methodName: '浏览器登录', dir: '/profiles/work', icon: '/clients/claude.svg', color: '#C96A4B' },
      { id: 'account_c', name: 'Codex Work', adapter: 'codex', adapterTitle: 'Codex', method: 'login', methodName: '浏览器登录', dir: '/profiles/codex-work', icon: '/clients/codex.svg', color: '#123C34' }
    );
    S.folds[FOLD_ROW + 'hl-accounts'] = 'account_w';`);
  await nav.run("A['plugin:keys/readQuotaAccounts']()");
  await new Promise((r) => setTimeout(r, 10));
  const together = nav.run("pdlView('page.keys')") as string;
  assert.match(together, /Work/);
  assert.match(together, /Local default/);
  assert.match(together, /\/profiles\/work/);
  assert.doesNotMatch(together, /data-act="plugin:keys\/hlKeyQuotaRefresh" data-key="account_w"/);
  assert.match(together, /data-act="plugin:keys\/hlKeyQuotaRefresh" data-key="account_c"/);
  assert.match(together, /data-act="plugin:keys\/hlKeyQuotaRefresh" data-key="account_c"[^>]*aria-busy="true"/);
  assert.equal(nav.run("__requests.filter(path => path === 'GET /api/adapters/codex/quota?key=account_c').length"), 1);
  nav.run('__finishColdProbe()');
  await new Promise((r) => setTimeout(r, 10));
  const warmed = JSON.parse(nav.run("JSON.stringify(VM['plugin:keys/page']().accounts.find(a => a.key === 'account_c'))") as string);
  assert.deepEqual(warmed.quota.rings.map((r: any) => r.num), [31]);
  nav.run(`
    let releaseManaged;
    const prevFetch = globalThis.hlFetch;
    globalThis.hlFetch = (method, path) => {
      if (path === '/api/adapters/codex/quota/state?key=account_c&fresh=true') {
        __requests.push(method + ' ' + path);
        return new Promise((resolve) => { releaseManaged = () => resolve({ windows: [{ label: '5h', usedPercent: 55 }] }); });
      }
      return prevFetch(method, path);
    };
    globalThis.__releaseManaged = () => releaseManaged && releaseManaged();
    globalThis.__managedRefresh = A['plugin:keys/hlKeyQuotaRefresh']({ key: 'account_c' });
  `);
  const busyHtml = nav.run("pdlView('page.keys')") as string;
  assert.match(busyHtml, /data-act="plugin:keys\/hlKeyQuotaRefresh" data-key="account_c"[^>]*aria-busy="true"/);
  assert.doesNotMatch(busyHtml, /data-act="plugin:keys\/hlKeyQuotaRefresh" data-key="codex"[^>]*aria-busy="true"/);
  await nav.run('(__releaseManaged(), __managedRefresh)');
  const doneManaged = JSON.parse(nav.run("JSON.stringify(VM['plugin:keys/page']())") as string);
  const managedAccount = doneManaged.accounts.find((a: any) => a.key === 'account_c');
  assert.equal(managedAccount.quotaRefreshing, false);
  assert.deepEqual(managedAccount.quota.rings.map((r: any) => r.num), [55]);
  assert.deepEqual(JSON.parse(nav.run("JSON.stringify(PDL_VIEWS['keys.credentials'].blocks.map(b=>(b.actions||[]).map(a=>a.act)))") as string),
    [[], [], ['plugin:keys/hlAccountAdd'], ['plugin:keys/hlKeyEdit']]);
  const quotaHtml = nav.run("pdlViewOf('keys.credentials', VM['plugin:keys/quotas']())") as string;
  assert.match(quotaHtml, /Client accounts/);
  assert.match(quotaHtml, /data-act="plugin:keys\/hlKeyQuotaRefresh" data-key="account_c"/);
  assert.match(quotaHtml, /data-act="plugin:keys\/hlKeyQuotaRefresh" data-key="key_kimi"/);
  assert.doesNotMatch(quotaHtml, /data-act="hl(?:AccountAdd|AccountLogout|KeyEdit|KeyTry|KeyRemove)"/);
});

test('keys page switches add-account dialog between terminal login and subscription token modes and renders token row actions', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/icons.js', 'pdl/library/identity.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js',
    'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/blocks.js', 'pdl/library/rows.js');
  nav.run(`
    Object.assign(PDL_VIEWS, pdl.views);
    Object.assign(PDL_ROWS, pdl.rows);
    S.route = 'keys';
    HL.members = [];
    globalThis.__posts = [];
    globalThis.__toasts = [];
    globalThis.toast = (msg) => __toasts.push(msg);
    globalThis.render = () => {};
    globalThis.hlDrawSoon = () => {};
    globalThis.dlgSync = () => {};
    globalThis.webLocalConsole = () => true;
    const fieldValues = {};
    globalThis.__setField = (id, v) => { fieldValues[id] = v; };
    globalThis.val = (id) => fieldValues[id] ?? dlgFieldById(id)?.value ?? '';
    const tokenInfo = { label: '长效订阅 Token（claude setup-token）', placeholder: 'sk-ant-oat01-…', help: 'help' };
    const storedKeys = [
      { id: 'account_tok_on', name: 'Claude Sub 1', adapter: 'claude', adapterTitle: 'Claude Code', method: 'token', methodName: tokenInfo.label, dir: '/tmp/a1', icon: '/clients/claude.svg', color: '#C96A4B' },
      { id: 'account_tok_off', name: 'Claude Sub 2', adapter: 'claude', adapterTitle: 'Claude Code', method: 'token', methodName: tokenInfo.label, dir: '/tmp/a2', icon: '/clients/claude.svg', color: '#C96A4B' },
    ];
    const statusRows = {
      account_tok_on: { loggedIn: true, quota: false, canLogin: false, token: tokenInfo },
      account_tok_off: { loggedIn: false, quota: false, canLogin: false, token: tokenInfo },
    };
    globalThis.hlFetch = (method, path, body) => {
      if (method === 'POST') __posts.push({ path, body });
      if (path === '/api/keys') return Promise.resolve(storedKeys.slice());
      if (path.endsWith('/status') && statusRows[path.split('/')[3]]) return Promise.resolve({ ...statusRows[path.split('/')[3]] });
      if (path === '/api/keys/account_new1/status') return Promise.resolve({ loggedIn: true, quota: false, canLogin: false, token: tokenInfo });
      if (path === '/api/keys/accounts/local') return Promise.resolve([]);
      if (path === '/api/keys/tiers') return Promise.resolve({});
      if (path === '/api/keys/accounts/clients') return Promise.resolve([
        { name: 'codex', title: 'Codex', methods: [{ id: 'login', name: '浏览器登录' }] },
        { name: 'claude', title: 'Claude Code', methods: [{ id: 'login', name: '浏览器登录' }, { id: 'token', name: '长效订阅 Token（claude setup-token）', token: tokenInfo }] },
      ]);
      if (path === '/api/keys/accounts/draft') return Promise.resolve({ id: 'account_new1', dir: '/tmp/account_new1' });
      if (path === '/api/keys/accounts') {
        const created = { id: body.id, name: body.name, adapter: body.adapter, adapterTitle: 'Claude Code', method: body.method, methodName: tokenInfo.label, dir: body.dir, icon: '/clients/claude.svg', color: '#C96A4B' };
        storedKeys.push(created);
        return Promise.resolve(created);
      }
      if (path === '/api/keys/account_tok_off/token') {
        statusRows.account_tok_off.loggedIn = true;
        return Promise.resolve({});
      }
      return Promise.reject(new Error('unexpected ' + method + ' ' + path));
    };
  `);
  mountConsolePlugin(nav, 'keys');
  nav.run("go('keys')");
  await nav.run("A['plugin:keys/readQuotaAccounts']()");
  await new Promise((r) => setTimeout(r, 10));
  const vm = JSON.parse(nav.run("JSON.stringify(VM['plugin:keys/page']())") as string);
  assert.equal(vm.accounts[0].login, false);
  assert.equal(vm.accounts[0].updateToken, true);
  assert.equal(vm.accounts[0].clearToken, true);
  assert.equal(vm.accounts[0].logout, false);
  assert.equal(vm.accounts[1].setToken, true);
  assert.equal(vm.accounts[1].clearToken, false);

  await nav.run("A['plugin:keys/hlAccountAdd']()");
  // Default first client is Codex (one method) -> no method field, button is 登录, name follows the choice
  assert.equal(nav.run('!!dlgFieldById("hl-account-method")'), false);
  assert.equal(nav.run('S.dialog.ok'), '登录');
  assert.equal(nav.run('dlgFieldById("hl-account-name").value'), 'Codex · 浏览器登录');

  // Switch client to Claude -> method field appears and the default name follows; switching method updates it too
  nav.run("CHANGES['plugin:keys/hlAccountAddClient']({ target: { value: 'claude' } })");
  assert.equal(nav.run('!!dlgFieldById("hl-account-method")'), true);
  assert.equal(nav.run('!!dlgFieldById("hl-account-token")'), false);
  assert.equal(nav.run('dlgFieldById("hl-account-name").value'), 'Claude Code · 浏览器登录');
  nav.run("CHANGES['plugin:keys/hlAccountAddMethod']({ target: { value: 'token' } })");
  assert.equal(nav.run('!!dlgFieldById("hl-account-token")'), true);
  assert.equal(nav.run('S.dialog.ok'), '保存');
  assert.equal(nav.run('dlgFieldById("hl-account-name").value'), 'Claude Code · 长效订阅 Token（claude setup-token）');

  // Submit token account -> posts method=token + token even after dialogSubmit clears S.dialog, and does NOT call /login terminal endpoint
  nav.run('__setField("hl-account-name", "Claude New"); __setField("hl-account-client", "claude"); __setField("hl-account-token", "sk-ant-oat01-ui"); __setField("hl-account-dir", "/tmp/account_new1");');
  await nav.run('(() => { const on = S.dialog.on; S.dialog = null; return on(); })()');
  const posts = JSON.parse(nav.run('JSON.stringify(__posts)') as string);
  const createdPost = posts.find((p: any) => p.path === '/api/keys/accounts');
  assert.deepEqual(createdPost.body, { id: 'account_new1', name: 'Claude New', adapter: 'claude', dir: '/tmp/account_new1', method: 'token', token: 'sk-ant-oat01-ui' });
  assert.equal(posts.some((p: any) => p.path.endsWith('/login')), false);

  // Set token on cleared token account via hlAccountToken
  nav.run("A['plugin:keys/hlAccountToken']({ id: 'account_tok_off' }); __setField('hl-account-token', 'sk-ant-oat01-refill');");
  await nav.run('(() => { const on = S.dialog.on; S.dialog = null; return on(); })()');
  const postsAfter = JSON.parse(nav.run('JSON.stringify(__posts)') as string);
  assert.deepEqual(postsAfter.find((p: any) => p.path === '/api/keys/account_tok_off/token').body, { token: 'sk-ant-oat01-refill' });

  for (const [id, dir] of [['account_tok_on', '/tmp/a1'], ['account_tok_off', '/tmp/a2']]) {
    const text = nav.run(`A['plugin:keys/hlKeyRemove']({ id: "${id}" }); S.dialog.text`) as string;
    assert.ok(text.includes(dir));
    assert.match(text, /整个目录.*登录凭据.*本地数据/);
  }
});

test('keys page keeps static rows independent of aggregate adapters and scopes slow or failed statuses to their rows', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/icons.js', 'pdl/library/identity.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js',
    'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/blocks.js', 'pdl/library/rows.js');
  nav.run(`
    Object.assign(PDL_VIEWS, pdl.views);
    Object.assign(PDL_ROWS, pdl.rows);
    S.route = 'keys';
    HL.members = [
      { id: 'm_qiniu', name: 'Qiniu', handle: 'qiniu', kind: 'agent', adapter: 'qiniu', key: 'key_qiniu', enabled: true, options: {} },
      { id: 'm_good', name: 'Bound', handle: 'bound', kind: 'agent', adapter: 'codex', key: 'account_good', enabled: false, options: {} },
    ];
    globalThis.__toasts = [];
    globalThis.toast = (text) => __toasts.push(text);
    globalThis.render = () => {};
    globalThis.hlDrawSoon = () => {};
    globalThis.webLocalConsole = () => true;
    globalThis.__requests = [];
    let releaseGood, goodReleased = false;
    globalThis.__releaseGood = () => { goodReleased = true; releaseGood && releaseGood(); };
    const keys = [
      { id: 'account_good', name: 'Healthy', adapter: 'codex', adapterTitle: 'Codex', method: 'login', methodName: '浏览器登录', dir: '/tmp/good', icon: '/clients/codex.svg', color: '#123C34', tier: 'Pro' },
      { id: 'account_bad', name: 'Broken', adapter: 'broken', adapterTitle: 'Broken client', method: 'login', methodName: '登录', dir: '/tmp/bad' },
      { id: 'key_qiniu', name: 'Qiniu key', protocol: 'openai' },
    ];
    globalThis.hlFetch = (method, path) => {
      __requests.push(method + ' ' + path);
      if (path === '/api/adapters') return Promise.reject(new Error('aggregate unavailable'));
      if (path === '/api/keys') return Promise.resolve(keys.slice());
      if (path === '/api/keys/accounts/local') return Promise.resolve([]);
      if (path === '/api/keys/tiers') return Promise.resolve({ account_good: 'Pro' });
      if (path === '/api/keys/account_good/status') {
        if (goodReleased) return Promise.resolve({ loggedIn: true, quota: true, canLogin: true });
        return new Promise((resolve) => { releaseGood = () => resolve({ loggedIn: true, quota: true, canLogin: true }); });
      }
      if (path === '/api/keys/account_bad/status') return Promise.reject(new Error('bad probe'));
      if (path === '/api/keys/key_qiniu/status') return Promise.resolve({ quotaMember: 'm_qiniu' });
      if (path === '/api/keys/key_qiniu/models') return Promise.reject(new Error('try failed'));
      if (method === 'DELETE' && path === '/api/keys/account_bad') return Promise.reject(new Error('directory deletion blocked'));
      if (method === 'DELETE' && path === '/api/keys/account_good') {
        const at = keys.findIndex((k) => k.id === 'account_good');
        if (at >= 0) keys.splice(at, 1);
        return Promise.resolve({ warning: '客户端注销未成功，已直接清理本地目录与登记' });
      }
      if (method === 'POST' && path === '/api/keys/account_good/logout') {
        return Promise.resolve({ loggedIn: false, warning: '客户端注销未成功，已直接清理本地凭据文件' });
      }
      if (path === '/api/keys/accounts/clients') return Promise.resolve([{ name: 'codex', title: 'Codex', methods: [{ id: 'login', name: '浏览器登录' }] }]);
      if (path === '/api/keys/accounts/draft') return Promise.resolve({ id: 'account_new', dir: '/tmp/account_new' });
      if (path === '/api/adapters/qiniu/quota/state?member=m_qiniu') return Promise.resolve({ windows: [] });
      return Promise.reject(new Error('unexpected ' + method + ' ' + path));
    };
  `);
  mountConsolePlugin(nav, 'keys');
  nav.run("go('keys')");
  await nav.run("A['plugin:keys/readQuotaAccounts']()");
  await new Promise((r) => setTimeout(r, 10));

  const early = JSON.parse(nav.run("JSON.stringify(VM['plugin:keys/page']())") as string);
  assert.deepEqual(early.accounts.map((row: any) => row.key), ['account_good', 'account_bad']);
  assert.equal(early.keys[0].id, 'key_qiniu');
  assert.match(early.accounts[0].sub, /正在检查登录状态/);
  assert.equal(early.accounts[0].quotaNote, '');
  assert.equal(early.accounts[1].quotaNote, '这一行暂不可用：bad probe');
  assert.equal(early.keys[0].quotaNote, '');
  assert.equal(JSON.parse(nav.run('JSON.stringify(__requests)') as string).some((r: string) => r === 'GET /api/adapters'), false);

  await nav.run('__releaseGood()');
  await new Promise((r) => setTimeout(r, 10));
  const ready = JSON.parse(nav.run("JSON.stringify(VM['plugin:keys/page']())") as string);
  assert.match(ready.accounts[0].sub, /已保存登录/);
  assert.equal(ready.accounts[0].login, false);
  assert.equal(ready.accounts[0].remove, true, 'managed accounts keep the delete button even when members reference them');
  assert.equal(ready.accounts[1].quotaNote, '这一行暂不可用：bad probe');
  assert.match(ready.accounts[0].sub, /Pro/);
  nav.run(`PLUG_INDEX.get('keys').ui.events['keys.tiers_changed']({ key: 'account_good', tier: '' })`);
  const clearedTier = JSON.parse(nav.run("JSON.stringify(VM['plugin:keys/page']())") as string);
  assert.doesNotMatch(clearedTier.accounts[0].sub, /Pro/);

  await nav.run("A['plugin:keys/hlAccountAdd']()");
  assert.equal(nav.run('S.dialog.accountAdd.clients.length'), 1);
  assert.equal(nav.run('S.dialog.accountAdd.clients[0].name'), 'codex');
  nav.run('S.dialog = null');

  await nav.run("A['plugin:keys/hlKeyTry']({ id: 'key_qiniu' })");
  const afterTry = JSON.parse(nav.run("JSON.stringify(VM['plugin:keys/page']())") as string);
  assert.equal(afterTry.keys[0].quotaNote, 'try failed');
  assert.equal(afterTry.accounts[1].quotaNote, '这一行暂不可用：bad probe');

  nav.run("A['plugin:keys/hlKeyRemove']({ id: 'account_bad' })");
  await nav.run('S.dialog.on()');
  const afterRemove = JSON.parse(nav.run("JSON.stringify(VM['plugin:keys/page']())") as string);
  assert.equal(afterRemove.accounts[1].quotaNote, 'directory deletion blocked');
  assert.match(afterRemove.accounts[0].sub, /已保存登录/);
  assert.equal(afterRemove.keys[0].quotaNote, 'try failed');

  // Deleting a referenced managed account warns which members use it and surfaces a non-blocking logout warning toast.
  nav.run("A['plugin:keys/hlAccountLogout']({ id: 'account_good' })");
  await nav.run('S.dialog.on()');
  nav.run("A['plugin:keys/hlKeyRemove']({ id: 'account_good' })");
  assert.equal(nav.run('S.dialog.danger'), true);
  assert.match(nav.run('S.dialog.text') as string, /Bound/);
  assert.match(nav.run('S.dialog.text') as string, /仍在引用/);
  await nav.run('S.dialog.on()');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(__toasts)') as string), [
    '客户端注销未成功，已直接清理本地凭据文件',
    '客户端注销未成功，已直接清理本地目录与登记',
  ]);
  const afterGoodDelete = JSON.parse(nav.run("JSON.stringify(VM['plugin:keys/page']())") as string);
  assert.deepEqual(afterGoodDelete.accounts.map((row: any) => row.key), ['account_bad']);

  const gated = JSON.parse(nav.run(`(() => {
    const normal = VM['plugin:keys/page']();
    const loading = pdlViewOf('keys.credentials', { ...normal, keysLoading: true, keysError: '' });
    const failed = pdlViewOf('keys.credentials', { ...normal, keysLoading: false, keysError: 'list failed' });
    const opsLoading = pdlViewOf('ops.quotas', { ...VM['plugin:keys/quotas'](), keysLoading: true, keysError: '' });
    const opsFailed = pdlViewOf('ops.quotas', { ...VM['plugin:keys/quotas'](), keysLoading: false, keysError: 'list failed' });
    const normalHtml = pdlViewOf('keys.credentials', normal);
    return JSON.stringify({ loading, failed, opsLoading, opsFailed, normalHtml });
  })()`) as string);
  for (const html of [gated.loading, gated.opsLoading]) {
    assert.equal((html.match(/正在读取账号/g) || []).length, 1);
    assert.doesNotMatch(html, /list failed|重新读取/);
    assert.doesNotMatch(html, /客户端账号|API 密钥/);
  }
  for (const html of [gated.failed, gated.opsFailed]) {
    assert.equal((html.match(/list failed/g) || []).length, 1);
    assert.equal((html.match(/重新读取/g) || []).length, 1);
    assert.doesNotMatch(html, /客户端账号|API 密钥/);
  }
  assert.match(gated.normalHtml, /客户端账号/);
  assert.match(gated.normalHtml, /API 密钥/);
});

test('ops quotas uses the credential list and keeps editable subscription notes', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js',
    'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/blocks.js', 'pdl/library/rows.js');
  nav.run(`
    Object.assign(PDL_VIEWS, pdl.views);
    Object.assign(PDL_ROWS, pdl.rows);
    S.route = 'ops';
    HL.members = [];
    HLP.adapters = undefined;
    globalThis.render = () => {};
    globalThis.toast = () => {};
    globalThis.hlDrawSoon = () => {};
    globalThis.dlgSync = () => {};
    globalThis.webLocalConsole = () => true;
    globalThis.__posts = [];
    const fieldValues = {};
    globalThis.__setField = (id, v) => { fieldValues[id] = v; };
    globalThis.val = (id) => fieldValues[id] ?? '';
    document.querySelectorAll = (selector) =>
      selector.includes('keys-quota-panel') ? [{ getClientRects: () => [{}] }] : [];
    globalThis.hlFetch = (method, path, body) => {
      if (method === 'POST') __posts.push({ path, body });
      if (path === '/api/keys') return Promise.resolve([]);
      if (path === '/api/keys/accounts/local') return Promise.resolve([]);
      if (path === '/api/keys/tiers') return Promise.resolve(method === 'POST' ? { key: body.key, tier: body.tier } : { codex: '5x' });
      return Promise.reject(new Error('unexpected ' + method + ' ' + path));
    };
  `);
  mountConsolePlugin(nav, 'keys');
  await nav.run("(PLUG_INDEX.get('keys').ui.update(), new Promise(resolve => setTimeout(resolve, 5)))");
  const quotaHtml = nav.run("pdlViewOf('ops.quotas', VM['plugin:keys/quotas']())") as string;
  assert.match(quotaHtml, /客户端账号/);
  assert.match(quotaHtml, /还没有客户端账号/);
  assert.doesNotMatch(quotaHtml, /额度消耗速度|立即采样/);
  assert.match(quotaHtml, /class="group lr-list vw-scroll scroll"/, 'quota panel with only accounts lets the account list fill the panel');
  const keysPageHtml = nav.run("pdlViewOf('keys.credentials', VM['plugin:keys/page']())") as string;
  assert.doesNotMatch(keysPageHtml, /vw-scroll/, 'keys settings page keeps flowing with the page');
  assert.equal(nav.run("PDL_VIEWS['ops.quotaHistory']"), undefined);

  nav.run("A['plugin:keys/hlAccountTier']({ key: 'codex', title: 'Codex 本机' })");
  assert.equal(nav.run('S.dialog.fields[0].id'), 'hl-account-tier');
  assert.equal(nav.run('S.dialog.fields[0].value'), '5x');
  nav.run('__setField("hl-account-tier", "20x")');
  await nav.run('(() => { const on = S.dialog.on; S.dialog = null; return on(); })()');
  const tierPost = JSON.parse(nav.run("JSON.stringify(__posts.find((post) => post.path === '/api/keys/tiers'))") as string);
  assert.deepEqual(tierPost.body, { key: 'codex', tier: '20x' });
  nav.run("A['plugin:keys/hlAccountTier']({ key: 'codex', title: 'Codex 本机' })");
  assert.equal(nav.run('S.dialog.fields[0].value'), '20x');
  nav.run('S.dialog = null');
});

test('multi-tab main window renders tabs inside the single topic.header row with the plus button outside the scroll strip', () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/icons.js', 'pdl/library/identity.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js',
    'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/blocks.js', 'pdl/library/rows.js');
  nav.run(`
    Object.assign(PDL_VIEWS, pdl.views);
    Object.assign(PDL_ROWS, pdl.rows);
    hlFetch = async () => [];
    globalThis.render = () => {};
  `);
  mountConsolePlugin(nav, 'works');
  nav.run(`
    const topic = { id: 'top_hdr', title: 'hostlet 开发', view: null, archivedAt: null };
    fixtureTopics([topic]);
    HL.topic = { id: topic.id, text: '', messages: [], live: {}, turns: {}, unread: [], attach: [], openFloors: new Set(), expandedRetries: new Set() };
    hlMainReset(topic.id);
    ENGINE_PARTS.tabVisible = () => [];
    hlPanelApplyTopic(topic.id);
    globalThis.render = () => {};
  `);
  // Single tab: title button in chat-head, no wpv-tabs anywhere
  const singleHtml = nav.run("pdlView('topic.header')") as string;
  assert.match(singleHtml, /class="cells cells-row chat-head"/);
  assert.match(singleHtml, /hostlet 开发/);
  assert.doesNotMatch(singleHtml, /wpv-tabs/);

  // Multiple tabs: tabs render inside chat-head replacing title, with wpv-tabs-strip.scroll-x and trailing + button outside scroll-x
  nav.run("A.hlMainPick({ v: 'files' });");
  const multiHtml = nav.run("pdlView('topic.header')") as string;
  assert.match(multiHtml, /class="cells cells-row chat-head"/);
  assert.doesNotMatch(multiHtml, /pdl-title-button/);
  assert.match(multiHtml, /<div class="wpv-tabs"><div class="scroll-x wpv-tabs-strip" role="tablist"/);
  assert.match(multiHtml, /<\/div><button[^>]*data-act="hlMainMenu"/);
  assert.match(multiHtml, /hostlet 开发/);
  assert.match(multiHtml, /文件/);

  // page.topic no longer declares a second standalone tabs bar outside topic.header
  const pageTopicBlocks = nav.run("JSON.stringify(pdl.views['page.topic'].blocks.map(b => b.type))") as string;
  assert.equal(JSON.parse(pageTopicBlocks).includes('tabs'), false);
});

test('a chat address with ?job= jumps to the chat message and opens the execution panel on that job via background plugin', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/rows.js', 'pdl/library/tabs.js');
  mountConsolePlugin(nav, 'background');
  nav.run(`
    const topic = { id: 'top_job', title: 'Job Topic', messages: [], live: {}, turns: {}, unread: [] };
    fixtureTopics([topic]);
    HL.topic = topic;
    S.route = 'chat';
    HU.runSessionKey = 'session:old';
    HU.runSessionTopic = topic.id;
    globalThis.calls = [];
    globalThis.scrolled = false;
    globalThis.classes = new Set();
    globalThis.document = {
      querySelector(sel) {
        globalThis.calls.push(['query', sel]);
        return {
          scrollIntoView() { globalThis.scrolled = true; },
          classList: { remove(c) { globalThis.classes.delete(c); }, add(c) { globalThis.classes.add(c); } },
          offsetWidth: 1,
        };
      },
    };
    globalThis.hlWorkbenchSourceRegion = (view) => { globalThis.calls.push(['region', view]); return document; };
    globalThis.hlWorkbenchSourceItem = (region, key, id) => region.querySelector('[' + key + '="' + id + '"]');
    globalThis.hlRunShow = () => { globalThis.calls.push(['runShow']); S.panel = 'run'; NAV.st.panel = [{ f: 'run' }]; };
    hlFetch = (method, path) => {
      globalThis.calls.push(['fetch', path]);
      return Promise.resolve([{ id: 'job_42', topicId: 'top_job', status: 'running', command: 'echo ok' }]);
    };
    A.hlTopic = (d) => { globalThis.calls.push(['topic', d.id, d.mid]); d.after?.(); };
  `);
  assert.equal(nav.run("hlOpen('chat-top_job/msg_start?job=job_42', () => globalThis.calls.push(['after']))"), true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(nav.run('HU.runSessionKey'), '');
  assert.equal(nav.run('scrolled'), true);
  assert.equal(nav.run('classes.has("is-hi")'), true);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(calls)')), [
    ['topic', 'top_job', 'msg_start'],
    ['runShow'],
    ['fetch', '/api/jobs?topic=top_job&history=true&limit=21'],
    ['region', 'run'],
    ['query', '[data-row-key="job_42"]'],
    ['after'],
  ]);

  // Cancels cleanly when plugin is disabled mid-load, and opening ?job= without background still opens the topic without throwing
  nav.run(`
    globalThis.calls = [];
    globalThis.scrolled = false;
    const pending = Promise.withResolvers();
    hlFetch = () => pending.promise;
    hlOpen('chat-top_job?job=job_99', () => globalThis.calls.push(['late-after']));
    hlPluginRemove('background');
    pending.resolve([{ id: 'job_99', topicId: 'top_job', status: 'completed', command: 'late' }]);
  `);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(nav.run('scrolled'), false, 'disabling background mid-load cancels row highlight');
  assert.equal(JSON.parse(nav.run('JSON.stringify(calls)')).some((c: string[]) => c[0] === 'late-after'), false);

  nav.run(`globalThis.calls = [];`);
  assert.equal(nav.run("hlOpen('chat-top_job?job=job_42', () => globalThis.calls.push(['opened-anyway']))"), true);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(calls)')), [
    ['topic', 'top_job', null],
    ['opened-anyway'],
  ]);
});

test('segmented switchers render unified .seg controls including legacy variant:tabs declarations', () => {
  const capsSeg = pdl.views['dlg.hlTopicSet'].blocks[0].items[0];
  assert.equal(capsSeg.type, 'seg');
  assert.equal(capsSeg.variant, undefined);
  const signalsPdl = JSON.parse(readPlugin('signals/console/pdl.json'));
  const signalsSeg = signalsPdl.views['signals.inbox'].blocks[0].items[0];
  assert.equal(signalsSeg.type, 'seg');
  assert.equal(signalsSeg.variant, undefined);

  const nav = consoleNav();
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/registry.js', 'pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/blocks.js');
  const legacyHtml = nav.run(`pvControl(
    { type: 'seg', variant: 'tabs', value: '$.tab', from: '$.tabs', act: 'plugSet', args: { k: 'tab' } },
    {},
    { tab: 'board', tabs: [{ v: 'board', label: '看板', count: 5 }, { v: 'repos', label: '仓库', count: 2 }] }
  )`) as string;
  assert.match(legacyHtml, /^<div class="seg" role="group">/);
  assert.doesNotMatch(legacyHtml, /ctabs|class="chip/);
  assert.match(legacyHtml, /data-v="board"[^>]*>看板<span class="c num">5<\/span><\/button>/);
  assert.match(legacyHtml, /aria-pressed="true"[^>]*data-v="board"/);
  assert.match(legacyHtml, /aria-pressed="false"[^>]*data-v="repos"/);

  const ops = JSON.parse(readPlugin('ops/console/pdl.json'));
  assert.equal(nav.run('PDL_SCHEMA.seg.label'), 1);
  nav.run(`I18N.ops = ${JSON.stringify(ops.i18n)}; S.lang = 'en'`);
  const opsBar = nav.run(`pvBlocks([${JSON.stringify(ops.views['ops.contents'].blocks[0])}], {}, { tab: 'quota' })`) as string;
  assert.match(opsBar, /class="seg" role="group" aria-label="Operations"/);
  assert.match(opsBar, /aria-pressed="true"[^>]*data-v="quota">Quotas<\/button>/);
  assert.equal((opsBar.match(/aria-pressed="false"/g) ?? []).length, 2);
  assert.equal(nav.run('LIB_PARTS.chips.of'), '.chips');
  assert.doesNotMatch(read('pdl/library/buttons.js'), /ctabs/);
  assert.doesNotMatch(read('pdl/library/css/composer-top.css'), /\.ctabs/);
});

test('scrollable graphs pan both axes on a mouse drag and leave node clicks and touch to the browser', () => {
  const listeners = new Map<string, (event: object) => void>();
  const document = { addEventListener: (type: string, handle: (event: object) => void) => listeners.set(type, handle) };
  new Script(read('pdl/library/charts.js')).runInContext(createContext({ document, PDL_COMPONENTS: {} }));
  const classes = new Set<string>(), captured: number[] = [];
  const viewport = {
    isConnected: true, scrollWidth: 900, clientWidth: 400, scrollHeight: 1000, clientHeight: 500,
    scrollLeft: 20, scrollTop: 40, setPointerCapture: (id: number) => captured.push(id),
    classList: { add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name) },
  };
  const graph = { dataset: {}, closest: (selector: string) => selector === '.g-scroll' ? viewport : null };
  const target = { closest: (selector: string) => selector === 'svg.graph' ? graph : null };
  const fire = (type: string, x: number, y: number, pointerType = 'mouse') => listeners.get(type)!({
    type, target, button: 0, buttons: 1, pointerId: 7, pointerType, clientX: x, clientY: y,
  });

  fire('pointerdown', 100, 100);
  fire('pointermove', 98, 97);
  fire('pointerup', 98, 97);
  assert.deepEqual([viewport.scrollLeft, viewport.scrollTop, captured.length], [20, 40, 0]);

  fire('pointerdown', 100, 100);
  fire('pointermove', 50, 20);
  assert.deepEqual([viewport.scrollLeft, viewport.scrollTop, captured], [70, 120, [7]]);
  assert.ok(classes.has('g-dragging'));
  fire('pointercancel', 50, 20);
  assert.equal(classes.size, 0);

  fire('pointerdown', 100, 100, 'touch');
  fire('pointermove', 50, 20, 'touch');
  assert.deepEqual([viewport.scrollLeft, viewport.scrollTop, captured], [70, 120, [7]]);
});

test('primary list views declare inner list scrolling backed by shared container height-chain rules', () => {
  const trashList = pdl.views['page.trash'].blocks.find((b: { id?: string }) => b.id === 'hl-trash');
  assert.equal(trashList?.scroll, true);
  const capsList = pdl.views['dlg.hlTopicSet'].blocks[2].blocks[0].blocks[0];
  assert.equal(capsList?.scroll, true);
  const plansPdl = JSON.parse(readPlugin('plans/console/pdl.json'));
  const plansList = plansPdl.views['hl.plans'].blocks.find((b: { id?: string }) => b.id === 'hl-plans');
  assert.equal(plansList?.scroll, true);
  const signalsPdl = JSON.parse(readPlugin('signals/console/pdl.json'));
  const sigItems = signalsPdl.views['signals.inbox'].blocks.find((b: { id?: string }) => b.id === 'signals-items');
  const sigSources = signalsPdl.views['signals.inbox'].blocks.find((b: { id?: string }) => b.id === 'signals-sources');
  assert.equal(sigItems?.scroll, true);
  assert.equal(sigSources?.scroll, true);
  assert.equal(pdl.frags.trajList[1]?.scroll, true);
  const ftsPdl = JSON.parse(readPlugin('fts-tree/console/pdl.json'));
  assert.equal(ftsPdl.views['fts.search'].blocks[0].blocks.find((b: { id?: string }) => b.id === 'hl-mem-hits')?.scroll, true);
  assert.equal(ftsPdl.views['fts.notes'].blocks[0].blocks.find((b: { id?: string }) => b.id === 'hl-mem-notes')?.scroll, true);
  assert.match(readPlugin('annotations/console/view.mjs'), /class="annotation-groups vw-scroll scroll"/);

  const blocksCss = readFileSync(new URL('../console/pdl/library/css/blocks.css', import.meta.url), 'utf8');
  assert.match(blocksCss, /@media \(min-height: 540px\)/);
  assert.match(blocksCss, /\.vw-scroll\s*\{[^}]*overscroll-behavior:\s*contain/);
  assert.match(blocksCss, /:is\(\.page, \.panel-body, \.dialog-body, \.vw-pane-scroll, \[data-key="hl-stage-view"\]\):not\(:has\(\.vw-split, \.vw-panes\)\):has\(\.vw-scroll\)/);
  assert.match(blocksCss, /:is\(\.section, \.vw-box\):has\(> \.vw-scroll\)/);
  assert.match(blocksCss, /\.vw-box:has\(\.vw-scroll\):not\(:has\(> \.vw-scroll, \.vw-split, \.vw-panes\)\)\s*\{[^}]*flex:\s*0 1 auto;[^}]*min-height:\s*0;[^}]*overflow:\s*hidden/);
  assert.match(blocksCss, /:is\(\.panel-body, \.vw-pane-scroll\):not\(:has\(\.vw-scroll, \.vw-split, \.vw-panes, \.stream-list\)\)\s+\.group\.lr-list:not\(\.vw-scroll, \[data-rows\], \.lr-tree\)\s*\{[^}]*max-height:\s*min\(52dvh,\s*460px\)[^}]*overflow-y:\s*auto[^}]*overscroll-behavior:\s*auto/);
  assert.match(blocksCss, /:is\(\.panel-body, \.vw-pane-scroll\):not\(:has\(\.vw-scroll, \.vw-split, \.vw-panes, \.stream-list\)\)\s+\.lr-more\s+\.group\.lr-list:not\(\.vw-scroll, \[data-rows\], \.lr-tree\)\s*\{[^}]*max-height:\s*none[^}]*overflow-y:\s*visible/);
  assert.match(blocksCss, /@media \(height < 540px\)\s*\{[\s\S]*:is\(\.page, \.panel-body, \.dialog-body, \.vw-pane-scroll, \[data-key="hl-stage-view"\]\):not\(:has\(\.vw-split, \.vw-panes\)\)\s+\.vw-scroll:not\(\[data-rows\], \.g-scroll, \.g-fill\)\s*\{\s*flex:\s*none;\s*overflow:\s*visible;\s*\}/);
  assert.match(blocksCss, /\.vw-scroll\.g-fill\s*\{[^}]*flex:\s*1 1 0/);
  assert.match(blocksCss, /\.panel-body:has\(\.vw-panes\)\s*\{[^}]*overflow:\s*hidden;[^}]*padding-bottom:\s*var\(--sp-m\);/);
  assert.match(blocksCss, /:not\(\.layer-covered\)\s*>\s*\.page\s+\.vw-scroll/);
  const partsCss = readFileSync(new URL('../console/pdl/library/css/parts.css', import.meta.url), 'utf8');
  assert.match(partsCss, /\[data-key="hl-stage-view"\]:has\(\.pdl-two-pane\[data-scroll="panes"\]\)/);
  assert.match(partsCss, /\.pdl-two-pane\[data-scroll="panes"\]\s*>\s*\*\s*>\s*\.g-fill\s*\{[^}]*flex:\s*1 1 0/);

  const nav = consoleNav(true);
  nav.load('pdl/library/buttons.js', 'pdl/library/charts.js');
  const html = nav.run("PDL_COMPONENTS.graph({ fill: true, label: 'Test', nodes: [{ id: 'a', x: 0, y: 0, text: 'A' }], edges: [] }, {}, {})") as string;
  assert.match(html, /class="group g-wrap g-fill vw-scroll"/);
});

test('fresh conversation welcome screen shows greeting and intro without member starter pills', () => {
  const freshBox = pdl.views['view.stream'].blocks[0].body.find((b: { when?: string }) => b.when === '$.fresh');
  assert.ok(freshBox, 'view.stream keeps the $.fresh welcome box');
  assert.equal(freshBox.blocks.length, 1);
  assert.deepEqual(freshBox.blocks[0], { type: 'head', variant: 'hero', title: '$.greet', sub: '$.intro' });
  assert.doesNotMatch(JSON.stringify(freshBox), /starters|hlMentionAdd/);

  const nav = consoleNav(true);
  nav.run(`
    HL.owner = { id: 'owner', name: 'lang' };
    HL.members = [
      { id: 'dex', name: 'Dex', handle: 'dex', enabled: true, canReceive: true, adapter: 'echo' },
      { id: 'clay', name: 'Clay', handle: 'clay', enabled: true, canReceive: true, adapter: 'echo' },
    ];
    HLP.config = { groups: [{ scope: 'settings', fields: [{ key: 'a2a.defaultMember', value: 'clay' }] }] };
    fixtureTopics([{ id: 'top_empty', title: '空主题', tags: [], archivedAt: null, defaultMember: 'clay' }]);
    HL.topic = null;
  `);

  const newChat = JSON.parse(nav.run('JSON.stringify(VM.hlStream())'));
  assert.equal(newChat.fresh, true);
  assert.equal(newChat.needMember, false);
  assert.match(newChat.greet, /lang/);
  assert.match(newChat.intro, /Clay/);
  assert.equal('starters' in newChat, false);

  nav.run("HL.topic = { id: 'top_empty', messages: [], live: {}, turns: {}, unread: [], attach: [], text: '' };");
  const emptyTopic = JSON.parse(nav.run('JSON.stringify(VM.hlStream())'));
  assert.equal(emptyTopic.fresh, true);
  assert.equal(emptyTopic.needMember, false);
  assert.match(emptyTopic.intro, /Clay/);
  assert.equal('starters' in emptyTopic, false);

  nav.run('HL.topic = null; HL.members = [];');
  const noMembers = JSON.parse(nav.run('JSON.stringify(VM.hlStream())'));
  assert.equal(noMembers.fresh, false);
  assert.equal(noMembers.needMember, true);
});

test('Markdown delegates unrecognized schemes through MD_REF.link and opens canonical res: links via selection source', async () => {
  const nav = consoleNav(true);
  const researchDoc = 'res:topic/top_research/artifacts/sample-%E6%A3%80%E7%B4%A2%E7%A4%BA%E4%BE%8B.md';
  const unencoded = 'res:topic/top_research/artifacts/sample-检索示例.md#L5';
  const ref = 'res:ref/ref_docs/guide/%E7%B4%A2%E5%BC%95.md';
  const work = 'res:work/top_other/work_123';

  nav.run(`
    HL.topics = [
      { id: 'top_here', title: '当前主题', archivedAt: null },
      { id: 'top_research', title: '检索示例', archivedAt: null },
      { id: 'top_other', title: '其他主题', archivedAt: null },
    ];
    HL.topic = { id: 'top_here', messages: [], live: {}, turns: {}, unread: [], attach: [], text: '' };
  `);

  const msgHtml = nav.run('mdHtml(' + JSON.stringify(
    `已更新主题摘要和[研究文档](${researchDoc})开头的归属说明，另有[中文原文](${unencoded})、[引用笔记](${ref})、[产物条目](${work})与 \`res:topic/<id>/summary.md\`。`
  ) + ')') as string;
  assert.match(msgHtml, /<a class="pdl-inline-link" href="#chat-top_here\?source=[^"]+" data-act="hlGo" data-a="chat-top_here\?source=[^"]+"[^>]* data-tip="artifacts\/sample-检索示例\.md">研究文档<\/a>/);
  assert.match(msgHtml, />中文原文<\/a>/);
  assert.match(msgHtml, /<a class="pdl-inline-link" href="#chat-top_here\?source=[^"]+" data-act="hlGo" data-a="chat-top_here\?source=[^"]+"[^>]* data-tip="guide\/索引\.md">引用笔记<\/a>/);
  assert.match(msgHtml, /<a class="pdl-inline-link" href="#chat-top_here\?source=[^"]+" data-act="hlGo" data-a="chat-top_here\?source=[^"]+"[^>]* data-tip="work_123">产物条目<\/a>/);
  assert.match(msgHtml, /<code>res:topic\/&lt;id&gt;\/summary\.md<\/code>/);
  assert.doesNotMatch(msgHtml.replace(/<code>[\s\S]*?<\/code>/g, '').replace(/<[^>]*>/g, ''), /res:topic|res:ref|res:work/);

  // Clicking the rendered res:topic link invokes hlOpenSelectionSource with the decoded canonical resource.
  const dataA = /data-a="(chat-top_here\?source=[^"]+)"/.exec(msgHtml)?.[1];
  assert.ok(dataA, 'captured data-a for res:topic link');
  nav.run(`{
    globalThis._openedRes = [];
    const prevOpenSource = hlOpenSelectionSource;
    hlOpenSelectionSource = (topicId, source) => { globalThis._openedRes.push([topicId, source]); };
    A.hlGo({ a: ${JSON.stringify(dataA)} });
    hlOpenSelectionSource = prevOpenSource;
  }`);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(_openedRes)') as string), [
    ['top_here', { resource: researchDoc }],
  ]);

  // res:ref rendered before any topic is open falls back to hlResourceOpen and resolves HL.topic at click time.
  nav.run('HL.topic = null;');
  const noTopicRefHtml = nav.run('mdHtml(' + JSON.stringify(`[引用笔记](${ref})`) + ')') as string;
  assert.match(noTopicRefHtml, /<button type="button" class="pdl-inline-link" data-act="hlResourceOpen" data-resource="res:ref\/ref_docs\/guide\/%E7%B4%A2%E5%BC%95\.md"/);
  nav.run(`{
    HL.topic = { id: 'top_here' };
    globalThis._openedRef = [];
    const prevOpenSource = hlOpenSelectionSource;
    hlOpenSelectionSource = (topicId, source) => { globalThis._openedRef.push([topicId, source]); };
    A.hlResourceOpen({ resource: ${JSON.stringify(ref)} });
    hlOpenSelectionSource = prevOpenSource;
  }`);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(_openedRef)') as string), [
    ['top_here', { resource: ref }],
  ]);

  // Malformed, traversing, and unknown-scheme res: links remain plain text.
  const bad = [
    '[bad1](res:topic/top_1/artifacts/../secret.md)',
    '[bad2](res:topic/top_1/artifacts/%2e%2e/secret.md)',
    '[bad3](res:topic/top_1/artifacts/a%2Fb.md)',
    '[bad4](res:topic/top_1/artifacts/a%ZZ.md)',
    '[bad5](res:work/top_1/a/b)',
    '[bad6](res:unknown/top_1/a.md)',
    '[bad7](res:topic/top_1/)',
  ].join(' ');
  const badHtml = nav.run('mdHtml(' + JSON.stringify(bad) + ')') as string;
  assert.doesNotMatch(badHtml, /data-act="hlGo"|data-act="hlResourceOpen"/);

  // PDL markdown stays neutral when MD_REF.link is unset.
  const neutralHtml = nav.run(`
    const savedLink = MD_REF.link;
    MD_REF.link = null;
    try { mdHtml(${JSON.stringify(`[研究文档](${researchDoc})`)}); }
    finally { MD_REF.link = savedLink; }
  `) as string;
  assert.doesNotMatch(neutralHtml, /<a |<button /);
  assert.ok(neutralHtml.includes('[研究文档](' + researchDoc + ')'));
});

test('floors sort by latest activity by default and the topic menu toggles between floor and timeline views', async () => {
  const { run, json } = runPanel();
  await run(`
    HL.members = [member('a')];
    const head = { id: 'msg_1', seq: 1, createdAt: 1000, from: { kind: 'member', id: 'owner' }, content: '旧楼主', parts: [] };
    const midMain = { id: 'msg_2', seq: 2, createdAt: 2000, from: { kind: 'member', id: 'owner' }, content: '中间主线', parts: [] };
    const r1 = { id: 'msg_3', seq: 3, createdAt: 3000, from: { kind: 'member', id: 'a' }, thread: 'msg_1', replyTo: 'msg_1', content: '回复 1', parts: [] };
    const r2 = { id: 'msg_4', seq: 4, createdAt: 4000, from: { kind: 'member', id: 'owner' }, thread: 'msg_1', replyTo: 'msg_3', content: '追问 2', parts: [] };
    const r3 = { id: 'msg_5', seq: 5, createdAt: 5000, from: { kind: 'member', id: 'a' }, thread: 'msg_1', replyTo: 'msg_4', content: '回复 3', parts: [] };
    const all = [head, midMain, r1, r2, r3];
    reply(topicPath('first', 'messages?view=floors&summary=true'), all);
    reply(topicPath('first', 'messages?view=timeline&summary=true'), all);
    hlOpenTopic('first');
  `);
  await settlePanel();

  // Default mode is floor-aggregated, sorted by each floor's latest activity:
  // standalone msg_2 (lastSeq 2) comes before floor msg_1 (lastSeq 5), which starts folded by default.
  assert.equal(run('HL.topic.chatView'), 'floors');
  assert.equal(run('VM.hlTopicHead().timelineView'), false);
  const folded = [['msg_2', false], ['msg_1', false], ['floor:omit:msg_1:0', false], ['msg_4', true], ['msg_5', true]];
  assert.deepEqual(
    json('VM.hlStream().items.map(x => [x.mid, !!x.inFloor])'),
    folded,
  );
  // Expanding the floor in-memory reveals its replies for this visit, and switching away & back re-folds it.
  run("A.hlFloorToggle({ mid: 'msg_1' })");
  assert.deepEqual(
    json('VM.hlStream().items.map(x => [x.mid, !!x.inFloor])'),
    [['msg_2', false], ['msg_1', false], ['msg_3', true], ['msg_4', true], ['msg_5', true]],
  );
  await run(`
    reply(topicPath('second', 'messages?view=floors&summary=true'), []);
    hlOpenTopic('second');
  `);
  await settlePanel();
  await run("hlOpenTopic('first')");
  await settlePanel();
  assert.deepEqual(
    json('VM.hlStream().items.map(x => [x.mid, !!x.inFloor])'),
    folded,
    'returning to the topic resets manual floor expansion and re-folds by config',
  );

  // Toggling switches to strict chronological timeline via the same endpoint with view=timeline.
  assert.equal(run('VM.hlTopicHead().chatViewLabel'), '按时间顺序查看');
  await run('A.hlChatViewToggle()');
  assert.equal(run('HL.topic.chatView'), 'timeline');
  assert.equal(run('VM.hlTopicHead().timelineView'), true);
  assert.equal(run('VM.hlTopicHead().chatViewLabel'), '按楼聚合查看');
  assert.deepEqual(
    json('VM.hlStream().items.map(x => [x.mid, !!x.inFloor])'),
    [['msg_1', false], ['msg_2', false], ['msg_3', false], ['msg_4', false], ['msg_5', false]],
  );
  // In timeline mode, msg_3 is not adjacent to msg_1 (msg_2 sits between them), so it keeps its quote.
  assert.equal(run("VM.hlStream().items.find(x => x.mid === 'msg_3').quote.mid"), 'msg_1');
  assert.equal(run("VM.hlStream().items.find(x => x.mid === 'msg_4').quote"), null);

  // Toggling back returns to floor view and hydrates an unloaded old floor on SSE message.appended.
  await run('A.hlChatViewToggle()');
  assert.equal(run('HL.topic.chatView'), 'floors');
  await run(`
    const oldHead = { id: 'msg_old', seq: 0, createdAt: 500, from: { kind: 'member', id: 'owner' }, content: '更早的楼', parts: [] };
    const newReply = { id: 'msg_6', topicId: 'first', seq: 6, createdAt: 6000, from: { kind: 'member', id: 'a' }, thread: 'msg_old', replyTo: 'msg_old', content: '旧楼新回复', parts: [] };
    reply(topicPath('first', 'messages?thread=msg_old&limit=1&summary=true'), [oldHead]);
    reply(topicPath('first', 'messages?thread=msg_old&before=9007199254740991&limit=20&summary=true'), [oldHead, newReply]);
    emit('message.appended', { message: newReply });
  `);
  await settlePanel();
  assert.deepEqual(
    json('VM.hlStream().items.slice(-2).map(x => [x.mid, !!x.inFloor])'),
    [['msg_old', false], ['msg_6', true]],
  );
});

test('a plugin card links to its settings page without a manifest configuration form', () => {
  const nav = consoleNav(true);
  nav.load('app/config-form.js');
  mountConsolePlugin(nav, 'remote-access');
  nav.run(`
    HLP.plugins = [{name:'remote-access',title:'Remote',state:'started',provides:[]}];
    HLP.config = {env:{},groups:[]};
    HLP.hooks = []; hlEnsure = () => {}; HU.extSel.plugins = 'p:remote-access';
  `);
  assert.equal(nav.run('VM.hlExt().sel.configAddress'), 'remote-access');
  assert.equal(nav.run('VM.hlExt().sel.configGroup'), null);
  nav.run("hlPluginIndexApply(HLP.plugins.map(p => ({...p, state:'disabled'})), {})");
  assert.equal(nav.run('VM.hlExt().sel.configAddress'), '');
  assert.equal(nav.run('VM.hlExt().sel.configGroup'), null);
});

test('plugin details and system settings show their registered fields independently of package source', () => {
  const nav = consoleNav(true);
  nav.load('app/config-form.js');
  nav.run(`
    const fixtures = [['mixed','external',['manifest','runtime']], ['ops','builtin',['manifest']], ['background','builtin',['runtime']]];
    HLP.plugins = fixtures.map(([name, source]) => ({name, title:name, external:source === 'external', foundation:name === 'ops', state:'started',  provides:[]}));
    HLP.config = {env:{}, groups:fixtures.map(([id,source,fields]) => ({scope:'plugin:'+id,owner:id,source,fields:fields.map(registration => ({key:registration,kind:'string',registration}))}))};
    HLP.hooks = []; hlEnsure = () => {};
  `);
  const json = (expr: string) => JSON.parse(nav.run('JSON.stringify(' + expr + ')') as string);
  function detail(name: string) {
    nav.run("HU.extSel.plugins = 'p:' + " + JSON.stringify(name));
    return json('VM.hlExt().sel');
  }
  const mixed = detail('mixed');
  assert.deepEqual(mixed.configGroup.fields.map((f: any) => f.key), ['manifest']);
  assert.equal(mixed.configAddress, 'system/mixed');
  assert.equal(mixed.canToggle, true);
  assert.deepEqual(json('VM.hlExt().installedItems.map(x => x.name)'), ['mixed', 'background']);
  assert.equal(detail('ops').configAddress, '');
  assert.equal(detail('ops').canToggle, false);
  nav.run("HU.extQ.plugins = 'ops'");
  assert.deepEqual(json('VM.hlExt().installedItems.map(x => [x.name, x.canToggle])'), [['ops', false]]);
  assert.equal(detail('background').configGroup, null);
  assert.deepEqual(json('VM.hlSystem().hostedConfigGroups.map(g => [g.id, g.fields.map(f => f.key), g.stateKey])'), [
    ['mixed', ['runtime'], 'plugin:mixed:runtime'], ['background', ['runtime'], 'plugin:background:runtime'],
  ]);
  nav.run("HLP.plugins.find(p => p.name === 'ops').state = 'failed'");
  assert.equal(detail('ops').configGroup.scope, 'plugin:ops');

  nav.run(`
    HU.extQ.plugins = '';
    Object.assign(HLP.plugins.find(p => p.name === 'ops'), {
      state: 'started', overrides: 'builtin', external: true, source: { kind: 'local-directory', path: '/local/ops' }
    });
  `);
  const override = detail('ops');
  assert.equal(override.overrideNote, nav.run("tc('hl.ext.overrideBuiltin')"));
  assert.ok(override.installInfo.includes('/local/ops'));
  assert.ok(override.installInfo.includes(override.overrideNote));
  assert.equal(override.removeLabel, nav.run("tc('hl.ext.restoreBuiltin')"));
  assert.equal(override.canToggle, false);
  assert.equal(override.canReload, true);
  assert.ok(json('VM.hlExt().installedItems.map(x => x.name)').includes('ops'));
});

test('picked # topic references stay concise inline marks, edit atomically, and expand on send', async () => {
  const nav = consoleNav(true);
  nav.run(`
    const posts = [];
    const painted = [];
    paintDraftMirror = (el, marks) => { painted.push(marks.map(m => ({ kind: m.kind, start: m.start, end: m.end, text: el.value.slice(m.start, m.end) }))); };
    hlFetch = async (method, path, body) => {
      if (method === 'GET') return { revision: 0, text: '' };
      posts.push({ method, path, body });
      return { draft: { revision: (body.draftRevision ?? 0) + 1, text: '' } };
    };
    hlComposeRefs = () => [];
    hlAttachmentRow = () => null;
    hlAttachKeep = hlDropComposeRefs = hlDraftSchedule = popRefresh = render = focusField = () => {};
    HL.owner = { id: 'owner', name: '我', handle: 'me', kind: 'person' };
    HL.members = [{ id: 'agy', name: 'Gemini', handle: 'agy', enabled: true, kind: 'agent', canReceive: true }];
    fixtureTopics([
      { id: 'top_cur', title: '当前', archivedAt: null },
      { id: 'top_dev', title: 'hostlet 开发', archivedAt: null },
      { id: 'top_brk', title: '[草稿] 讨论 @agy', archivedAt: null },
      { id: 'top_p1', title: '项目甲', archivedAt: null },
      { id: 'top_p2', title: '项目乙', archivedAt: null },
      { id: 'top_d1', title: '方案', parentId: 'top_p1', archivedAt: null },
      { id: 'top_d2', title: '方案', parentId: 'top_p2', archivedAt: null },
    ]);
    HL.topic = { id: 'top_cur', text: '', attach: [], topicRefs: new Map(), live: {}, turns: {}, unread: [], participants: [], messages: [], openFloors: new Set(), expandedRetries: new Set() };
    const editor = {
      id: 'hl-input', value: '看看 #dev', selectionStart: 7, selectionEnd: 7, selectionDirection: 'none',
      setSelectionRange(start, end, direction = 'none') {
        this.selectionStart = start;
        this.selectionEnd = end;
        this.selectionDirection = direction;
      }
    };
    document.getElementById = (id) => id === 'hl-input' ? editor : null;
    HU.pop = { kind: 'topic', input: 'hl-input', q: 'dev', start: 3, parent: '', i: 0 };
    hlComposerPick(HU.pop, hlTopic('top_dev'));
  `);

  assert.equal(nav.run('editor.value'), '看看 #\u2063hostlet 开发\u2063 ');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(painted.at(-1))')), [
    { kind: 'topic', start: 3, end: 16, text: '#\u2063hostlet 开发\u2063' },
  ]);

  // Click inside jumps to mark end; partial selection expands to whole mark.
  nav.run('editor.setSelectionRange(6, 6); hlDraftMarkSelection(editor)');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify([editor.selectionStart, editor.selectionEnd])')), [16, 16]);
  nav.run('editor.setSelectionRange(5, 10); hlDraftMarkSelection(editor)');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify([editor.selectionStart, editor.selectionEnd])')), [3, 16]);

  // Copy strips U+2063 so clipboard gets plain #title; paste stays literal plain text.
  nav.run(`
    let copied = '';
    editor.setSelectionRange(3, 16);
    hlComposerCopy({ type: 'copy', target: editor, clipboardData: { setData(t, v) { copied = v; } }, preventDefault() {} });
    globalThis.__copied = copied;
    editor.setSelectionRange(editor.value.length, editor.value.length);
    hlComposerPaste({ target: editor, clipboardData: { files: [], getData: () => '#\u2063hostlet 开发\u2063' }, cancelable: true, preventDefault() {} });
  `);
  assert.equal(nav.run('globalThis.__copied'), '#hostlet 开发');
  assert.equal(nav.run('editor.value'), '看看 #\u2063hostlet 开发\u2063 #hostlet 开发');
  assert.equal(nav.run('hlDraftMarks(HL.topic, editor.value).length'), 1, 'pasted text is literal, not an active topic mark');

  // ArrowLeft jumps across the topic mark as one unit.
  nav.run('editor.setSelectionRange(16, 16); KEY_FNS.some(fn => fn({ target: editor, key: "ArrowLeft", preventDefault() {} }))');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify([editor.selectionStart, editor.selectionEnd])')), [3, 3]);

  // Backspace right after the trailing space deletes the whole topic mark in one press.
  nav.run(`
    editor.setSelectionRange(17, 17);
    hlComposerBeforeInput({ target: editor, inputType: 'deleteContentBackward', cancelable: true, preventDefault() {} });
  `);
  assert.equal(nav.run('editor.value'), '看看 #hostlet 开发');
  assert.equal(nav.run('hlDraftMarks(HL.topic, editor.value).length'), 0);

  // Bracketed titles with @handle stay a single topic mark (no false mention) and escape brackets on send.
  // Same-titled topics in one draft disambiguate cleanly in the editor and expand to their own ids on send.
  nav.run(`
    editor.value = '参见 #brk 和 #d1 对比 #d2 还有 #未确认';
    editor.setSelectionRange(7, 7);
    hlComposerPick({ kind: 'topic', input: 'hl-input', q: 'brk', start: 3, parent: '', i: 0 }, hlTopic('top_brk'));
    const p1 = editor.value.indexOf('#d1');
    editor.setSelectionRange(p1 + 3, p1 + 3);
    hlComposerPick({ kind: 'topic', input: 'hl-input', q: 'd1', start: p1, parent: '', i: 0 }, hlTopic('top_d1'));
    const p2 = editor.value.indexOf('#d2');
    editor.setSelectionRange(p2 + 3, p2 + 3);
    hlComposerPick({ kind: 'topic', input: 'hl-input', q: 'd2', start: p2, parent: '', i: 0 }, hlTopic('top_d2'));
  `);
  assert.equal(nav.run('editor.value'), '参见 #\u2063[草稿] 讨论 @agy\u2063  和 #\u2063方案\u2063  对比 #\u2063项目乙 › 方案\u2063  还有 #未确认');
  assert.deepEqual(
    JSON.parse(nav.run('JSON.stringify(hlDraftMarks(HL.topic, editor.value).map(m => [m.kind, editor.value.slice(m.start, m.end)]))')),
    [
      ['topic', '#\u2063[草稿] 讨论 @agy\u2063'],
      ['topic', '#\u2063方案\u2063'],
      ['topic', '#\u2063项目乙 › 方案\u2063'],
    ],
  );

  await nav.run('A.send()');
  const sent = JSON.parse(nav.run('JSON.stringify(posts)'));
  assert.equal(sent.length, 1);
  assert.equal(
    sent[0].body.content,
    '参见 [［草稿］ 讨论 @agy](#chat-top_brk)  和 [方案](#chat-top_d1)  对比 [方案](#chat-top_d2)  还有 #未确认',
  );
  assert.equal(nav.run('HL.topic.topicRefs.size'), 0);
});

test('inline # topic marks round-trip through server drafts, reply targets, and new-topic drafts', async () => {
  const nav = consoleNav(true);
  nav.run(`
    const stored = { revision: 0, text: '', replyTo: null, quote: null, refs: [] };
    const posts = [];
    hlFilesFor = hlAboutRead = hlPanelApplyTopic = hlParticipantsRead = hlTopicLocalPrepare = hlRunTouchAll = hlStreamMarkDirty = hlPanelRemember = hlComposerLoad = paintDraftMirror = popRefresh = render = focusField = () => {};
    hlTopicLocalRead = async () => ({ exists: false, canUndo: false });
    hlNavEnsure = async () => ({});
    hlAttachmentRow = () => null;
    hlAttachKeep = () => {};
    HL.owner = { id: 'owner', name: '我', handle: 'me', kind: 'person' };
    HL.members = [{ id: 'agy', name: 'Gemini', handle: 'agy', enabled: true, kind: 'agent', canReceive: true }];
    fixtureTopics([
      { id: 'top_cur', title: '当前', archivedAt: null },
      { id: 'top_dev', title: 'hostlet 开发', archivedAt: null },
      { id: 'top_p1', title: '项目甲', archivedAt: null },
      { id: 'top_p2', title: '项目乙', archivedAt: null },
      { id: 'top_d1', title: '方案', parentId: 'top_p1', archivedAt: null },
      { id: 'top_d2', title: '方案', parentId: 'top_p2', archivedAt: null },
    ]);
    hlFetch = async (method, path, body) => {
      if (method === 'PUT' && path === '/api/topics/top_cur/draft') {
        stored.revision = (body.revision ?? 0) + 1;
        stored.text = body.text;
        stored.replyTo = body.replyTo ?? null;
        stored.quote = body.quote ?? null;
        stored.refs = body.refs ?? [];
        return { ...stored };
      }
      if (method === 'GET' && path === '/api/topics/top_cur/messages?view=floors&summary=true') {
        return [{ id: 'm1', seq: 1, from: { kind: 'member', id: 'agy' }, createdAt: 1, content: 'hi', parts: [], thread: 'm1' }];
      }
      if (method === 'GET' && path === '/api/topics/top_cur/state') return { live: [], unread: [], queuedRetries: [] };
      if (method === 'GET' && path === '/api/topics/top_cur/turns?summary=true') return [];
      if (method === 'GET' && path === '/api/topics/top_cur/draft') return { ...stored };
      if (method === 'POST' && path === '/api/topics') return { id: 'top_new' };
      posts.push({ method, path, body });
      stored.revision = (body?.draftRevision ?? 0) + 1;
      stored.text = ''; stored.replyTo = null; stored.quote = null; stored.refs = [];
      return { draft: { ...stored } };
    };
    HL.topic = { id: 'top_cur', text: '', attach: [], topicRefs: new Map(), draft: { revision: 0, text: '', replyTo: null, quote: null, refs: [] }, live: {}, turns: {}, unread: [], participants: [],
      messages: [{ id: 'm1', seq: 1, from: { kind: 'member', id: 'agy' }, createdAt: 1, content: 'hi', parts: [], thread: 'm1' }],
      openFloors: new Set(), expandedRetries: new Set() };
    const editor = { id: 'hl-input', value: '', selectionStart: 0, selectionEnd: 0, setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; } };
    document.getElementById = (id) => id === 'hl-input' ? editor : null;

    // Channel draft with duplicate topic titles, an unclosed "[", plus a manual raw Markdown link.
    editor.value = '草稿 [待补充 #d1 与 #d2 以及 [手工](#chat-top_dev)';
    const p1 = editor.value.indexOf('#d1');
    editor.setSelectionRange(p1 + 3, p1 + 3);
    hlComposerPick({ kind: 'topic', input: 'hl-input', q: 'd1', start: p1, parent: '', i: 0 }, hlTopic('top_d1'));
    const p2 = editor.value.indexOf('#d2');
    editor.setSelectionRange(p2 + 3, p2 + 3);
    hlComposerPick({ kind: 'topic', input: 'hl-input', q: 'd2', start: p2, parent: '', i: 0 }, hlTopic('top_d2'));
    hlDraftFlush();
  `);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(
    nav.run('stored.text'),
    '草稿 [待补充 [方案](#chat-top_d1)\u2063  与 [方案](#chat-top_d2)\u2063  以及 [手工](#chat-top_dev)',
  );

  // Reopen the topic: picked links hydrate back into concise marks, unclosed "[" and manual link stay raw.
  await nav.run("hlOpenTopic('top_cur')");
  assert.equal(nav.run('HL.topic.text'), '草稿 [待补充 #\u2063方案\u2063  与 #\u2063项目乙 › 方案\u2063  以及 [手工](#chat-top_dev)');
  assert.deepEqual(
    JSON.parse(nav.run('JSON.stringify(hlDraftMarks(HL.topic, HL.topic.text).map(m => [m.kind, hlStripMentionMarks(HL.topic.text.slice(m.start, m.end)), m.topic?.id]))')),
    [
      ['topic', '#方案', 'top_d1'],
      ['topic', '#项目乙 › 方案', 'top_d2'],
    ],
  );

  // Selecting a reply target keeps the channel draft and restores both target and topic marks on reopen.
  nav.run(`
    A.hlReply({ mid: 'm1' });
    editor.value = '楼内 #dev';
    editor.setSelectionRange(7, 7);
    hlComposerPick({ kind: 'topic', input: 'hl-input', q: 'dev', start: 3, parent: '', i: 0 }, hlTopic('top_dev'));
    hlDraftFlush();
  `);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(nav.run('stored.text'), '楼内 [hostlet 开发](#chat-top_dev)\u2063 ');
  assert.equal(nav.run('stored.replyTo'), 'm1');
  await nav.run("HU.floor = null; hlOpenTopic('top_cur');");
  assert.equal(nav.run('HU.floor.mid'), 'm1');
  assert.equal(nav.run('HL.topic.text'), '楼内 #\u2063hostlet 开发\u2063 ');
  assert.equal(nav.run('hlDraftMarks(HL.topic, HL.topic.text).length'), 1);

  // New-topic draft serializes to localStorage and expands on promoted-floor relay.
  nav.run(`
    HL.topic = null; HU.floor = null;
    editor.value = '新题 #dev';
    editor.setSelectionRange(7, 7);
    hlComposerPick({ kind: 'topic', input: 'hl-input', q: 'dev', start: 3, parent: '', i: 0 }, hlTopic('top_dev'));
  `);
  assert.equal(nav.run("localStorage.getItem('hostlet.newDraft')"), '新题 [hostlet 开发](#chat-top_dev)\u2063 ');
  nav.run("HU.newFrom = { topic: 'top_cur', thread: 'm1' }; hlOpenTopic = async (id) => { HL.topic = { id, messages: [], live: {}, turns: {}, unread: [], attach: [], topicRefs: new Map(), text: '', openFloors: new Set(), expandedRetries: new Set() }; }; go = () => {};");
  await nav.run('A.send()');
  await new Promise((resolve) => setTimeout(resolve, 0));
  const relay = JSON.parse(nav.run('JSON.stringify(posts)'));
  assert.deepEqual(relay, [
    { method: 'POST', path: '/api/topics/top_new/relay', body: { fromTopic: 'top_cur', fromThread: 'm1', content: '新题 [hostlet 开发](#chat-top_dev)' } },
  ]);
});

test('topic mark boundaries isolate literal prefixes before @mentions, nested #topics, and attachment drops', async () => {
  const nav = consoleNav(true);
  nav.run(`
    const posts = [];
    hlFetch = async (method, path, body) => {
      if (method === 'GET') return { revision: 0, text: '' };
      posts.push({ method, path, body });
      return { draft: { revision: (body.draftRevision ?? 0) + 1, text: '' } };
    };
    hlComposeRefs = () => [];
    hlAttachmentRow = () => null;
    hlAttachKeep = hlDropComposeRefs = hlDraftSchedule = paintDraftMirror = popRefresh = render = focusField = () => {};
    HL.owner = { id: 'owner', name: '我', handle: 'me', kind: 'person' };
    HL.members = [{ id: 'echo', name: 'Echo', handle: 'echo', enabled: true, kind: 'agent', canReceive: true }];
    fixtureTopics([
      { id: 'top_cur', title: '当前', archivedAt: null },
      { id: 'top_mention_title', title: '讨论 @echo', archivedAt: null },
      { id: 'top_outer', title: '整理 #周报', archivedAt: null },
      { id: 'top_inner', title: '周报', archivedAt: null },
      { id: 'top_att', title: '[report.txt] 项目资料', archivedAt: null },
    ]);
    const editor = {
      id: 'hl-input', value: '', selectionStart: 0, selectionEnd: 0,
      setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
    };
    document.getElementById = (id) => id === 'hl-input' ? editor : null;
    const resetTopic = (attach = []) => {
      HL.topic = { id: 'top_cur', text: '', attach, topicRefs: new Map(), live: {}, turns: {}, unread: [], participants: [], messages: [], openFloors: new Set(), expandedRetries: new Set() };
      editor.value = '';
    };

    // 1. Literal "#讨论 " followed by a picked @echo must stay a member mention, not merge into "讨论 @echo".
    resetTopic();
    editor.value = '#讨论';
    editor.setSelectionRange(3, 3);
    hlComposerPick({ kind: 'topic', input: 'hl-input', q: '讨论', start: 0, parent: '', i: 0 }, hlTopic('top_mention_title'));
    editor.value += '请回复：#讨论 @echo';
    const atPos = editor.value.lastIndexOf('@echo');
    editor.setSelectionRange(editor.value.length, editor.value.length);
    hlComposerPick({ kind: 'mention', input: 'hl-input', q: 'echo', start: atPos, parent: '', i: 0 }, hlMember('echo'));
    globalThis.__marks1 = hlDraftMarks(HL.topic, editor.value).map(m => [m.kind, hlStripMentionMarks(editor.value.slice(m.start, m.end))]);
  `);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalThis.__marks1)')), [
    ['topic', '#讨论 @echo'],
    ['mention', '@echo'],
  ]);
  await nav.run('A.send()');

  // 2. Literal "#整理 " followed by picked "#周报" must keep both distinct topic IDs.
  nav.run(`
    resetTopic();
    editor.value = '#整理';
    editor.setSelectionRange(3, 3);
    hlComposerPick({ kind: 'topic', input: 'hl-input', q: '整理', start: 0, parent: '', i: 0 }, hlTopic('top_outer'));
    editor.value += '也参见 #整理 #周报';
    const hashPos = editor.value.lastIndexOf('#周报');
    editor.setSelectionRange(editor.value.length, editor.value.length);
    hlComposerPick({ kind: 'topic', input: 'hl-input', q: '周报', start: hashPos, parent: '', i: 0 }, hlTopic('top_inner'));
    globalThis.__marks2 = hlDraftMarks(HL.topic, editor.value).map(m => [m.kind, hlStripMentionMarks(editor.value.slice(m.start, m.end)), m.topic?.id]);
  `);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalThis.__marks2)')), [
    ['topic', '#整理 #周报', 'top_outer'],
    ['topic', '#周报', 'top_inner'],
  ]);
  await nav.run('A.send()');

  // 3. Dropping an attachment removes only its own attachment mark and preserves an adjacent topic mark containing "[filename]".
  nav.run(`
    const file = { name: 'report.txt', path: 'attachments/report.txt' };
    resetTopic([file]);
    editor.value = '[report.txt] #项目资料';
    const pos = editor.value.indexOf('#项目资料');
    editor.setSelectionRange(editor.value.length, editor.value.length);
    hlComposerPick({ kind: 'topic', input: 'hl-input', q: '项目资料', start: pos, parent: '', i: 0 }, hlTopic('top_att'));
    A.hlAttachDrop({ input: 'hl-input', path: file.path });
    globalThis.__afterDrop = {
      value: hlStripMentionMarks(editor.value),
      marks: hlDraftMarks(HL.topic, editor.value).map(m => [m.kind, hlStripMentionMarks(editor.value.slice(m.start, m.end)), m.topic?.id]),
    };
  `);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalThis.__afterDrop)')), {
    value: '#[report.txt] 项目资料 ',
    marks: [['topic', '#[report.txt] 项目资料', 'top_att']],
  });
  await nav.run('A.send()');

  const sent = JSON.parse(nav.run('JSON.stringify(posts.map(p => p.body.content))'));
  assert.deepEqual(sent, [
    '[讨论 @echo](#chat-top_mention_title) 请回复：#讨论 @echo\u2063',
    '[整理 #周报](#chat-top_outer) 也参见 #整理 [周报](#chat-top_inner)',
    '[［report.txt］ 项目资料](#chat-top_att)',
  ]);
});

test('plans board renders disabled waiting targets, expected recovery times, and resumeAt in suspend and edit dialogs', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/icons.js', 'pdl/library/identity.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js',
    'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/blocks.js', 'pdl/library/rows.js', 'pdl/library/overlays.js', 'pdl/library/tabs.js');
  const resumeIso = '2026-12-01T16:20:00.000Z';
  const waitUntil = Date.parse('2026-12-01T17:00:00.000Z');
  nav.run(`
    Object.assign(PDL_VIEWS, pdl.views);
    Object.assign(PDL_ROWS, pdl.rows);
    HL.owner = { id: 'owner', name: 'lang' };
    HL.members = [
      { id: 'mem_ann', name: 'Ann', handle: 'ann', kind: 'agent', enabled: true, canReceive: true, adapter: 'echo' },
      { id: 'mem_pat', name: 'Pat', handle: 'pat', kind: 'agent', enabled: false, canReceive: false, adapter: 'echo' },
      { id: 'mem_bob', name: 'Bob', handle: 'bob', kind: 'agent', enabled: true, canReceive: true, adapter: 'echo' },
      { id: 'host-api', name: '审批', handle: 'approval', kind: 'plugin', enabled: true, canReceive: false },
      { id: 'plans', name: '规划', handle: 'plans', kind: 'plugin', enabled: true, canReceive: false },
      { id: 'background', name: '后台任务', handle: 'background', kind: 'plugin', enabled: true, canReceive: false },
      { id: 'weixin:demo', name: '微信', handle: 'weixin', kind: 'plugin', enabled: true, canReceive: true, suggest: false },
    ];
    fixtureTopics([
      { id: 'top_p', title: '规划工作台', tags: [], archivedAt: null, createdAt: 1 },
      { id: 'top_delivery', title: '交付', tags: [], archivedAt: null, createdAt: 2, members: ['mem_ann'] },
    ]);
    globalThis.__patches = [];
    const source = { resource: 'res:topic/top_p/artifacts/rfc.md', section: '进度' };
    const documentSource = { label: '规划工作台 › artifacts/rfc.md「进度」', url: 'chat-top_p?source=section' };
    const plans = [
      {
        id: 'plan_wait', title: '等停用成员', state: 'doing', topicId: 'top_p', topic: '规划工作台', at: 'top_p',
        from: { doc: source }, documentSource, source: documentSource.label,
        jump: { kind: 'work', url: 'chat-top_p' }, prerequisites: [], assignee: 'mem_ann', responsible: 'mem_pat',
        waiting: { on: 'mem_pat', why: '等额度重置后复核', since: 1000, until: ${waitUntil} },
        activity: { kind: 'waiting', reason: 'declared' },
        trail: [{ at: 1000, by: 'mem_ann', what: 'noted' }, { at: 1100, by: 'mem_ann', what: 'started', assignee: 'mem_ann' }],
      },
      {
        id: 'plan_hold', title: '定时恢复挂起', state: 'later', topicId: 'top_delivery', topic: '交付',
        from: { doc: source }, documentSource, source: documentSource.label, pinned: true,
        jump: { kind: 'home', url: 'chat-top_p' }, prerequisites: [], suspended: true, resumeAt: '${resumeIso}',
        trail: [{ at: 2000, by: 'mem_ann', what: 'noted' }, { at: 2100, by: 'mem_ann', what: 'suspended', why: '等额度恢复' }],
      },
      {
        id: 'plan_done', title: '已做完的进度目标', state: 'done', topicId: 'top_p', topic: '规划工作台',
        from: { doc: source }, documentSource, source: documentSource.label,
        jump: { kind: 'document', url: documentSource.url }, prerequisites: [],
        trail: [{ at: 2000, by: 'mem_ann', what: 'noted' }, { at: 2300, by: 'mem_ann', what: 'done' }],
      },
      {
        id: 'plan_other', title: '另一个章节', state: 'later', topicId: 'top_p', topic: '规划工作台',
        from: { doc: { ...source, section: '归档' } },
        documentSource: { label: '规划工作台 › artifacts/rfc.md「归档」', url: 'chat-top_p?source=archive' }, source: '归档',
        jump: { kind: 'document', url: 'chat-top_p?source=archive' }, prerequisites: [],
        trail: [{ at: 2400, by: 'mem_ann', what: 'noted' }],
      },
      {
        id: 'plan_message', title: '来自聊天', state: 'later', topicId: 'top_delivery', topic: '交付',
        from: { message: 'chat-top_delivery/msg_source' }, source: '聊天原话',
        jump: { kind: 'source', url: 'chat-top_delivery/msg_source' }, prerequisites: [],
        trail: [{ at: 2500, by: 'mem_ann', what: 'noted' }],
      },
      {
        id: 'plan_auto', title: '额度暂缓', state: 'later', topicId: 'top_p', topic: '规划工作台',
        from: { message: 'chat-top_p/msg_auto' }, source: '聊天原话', ready: true,
        dispatch: { mode: 'existing', topic: 'top_delivery', member: 'mem_ann' },
        autoHold: { reason: 'quota', member: 'mem_ann', until: ${waitUntil} },
        jump: { kind: 'source', url: 'chat-top_p/msg_auto' }, prerequisites: [],
        trail: [{ at: 2600, by: 'mem_ann', what: 'noted' }],
      },
      {
        id: 'plan_busy', title: '并行已满', state: 'later', topicId: 'top_p', topic: '规划工作台',
        from: { message: 'chat-top_p/msg_auto' }, source: '聊天原话', ready: true,
        dispatch: { mode: 'existing', topic: 'top_delivery', member: 'mem_ann' },
        autoHold: { reason: 'busy', member: 'mem_ann' },
        jump: { kind: 'source', url: 'chat-top_p/msg_auto' }, prerequisites: [],
        trail: [{ at: 2700, by: 'mem_ann', what: 'noted' }],
      },
    ];
    globalThis.__plans = plans;
    hlFetch = (method, path, body) => {
      if (method === 'GET' && (path === '/api/plans?closed=true&summary=true' || path === '/api/plans?closed=true')) return Promise.resolve(plans);
      if (method === 'GET' && path.startsWith('/api/plans/')) {
        const id = decodeURIComponent(path.slice('/api/plans/'.length));
        const found = plans.find((p) => p.id === id);
        return found ? Promise.resolve(found) : Promise.reject(new Error('not found ' + id));
      }
      if (method === 'PATCH') { globalThis.__patches.push({ path, body }); return Promise.resolve({}); }
      return Promise.reject(new Error('unexpected ' + method + ' ' + path));
    };
    const values = Object.create(null);
    globalThis.__setVal = (id, v) => { values[id] = v; };
    val = (id) => values[id] ?? (S.dialog?.fields?.find((f) => f.id === id)?.value ?? '');
    dlgSync = () => {};
    render = () => {};
    hlFail = (err) => { throw err; };
  `);
  mountConsolePlugin(nav, 'plans');
  nav.run("go('plans'); VM['plugin:plans/hlPlans']();");
  await new Promise((resolve) => setTimeout(resolve, 30));

  const model = "VM['plugin:plans/hlPlans']()";
  assert.deepEqual(JSON.parse(nav.run(`JSON.stringify(${model}.filters.map((f) => f.label))`)), ['规划', '进行中', '结项', '全部']);
  nav.run("A['plugin:plans/hlPlansSection']({v: 'settings'});");
  assert.equal(nav.run(`${model}.settingsShown`), true);
  assert.equal(nav.run(`${model}.itemsShown`), false);
  nav.run("A['plugin:plans/hlPlansSection']({v: 'items'}); A['plugin:plans/hlPlansState']({v: 'all'});");
  const html = nav.run("pdlViewOf('hl.plans', VM['plugin:plans/hlPlans']())") as string;
  assert.match(html, /当前责任人：Pat（已停用） · 等额度重置后复核 · 预计 /);
  assert.match(html, /暂时挂起 · 预计 .* 恢复/);
  assert.match(html, /自动开工暂缓：Ann 额度受限 · .* 复查/);
  assert.match(html, /自动开工暂缓：Ann 在做的规划已满/);
  nav.run("A['plugin:plans/hlPlansState']({v: 'attention'});");
  const attentionFacts = JSON.parse(nav.run(`JSON.stringify(${model}.groups.flatMap((g) => g.items).find((r) => r.id === 'plan_auto')?.facts)`));
  assert.match(String(attentionFacts?.[0]), /自动开工暂缓：Ann 额度受限/);
  nav.run("A['plugin:plans/hlPlansState']({v: 'all'});");

  // Re-enabling Pat updates the row text to drop the disabled marker.
  nav.run("HL.members[1].enabled = true;");
  const enabledHtml = nav.run("pdlViewOf('hl.plans', VM['plugin:plans/hlPlans']())") as string;
  assert.match(enabledHtml, /当前责任人：Pat · 等额度重置后复核 · 预计 /);
  assert.doesNotMatch(enabledHtml, /Pat（已停用）/);

  nav.run("CHANGES['plugin:plans/hlPlansGroupBy']({target: {value: 'document'}});");
  const groups = () => JSON.parse(nav.run(`JSON.stringify(${model}.groups.map((g) => ({...g, items:g.items.map((p) => p.id)})))`));
  const documents = groups();
  const progress = documents.find((g: { title: string }) => g.title.endsWith('「进度」'));
  assert.deepEqual([progress.count, progress.items, progress.args.a], ['待落实 2', ['plan_hold', 'plan_wait', 'plan_done'], 'chat-top_p?source=section']);
  assert.equal(documents.find((g: { title: string }) => g.title.endsWith('「归档」')).count, '待落实 1');
  assert.equal(documents.at(-1).title, '未关联文档');
  nav.run("A['plugin:plans/hlPlansState']({v: 'closed'});");
  assert.deepEqual(groups().map((g: { count: string; items: string[] }) => [g.count, g.items]), [['待落实 2', ['plan_done']]]);
  nav.run("A['plugin:plans/hlPlansState']({v: 'all'});");

  // Done quick-action button is shown only on open plans, warns when acceptance items are unmet, and submits state: 'done'.
  const canDoneById = Object.fromEntries(JSON.parse(nav.run(`JSON.stringify(${model}.groups.flatMap((g) => g.items).map((r) => [r.id, r.canDone]))`)));
  assert.deepEqual([canDoneById.plan_wait, canDoneById.plan_hold, canDoneById.plan_done], [true, true, false]);
  nav.run("A['plugin:plans/hlPlanDone']({ id: 'plan_wait' });");
  assert.deepEqual(JSON.parse(nav.run("JSON.stringify(S.dialog.fields.map((f) => f.id))")), ['plan-done-why']);
  assert.equal(nav.run("S.dialog.text || ''"), '');
  nav.run("__setVal('plan-done-why', '确认完成');");
  await nav.run("S.dialog.on()");
  const donePatch = JSON.parse(nav.run("JSON.stringify(__patches.at(-1))"));
  assert.deepEqual([donePatch.path, donePatch.body], ['/api/plans/plan_wait', { state: 'done', why: '确认完成' }]);
  nav.run("__plans[0].acceptance = [{ id: 'acc_1', state: 'pending', effective: 'pending' }]; A['plugin:plans/hlPlanDone']({ id: 'plan_wait' });");
  assert.match(String(nav.run("S.dialog.text || ''")), /还有 1 项验收未通过/);
  nav.run("__setVal('plan-done-why', '');");
  await nav.run("S.dialog.on()");
  const bareDonePatch = JSON.parse(nav.run("JSON.stringify(__patches.at(-1))"));
  assert.deepEqual([bareDonePatch.path, bareDonePatch.body], ['/api/plans/plan_wait', { state: 'done' }]);

  // Suspend dialog includes plan-hold-resume and submits resumeAt when filled.
  nav.run("A['plugin:plans/hlPlanSuspend']({ id: 'plan_wait' });");
  assert.deepEqual(JSON.parse(nav.run("JSON.stringify(S.dialog.fields.map((f) => f.id))")), ['plan-hold-reason', 'plan-hold-resume']);
  nav.run("__setVal('plan-hold-reason', '等 08:20 恢复'); __setVal('plan-hold-resume', '2026-12-01T08:20');");
  await nav.run("S.dialog.on()");
  const suspendPatch = JSON.parse(nav.run("JSON.stringify(__patches.at(-1))"));
  assert.equal(suspendPatch.path, '/api/plans/plan_wait');
  assert.equal(suspendPatch.body.suspended, true);
  assert.equal(suspendPatch.body.why, '等 08:20 恢复');
  assert.equal(suspendPatch.body.resumeAt, new Date('2026-12-01T08:20').toISOString());

  // Edit dialog exposes plan-resume-at for open states, hides it on closed states, and saves changes while suspended.
  nav.run("A['plugin:plans/hlPlanEdit']({ id: 'plan_hold' });");
  assert.ok(nav.run("S.dialog.fields.some((f) => f.id === 'plan-resume-at')"));
  // Preset dispatch member dropdown lists only enabled, receiving agent members (never plugin identities or non-receiving agents).
  assert.deepEqual(
    JSON.parse(nav.run("JSON.stringify(S.dialog.fields.find((f) => f.id === 'plan-dispatch-member').members)")),
    ['mem_ann', 'mem_bob'],
    'new-topic dispatch member picker excludes plugin identities (approval/plans/background/weixin) and non-receiving members',
  );
  // Switching dispatch target to a member-restricted existing topic narrows to working agents only.
  nav.run("__setVal('plan-dispatch-mode', 'existing'); __setVal('plan-dispatch-target', 'top_delivery'); CHANGES['plugin:plans/hlPlanDispatch']({ target: { id: 'plan-dispatch-target' } });");
  assert.deepEqual(
    JSON.parse(nav.run("JSON.stringify(S.dialog.fields.find((f) => f.id === 'plan-dispatch-member').members)")),
    ['mem_ann'],
    'existing-topic dispatch member picker respects topic roster and excludes plugin identities',
  );
  nav.run("const el = { value: '' }; globalThis.document = { getElementById: () => el }; CHANGES['plugin:plans/hlPlanEditState']({ target: { value: 'done' } });");
  assert.equal(nav.run("S.dialog.fields.some((f) => f.id === 'plan-resume-at')"), false);
  nav.run("CHANGES['plugin:plans/hlPlanEditState']({ target: { value: 'later' } });");
  assert.equal(nav.run("S.dialog.fields.some((f) => f.id === 'plan-resume-at')"), true);
});

test('dialog and PDL date fields share a trigger and retain the native value carrier', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js',
    'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/overlays.js', 'pdl/library/blocks.js', 'pdl/library/widgets.js');
  const dialog = nav.run(`dlgField({ id: 'day', type: 'date', label: '开始日期', req: true, value: '2028-02-29',
    min: '2028-02-28', maxv: '2028-03-01', change: 'dateChanged' })`) as string;
  assert.match(dialog, /<label for="day">开始日期/);
  assert.match(dialog, /<input class="sr date-input"[^>]*type="date" id="day" value="2028-02-29"[^>]*min="2028-02-28" max="2028-03-01" data-change="dateChanged">/);
  assert.match(dialog, /<button type="button"[^>]*data-act="dateOpen" data-for="day" aria-haspopup="dialog"[^>]*aria-label="开始日期"/);
  const pdlDate = nav.run(`const data = { date: '2028-03-01', bad: true };
    pvControl({ type: 'input', variant: 'date', id: 'to', value: '$.date', invalid: '$.bad',
      label: '结束日期', change: 'rangeChanged' }, data, data)`) as string;
  assert.match(pdlDate, /<input[^>]*type="date" id="to" value="2028-03-01"[^>]*data-change="rangeChanged"/);
  assert.match(pdlDate, /<button[^>]*data-act="dateOpen" data-for="to"[^>]*aria-invalid="true"/);
  const dateFilter = nav.run(`labelSearchMenu({ key: 'test', type: 'since', conds: [] },
    [{ id: 'since', label: '起始时间', values: [], date: true }])`) as string;
  assert.match(dateFilter, /id="label-search-date-test"[^>]*data-input="hlLabelSearchDate" data-key="test" data-type="since"/);
  assert.match(dateFilter, /data-act="dateOpen" data-for="label-search-date-test"/);
  const readonly = nav.run("dateCtl({ id: 'readonly', ro: true })") as string;
  assert.match(readonly, /<input[^>]* readonly>/);
  assert.match(readonly, /<button[^>]* disabled>/);
  const dateTime = nav.run("dlgField({ id: 'time', type: 'datetime-local' })") as string;
  assert.match(dateTime, /^<input[^>]*type="datetime-local"/);
});

test('date picker shares the Monday-first calendar, honors bounds and emits both form events', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js',
    'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/overlays.js', 'pdl/library/widgets.js');
  const html = nav.run(`
    const dateEvents = [], dateDialog = { fields: [{ id: 'day', type: 'date', value: '2028-02-29' }] };
    const carrier = {
      id: 'day', type: 'date', value: '2028-02-29', min: '2028-01-31', max: '2028-03-03',
      isConnected: true, dataset: { placeholder: '选择日期' },
      nextElementSibling: {
        firstElementChild: {}, getAttribute: () => '起步日期', hasAttribute: () => false,
        setAttribute() {}, removeAttribute() {}, toggleAttribute() {},
      },
      dispatchEvent(event) { dialogSync(dateDialog); dateEvents.push([event.type, event.bubbles, val('day')]); },
    };
    document.getElementById = (id) => id === 'day' ? carrier : null;
    IO.port = { now: () => calendarDate(2028, 1, 28).getTime() };
    popRefresh = () => {};
    globalThis.Event = class { constructor(type, init) { this.type = type; this.bubbles = init.bubbles; } };
    datePicker = { id: 'day', month: dateMonth(datePoint(carrier.value), 0) };
    POPUPS.datePicker()
  `) as string;
  assert.match(html, /<span>一<\/span><span>二<\/span><span>三<\/span><span>四<\/span><span>五<\/span><span>六<\/span><span>日<\/span>/);
  assert.equal((html.match(/class="calendar-day"/g) || []).length, 42);
  assert.match(html, /aria-label="2028\/1\/31"[^>]*data-outside="true"[^>]*tabindex="-1"/);
  assert.match(html, /aria-label="2028\/3\/4"[^>]*data-outside="true"[^>]*disabled/);
  assert.match(html, /aria-label="2028\/2\/29" aria-pressed="true"/);
  assert.match(html, /aria-label="2028\/2\/28"[^>]*data-today="true" aria-current="date"/);
  const result = JSON.parse(nav.run(`
    A.datePick({ v: datePoint('2028-03-01') });
    datePicker = { id: 'day' };
    A.datePick({ v: datePoint('2028-03-01') });
    datePicker = { id: 'day' };
    A.datePick({ v: null });
    JSON.stringify({ dateEvents, value: dateDialog.fields[0].value, display: carrier.nextElementSibling.firstElementChild.textContent })
  `));
  assert.deepEqual(result, {
    dateEvents: [['input', true, '2028-03-01'], ['change', true, '2028-03-01'], ['input', true, ''], ['change', true, '']],
    value: '', display: '选择日期',
  });
});

test('calendar component highlights non-task event spans and chat ?tab= address opens the target workbench tab', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/blocks.js', 'pdl/library/widgets.js');
  const html = nav.run(`
    PDL_COMPONENTS.calendar({
      anchor: new Date(2027, 0, 1, 12).getTime(),
      value: new Date(2027, 0, 2, 12).getTime(),
      today: new Date(2027, 0, 1, 12).getTime(),
      mode: 'month',
      marks: [{ at: new Date(2027, 0, 2, 12).getTime() }],
      highlights: [
        { at: new Date(2027, 0, 1, 12).getTime(), count: 1, span: 'start' },
        { at: new Date(2027, 0, 2, 12).getTime(), count: 1, span: 'mid' },
        { at: new Date(2027, 0, 3, 12).getTime(), count: 1, span: 'end' },
      ],
      act: 'plugin:schedule/hlSchedDay',
      args: {},
    })
  `) as string;
  assert.match(html, /aria-label="2027\/1\/1 · 1 项日程"[^>]*data-marked="true" data-span="start"/);
  assert.match(html, /aria-label="2027\/1\/2 · 1 项日程 · 1 次" aria-pressed="true"[^>]*data-marked="true" data-span="mid"/);
  assert.match(html, /aria-label="2027\/1\/3 · 1 项日程"[^>]*data-marked="true" data-span="end"/);

  // chat-<topicId>?tab=<tabId> opens the topic and activates the workbench panel tab.
  nav.run(`
    const openedTabs = [];
    const openedTopics = [];
    ENGINE_PARTS.openTab = (where, id) => openedTabs.push([where, id]);
    hlPanelViewAllowed = (id) => id === 'travel';
    hlEffectiveMain = () => 'chat';
    A.hlTopic = ({ id, after }) => { openedTopics.push(id); HL.topic = { id }; after?.(); };
    hlOpen('chat-top_trip?tab=travel');
    globalThis.__tabNavResult = { openedTopics, openedTabs };
  `);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalThis.__tabNavResult)')), {
    openedTopics: ['top_trip'],
    openedTabs: [['panel', 'travel']],
  });
});

test('ops panels omit explanatory prose and redundant filter labels, and align waterfall heading and recovery settings', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/format.js', 'pdl/library/icons.js', 'pdl/library/identity.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js',
    'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/blocks.js', 'pdl/library/rows.js', 'pdl/library/charts.js', 'pdl/library/label-search.js');
  nav.run(`
    Object.assign(PDL_VIEWS, pdl.views);
    Object.assign(PDL_ROWS, pdl.rows);
    HL.members = [];
    HL.topics = [];
    HLP.adapters = [];
    let currentMetrics = {
      collecting: true,
      count: 100,
      first: Date.now() - 60000,
      last: Date.now(),
      capped: true,
      dropped: 3,
      groups: [{
        key: 'GET /api/topics',
        workload: 'local',
        count: 12,
        p95: 8.5,
        p99: 11.2,
        first: Date.now() - 60000,
        last: Date.now(),
        reference: { count: 2, low: null, high: null },
        slow: [{ id: 1, at: Date.now(), ms: 11.2, status: 200, trace: 'tr1/sp1' }],
      }],
    };
    globalThis.__setMetricsCollecting = (collecting) => { currentMetrics = { ...currentMetrics, collecting }; };
    S.page = 'ops';
    globalThis.hlViewShown = (k) => k === 'ops';
    globalThis.render = () => {};
    globalThis.fetch = (path) => {
      if (String(path).startsWith('/api/ops/metrics')) return Promise.resolve({ ok: true, json: () => Promise.resolve(currentMetrics) });
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    };
    globalThis.setInterval = () => 1;
    globalThis.clearInterval = () => {};
    globalThis.performance = { now: () => 0, timeOrigin: 0 };
    globalThis.hlFetch = (method, path) => {
      if (path === '/api/config?scope=plugin:ops') return Promise.resolve({
        groups: [{ fields: [{ key: 'metrics', value: true }, { key: 'trace', value: true }, { key: 'otlpEndpoint', value: '' }] }],
      });
      if (path.startsWith('/api/ops/usage')) return Promise.resolve({
        range: { from: '2026-11-26', to: '2026-12-02', timeZone: 'America/Los_Angeles' },
        choices: { client: [], model: [], member: [], topic: [], day: [] },
        unrecordedClient: { turns: 57, lastDay: '2026-11-29' },
        total: { turns: 60, coverage: { any: 60, inputTokens: 60, outputTokens: 60, cachedReadTokens: 60, cachedWriteTokens: 0, cacheHitRate: 60 }, inputTokens: 1000, outputTokens: 200, cachedReadTokens: 500, cachedWriteTokens: null, cacheHitRate: 0.5 },
        groups: [{ id: '', turns: 57, coverage: { any: 57, inputTokens: 57, outputTokens: 57, cachedReadTokens: 57, cachedWriteTokens: 0, cacheHitRate: 57 }, inputTokens: 900, outputTokens: 180, cachedReadTokens: 450, cachedWriteTokens: null, cacheHitRate: 0.5 }],
      });
      if (path.startsWith('/api/ops/traces')) return Promise.resolve([]);
      if (path === '/api/recovery') return Promise.resolve({ outage: false, lastProbeAt: Date.now(), nextProbeAt: null, items: [] });
      return Promise.resolve({});
    };
  `);
  mountConsolePlugin(nav, 'ops');
  mountConsolePlugin(nav, 'recovery');
  await nav.run("(PLUG_INDEX.get('ops').ui.update(), PLUG_INDEX.get('recovery').ui.update(), new Promise(r => setTimeout(r, 10)))");

  const usageHtml = nav.run("pdlViewOf('ops.usage', VM['plugin:ops/summary']())") as string;
  assert.match(usageHtml, /id="usage-period"/);
  assert.match(usageHtml, /id="usage-group"/);
  assert.doesNotMatch(usageHtml, /<label[^>]*for="usage-period"|<label[^>]*for="usage-group"|回合缺少会话编号|Token 数按已报告字段求和/);

  await nav.run("(A['plugin:ops/tab']({ v: 'performance' }), PLUG_INDEX.get('ops').ui.update(), PLUG_INDEX.get('recovery').ui.update(), new Promise(r => setTimeout(r, 10)))");
  const metricsHtml = nav.run("pdlViewOf('metrics.recent', VM['plugin:ops/recent']())") as string;
  assert.doesNotMatch(metricsHtml, /正在采集|实际覆盖 12\/|按宿主处理耗时的 P95 排序|参考区间取同组此前至少 20 个观测/);
  assert.doesNotMatch(metricsHtml, /<p class="vw-meta">\* 样本较少|<div class="vw-meta">\* 样本较少/);
  assert.match(metricsHtml, /本次采集期间有 3 个观测未能入库/);
  assert.match(metricsHtml, /50,000/);

  await nav.run("(__setMetricsCollecting(false), A['plugin:ops/metricsRefresh'](), new Promise(r => setTimeout(r, 10)))");
  const metricsStoppedHtml = nav.run("pdlViewOf('metrics.recent', VM['plugin:ops/recent']())") as string;
  assert.match(metricsStoppedHtml, /采集已停用/);

  const waterfallHtml = nav.run("pdlViewOf('trace.waterfall', VM['plugin:ops/page']())") as string;
  assert.match(waterfallHtml, /<section class="section">[\s\S]*<h2 class="section-title">单次瀑布图/);
  assert.doesNotMatch(waterfallHtml, /class="page-head"/);

  const recoveryHtml = nav.run("pdlViewOf('ops.recovery', VM['plugin:recovery/status']())") as string;
  assert.match(recoveryHtml, /<section class="section">[\s\S]*<h2 class="section-title">异常恢复（全局）/);
  assert.match(recoveryHtml, /class="group"[\s\S]*网络状态[\s\S]*未处于恢复等待/);
  assert.doesNotMatch(recoveryHtml, /class="kvg"/);

  const waterfallRowsHtml = nav.run(`PDL_COMPONENTS.waterfall({
    label: '单次瀑布图',
    items: [
      { label: 'GET /api/topics/:id/participants', depth: 0, offset: 0, width: 1, value: '1.4 ms', detail: 'host · +0.0 ms · http.server' },
      { label: 'member.contextMark · handoff', depth: 2, offset: 0.5, width: 0.1, value: '0.0 ms', detail: '' },
    ],
  })`) as string;
  assert.match(waterfallRowsHtml, /<li data-tip="GET \/api\/topics\/:id\/participants\nhost · \+0\.0 ms · http\.server"><span class="waterfall-label pdl-ellipsis" style="--depth:0">GET \/api\/topics\/:id\/participants<\/span>/);
  assert.match(waterfallRowsHtml, /<li data-tip="member\.contextMark · handoff"><span class="waterfall-label pdl-ellipsis" style="--depth:2">member\.contextMark · handoff<\/span>/);
  const widgetsCss = read('pdl/library/css/widgets.css');
  assert.match(widgetsCss, /\.waterfall-label\s*\{\s*padding-inline-start:/);
  assert.doesNotMatch(widgetsCss, /\.waterfall-label\s*\{[^}]*overflow-wrap:\s*anywhere/);
});

test('core pages fold instructional copy into help tips, keep section heads valid, and give standalone kv blocks the group surface', async () => {
  // 1. Core views move instructional text(meta) into help tips rather than bare body copy.
  const systemDataDir = pdl.views['page.system'].blocks[2];
  const systemStorage = pdl.views['page.system'].blocks[3];
  assert.equal(systemDataDir.help, '$.storageBehavior');
  assert.equal(systemDataDir.blocks.some((b: { type?: string; variant?: string }) => b.type === 'text' && b.variant === 'meta'), false);
  assert.equal(systemStorage.help, 't:hl.pdl.s115');
  assert.equal(systemStorage.blocks.some((b: { type?: string; variant?: string }) => b.type === 'text' && b.variant === 'meta'), false);

  const rulesSection = promptPdl.views['prompt.rules'].blocks[1];
  const rulesLabel = rulesSection.blocks.find((b: { type?: string }) => b.type === 'label');
  assert.equal(rulesLabel.help, '$.stage.help');
  assert.equal(rulesSection.blocks.some((b: { type?: string; variant?: string }) => b.type === 'text' && b.variant === 'meta'), false);

  assert.equal(pdl.views['dlg.hlClients'].help, 't:hl.pdl.s137');
  assert.equal(pdl.views['dlg.hlClients'].blocks.some((b: { type?: string; variant?: string }) => b.type === 'text' && b.variant === 'meta'), false);
  assert.equal(pdl.views['dlg.hlMove'].help, 't:hl.move.hint');
  assert.equal(pdl.views['dlg.hlMove'].blocks.some((b: { type?: string; variant?: string }) => b.type === 'text' && b.variant === 'meta'), false);

  // 2. The prompt rules VM populates stage.help and dialogOf forwards help for dlg.hlClients / dlg.hlMove.
  const nav = consoleNav(true);
  mountConsolePlugin(nav, 'prompt');
  nav.run(`
    Object.assign(PDL_VIEWS, ${JSON.stringify({ 'dlg.hlClients': pdl.views['dlg.hlClients'], 'dlg.hlMove': pdl.views['dlg.hlMove'] })});
    const hooks = [{ name: 'session.init', group: '会话', title: '会话开始', about: '新会话首轮前注入', by: [] }];
    hlFetch = (method, path) => {
      if (method === 'GET' && path === '/api/hooks') return Promise.resolve(hooks);
      if (method === 'GET' && path === '/api/instances/start-input') return Promise.resolve({ byPlugin: {} });
      return Promise.reject(new Error('unexpected ' + method + ' ' + path));
    };
  `);
  nav.run('render = () => {};');
  openConsoleAddress(nav, 'rules');
  await flushConsolePromises();
  assert.equal(nav.run("VM['plugin:prompt/rules']().stage.help"), '新会话首轮前注入 (session.init)');
  assert.equal(nav.run("'when' in VM['plugin:prompt/rules']().stage || 'code' in VM['plugin:prompt/rules']().stage"), false);
  assert.equal(nav.run("dialogOf({ kind: 'hlClients' }).help"), tZh('t:hl.pdl.s137'));
  assert.equal(nav.run("dialogOf({ kind: 'hlMove', title: '移动' }).help"), tZh('t:hl.move.hint'));

  // 3. No page-level head (without variant) is nested inside dialog/popup views or sub-containers in theme.json or built-in plugins.
  const forbiddenParents = new Set(['section', 'box', 'disclosure', 'fold', 'dialog', 'pop', 'form', 'result', 'list', 'each', 'settings']);
  function findNestedPageHeads(view: any, viewId: string, scope: string): string[] {
    const hits: string[] = [];
    const rootContext = viewId.startsWith('dlg.') || Boolean(view?.popup) ? 'dialog' : '';
    function walk(node: any, inBody: string, path: string) {
      if (Array.isArray(node)) { node.forEach((n, i) => walk(n, inBody, `${path}[${i}]`)); return; }
      if (!node || typeof node !== 'object') return;
      if (node.type === 'head' && !node.variant && inBody) {
        hits.push(`${scope}:${viewId}${path}:${inBody}`);
      }
      const next = typeof node.type === 'string' && forbiddenParents.has(node.type) ? node.type : inBody;
      for (const [k, v] of Object.entries(node)) walk(v, next, `${path}.${k}`);
    }
    walk(view, rootContext, '');
    return hits;
  }

  // Verify the heading scanner itself against positive and negative cases (including dialog roots, fold blocks, and repeated nested heads).
  const pageHead = { type: 'head', title: '页面标题' };
  assert.deepEqual(findNestedPageHeads({ blocks: [pageHead] }, 'page.root', 'theme'), []);
  assert.deepEqual(findNestedPageHeads({ blocks: [{ type: 'split', left: [pageHead], right: [pageHead] }] }, 'page.split', 'theme'), []);
  assert.deepEqual(findNestedPageHeads({ blocks: [{ type: 'section', title: '小节', blocks: [pageHead] }] }, 'page.section', 'theme'), ['theme:page.section.blocks[0].blocks[0]:section']);
  assert.deepEqual(findNestedPageHeads({ title: '弹窗', blocks: [pageHead] }, 'dlg.root', 'theme'), ['theme:dlg.root.blocks[0]:dialog']);
  assert.deepEqual(findNestedPageHeads({ popup: 'probe', blocks: [pageHead] }, 'probe.pop', 'plugin'), ['plugin:probe.pop.blocks[0]:dialog']);
  assert.deepEqual(findNestedPageHeads({ blocks: [{ type: 'fold', key: 'probe', height: 'm', blocks: [pageHead] }] }, 'page.fold', 'plugin'), ['plugin:page.fold.blocks[0].blocks[0]:fold']);
  assert.deepEqual(
    findNestedPageHeads({ blocks: [{ type: 'box', blocks: [{ type: 'head', title: 't:ops.trace.title' }, { type: 'head', title: '第二个违规标题' }] }] }, 'trace.waterfall', 'ops'),
    ['ops:trace.waterfall.blocks[0].blocks[0]:box', 'ops:trace.waterfall.blocks[0].blocks[1]:box'],
  );

  const nestedHeads: string[] = [];
  for (const [id, view] of Object.entries(pdl.views)) nestedHeads.push(...findNestedPageHeads(view, id, 'theme'));
  const pluginsRoot = new URL('../src/plugins/', import.meta.url);
  for (const dir of readdirSync(pluginsRoot, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const pdlUrl = new URL(`${dir.name}/console/pdl.json`, pluginsRoot);
    if (!existsSync(pdlUrl)) continue;
    const frag = JSON.parse(readFileSync(pdlUrl, 'utf8'));
    for (const [id, view] of Object.entries(frag.views || {})) nestedHeads.push(...findNestedPageHeads(view, id, dir.name));
  }
  assert.deepEqual(nestedHeads, []);

  // 4. workbench/tweaks CSS give .kvg the unified --surf-group surface by default and strip it inside nested/surface containers.
  const workbenchCss = read('pdl/library/css/workbench.css');
  const tweaksCss = read('pdl/library/css/tweaks.css');
  assert.match(workbenchCss, /\.kvg\s*\{\s*padding:\s*var\(--sp-m\);\s*border-radius:\s*var\(--r-l\);\s*background:\s*var\(--surf-group\);\s*\}/);
  assert.match(workbenchCss, /:is\(\.vw-card, \.dialog, \.dialog-body, \.lr-more, \.ws-fold-b, \.vw-expand, \.group, \.notice, \.letter, \.pop\) \.kvg:not\(\.kvg-group\)\s*\{\s*padding:\s*0;\s*border-radius:\s*0;\s*background:\s*none;\s*\}/);
  assert.match(tweaksCss, /\.t-lines \.group, \.t-lines \.kvg,/);
  assert.match(tweaksCss, /\.t-lines :is\(\.vw-card, \.dialog, \.dialog-body, \.lr-more, \.ws-fold-b, \.vw-expand, \.group, \.notice, \.letter, \.pop\) \.kvg:not\(\.kvg-group\)\s*\{\s*box-shadow:\s*none;\s*\}/);
});

test('topic header title supports inline editing with Enter/blur save, Esc cancel, empty restore and archived disable', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/icons.js', 'pdl/library/identity.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js',
    'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/blocks.js', 'pdl/library/rows.js');
  nav.run(`
    Object.assign(PDL_VIEWS, pdl.views);
    Object.assign(PDL_ROWS, pdl.rows);
    const topic = { id: 'top_ie', title: '原始标题', view: null, archivedAt: null };
    fixtureTopics([topic]);
    HL.topic = { id: topic.id, text: '', messages: [], live: {}, turns: {}, unread: [], attach: [], openFloors: new Set(), expandedRetries: new Set() };
    hlMainReset(topic.id);
    ENGINE_PARTS.tabVisible = () => [];
    hlPanelApplyTopic(topic.id);
    globalThis.render = () => {};
    globalThis.__patches = [];
    globalThis.__dialogs = [];
    dialog = (d) => { globalThis.__dialogs.push(d); };
    hlFetch = async (method, path, body) => {
      globalThis.__patches.push({ method, path, body });
      if (method === 'PATCH' && path === '/api/topics/top_ie' && body?.title) topic.title = body.title;
      return { ok: true };
    };
  `);

  const initialHtml = nav.run("pdlView('topic.header')") as string;
  assert.match(initialHtml, /data-act="inlineEditStart"/);
  assert.match(initialHtml, /data-key="topic-head:top_ie"/);

  // Enter edit mode -> renders inline input without opening modal dialog.
  nav.run("A.inlineEditStart({ key: 'topic-head:top_ie' });");
  const editHtml = nav.run("pdlView('topic.header')") as string;
  assert.match(editHtml, /class="chat-title inline-edit"/);
  assert.match(editHtml, /class="input inline-edit-input input-title"/);
  assert.equal(nav.run("globalThis.__dialogs.length"), 0);

  // Esc cancels without sending PATCH and exits editing.
  nav.run("A.inlineEditCancel({ key: 'topic-head:top_ie' }, { value: '放弃的标题', dataset: { ieKey: 'topic-head:top_ie' } });");
  assert.equal(nav.run("inlineEditState('topic-head:top_ie')"), null);
  assert.equal(nav.run("globalThis.__patches.length"), 0);
  assert.match(nav.run("pdlView('topic.header')") as string, /原始标题/);

  // Empty/whitespace submit restores original title without PATCH.
  nav.run("A.inlineEditStart({ key: 'topic-head:top_ie' });");
  nav.run("A.inlineEditCommit({ key: 'topic-head:top_ie' }, { value: '   ', dataset: { ieKey: 'topic-head:top_ie' } });");
  assert.equal(nav.run("inlineEditState('topic-head:top_ie')"), null);
  assert.equal(nav.run("globalThis.__patches.length"), 0);

  // Unchanged title does not PATCH.
  nav.run("A.inlineEditStart({ key: 'topic-head:top_ie' });");
  nav.run("A.inlineEditCommit({ key: 'topic-head:top_ie' }, { value: '原始标题', dataset: { ieKey: 'topic-head:top_ie' } });");
  assert.equal(nav.run("globalThis.__patches.length"), 0);

  // Enter saves new title via PATCH.
  nav.run("A.inlineEditStart({ key: 'topic-head:top_ie' });");
  await nav.run("A.inlineEditCommit({ key: 'topic-head:top_ie' }, { value: '  新标题一  ', dataset: { ieKey: 'topic-head:top_ie' } }); new Promise(r => setTimeout(r, 0));");
  assert.equal(nav.run("inlineEditState('topic-head:top_ie')"), null);
  assert.deepEqual(JSON.parse(nav.run("JSON.stringify(globalThis.__patches)") as string), [
    { method: 'PATCH', path: '/api/topics/top_ie', body: { title: '新标题一' } },
  ]);

  // Blur auto-saves new title via PATCH.
  nav.run("pdlView('topic.header'); A.inlineEditStart({ key: 'topic-head:top_ie' });");
  await nav.run("A.inlineEditBlur({ key: 'topic-head:top_ie' }, { value: '失焦保存标题', dataset: { ieKey: 'topic-head:top_ie' } }); new Promise(r => setTimeout(r, 0));");
  assert.deepEqual(JSON.parse(nav.run("JSON.stringify(globalThis.__patches)") as string), [
    { method: 'PATCH', path: '/api/topics/top_ie', body: { title: '新标题一' } },
    { method: 'PATCH', path: '/api/topics/top_ie', body: { title: '失焦保存标题' } },
  ]);

  // Archived topic renders static span without edit trigger.
  nav.run("hlTopic('top_ie').archivedAt = 12345;");
  const archivedHtml = nav.run("pdlView('topic.header')") as string;
  assert.match(archivedHtml, /<span class="chat-title" data-title>失焦保存标题<\/span>/);
  assert.doesNotMatch(archivedHtml, /data-act="inlineEditStart"/);
});

test('topic tree, file tree, custom theme and overview summary edit inline without modal dialogs', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/theme.js', 'pdl/engine/pdl-doc.js', 'pdl/library/icons.js', 'pdl/library/identity.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js',
    'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/blocks.js', 'pdl/library/rows.js');
  nav.run(`
    pdlThemeLoad({ frags: pdl.frags, views: pdl.views, rows: pdl.rows }, {});
    const topic = { id: 'top_row', title: '导航主题', tags: [], view: null, archivedAt: null };
    fixtureTopics([topic]);
    HL.topic = { id: topic.id, text: '', messages: [], live: {}, turns: {}, unread: [], attach: [], openFloors: new Set(), expandedRetries: new Set() };
    hlMainReset(topic.id);
    HL.about = { id: topic.id, about: { summary: '旧摘要内容', topic: { refs: [] }, refs: [], topicRefs: [], referencedBy: [], above: [] } };
    globalThis.render = () => {};
    globalThis.__calls = [];
    globalThis.__dialogs = [];
    dialog = (d) => { globalThis.__dialogs.push(d); };
    hlFetch = async (method, path, body) => {
      if (method === 'GET' && path.endsWith('/roots')) {
        return [{ root: '0', name: '主题目录', dir: '', canEdit: false, canMkdir: true }];
      }
      if (method === 'GET' && path.includes('/files?')) {
        return [
          { name: 'notes.md', path: 'notes.md', fullPath: 'notes.md', dir: false, size: 42, canEdit: true, canMkdir: false },
          { name: 'docs', path: 'docs', fullPath: 'docs', dir: true, canEdit: true, canMkdir: true }
        ];
      }
      globalThis.__calls.push({ method, path, body });
      if (method === 'PUT' && path.endsWith('/summary')) HL.about.about.summary = body.text;
      return { ok: true };
    };
    hlAboutRead = async () => {};
  `);
  mountConsolePlugin(nav, 'works');
  nav.run(`
    treeFoldSet('hl-files', '0:', true);
    S.treeLoaded['hl-files'] = { '0:': true };
  `);

  // 1. Topic tree row rename edits inline (no dialog).
  nav.run("pdlView('nav.topics'); A.hlRename({ id: 'top_row' });");
  assert.equal(nav.run("globalThis.__dialogs.length"), 0);
  const treeEditHtml = nav.run("pdlView('nav.topics')") as string;
  assert.match(treeEditHtml, /data-editing="true"/);
  assert.match(treeEditHtml, /data-ie-key="topic:top_row"/);
  await nav.run("A.inlineEditCommit({ key: 'topic:top_row' }, { value: '行内新标题', dataset: { ieKey: 'topic:top_row' } }); new Promise(r => setTimeout(r, 0));");
  assert.deepEqual(JSON.parse(nav.run("JSON.stringify(globalThis.__calls)") as string).at(-1), {
    method: 'PATCH', path: '/api/topics/top_row', body: { title: '行内新标题' }
  });

  // 2. File tree rename edits inline with selectStem for files and full select for folders; mkdir still opens dialog.
  nav.run(`
    const filesDecl = PDL_VIEWS['ws.files'].blocks.find(b => b.type === 'panes').panes[0].blocks[0];
    globalThis.__filesHtml = () => { const vm = VM['plugin:works/hlFiles'](); return PDL_BLOCKS.tree(filesDecl, vm, vm); };
    globalThis.__filesHtml();
  `);
  await flushConsolePromises();
  nav.run(`
    globalThis.__filesHtml();
    A['plugin:works/hlFileTreeAction']({ op: 'rename', k: '0:notes.md' });
  `);
  assert.equal(nav.run("globalThis.__dialogs.length"), 0);
  assert.equal(nav.run("inlineEditState('file:0:notes.md')?.selectStem"), true);
  assert.match(nav.run("globalThis.__filesHtml()") as string, /data-ie-key="file:0:notes\.md"/);
  await nav.run("A.inlineEditCommit({ key: 'file:0:notes.md' }, { value: 'guide.md', dataset: { ieKey: 'file:0:notes.md' } }); new Promise(r => setTimeout(r, 0));");
  assert.deepEqual(JSON.parse(nav.run("JSON.stringify(globalThis.__calls)") as string).at(-1), {
    method: 'POST', path: '/api/topics/top_row/files/rename', body: { root: '0', path: 'notes.md', name: 'guide.md' }
  });

  nav.run("A['plugin:works/hlFileTreeAction']({ op: 'rename', k: '0:docs' });");
  assert.equal(nav.run("inlineEditState('file:0:docs')?.selectStem"), false);
  nav.run("A.inlineEditCancel({ key: 'file:0:docs' });");
  nav.run("A['plugin:works/hlFileTreeAction']({ op: 'mkdir', k: '0:docs' });");
  assert.equal(nav.run("globalThis.__dialogs.length"), 1, 'mkdir still opens a dialog');

  // 3. Overview summary edits inline in the summary section (no dialog).
  nav.run("A.hlOverviewEditSummary();");
  assert.equal(nav.run("globalThis.__dialogs.length"), 1, 'overview summary edit opens no new dialog');
  const overviewEditHtml = nav.run("pdlView('ws.overview')") as string;
  assert.match(overviewEditHtml, /<textarea[^>]*id="hl-ov-summary"/);
  assert.match(overviewEditHtml, /data-act="hlOverviewSaveSummary"/);
  assert.match(overviewEditHtml, /data-act="hlOverviewCancelSummary"/);
  nav.run("INPUTS.hlOverviewSummary({ target: { value: '更新后的原地摘要' } });");
  await nav.run("A.hlOverviewSaveSummary();");
  assert.deepEqual(JSON.parse(nav.run("JSON.stringify(globalThis.__calls)") as string).at(-1), {
    method: 'PUT', path: '/api/topics/top_row/summary', body: { text: '更新后的原地摘要' }
  });
  assert.equal(nav.run("VM.hlOverview().editingSummary"), false);

  // 4. Custom theme rename edits inline via ENT.theme (no dialog).
  nav.run(`
    S.style = {};
    S.pdlPalette = 'light';
    const customThemes = { active: 'c1', customs: [{ id: 'c1', name: '我的主题', palette: 'light', skin: 'default', full: {}, base: {} }] };
    pdlThemes = () => customThemes;
    pdlThemesSave = (t) => { globalThis.__savedThemeName = t.customs[0].name; };
    const themesList = PDL_VIEWS['page.theme'].blocks.find(b => b.blocks?.some(c => c.id === 'pdl-themes')).blocks[0];
    globalThis.__themesHtml = () => { const vm = VM.hlTheme(); return PDL_BLOCKS.list(themesList, vm, vm); };
    globalThis.__themesHtml();
    A.rename({ entity: 'theme', id: 'c1' });
  `);
  assert.equal(nav.run("globalThis.__dialogs.length"), 1, 'custom theme rename opens no dialog');
  assert.match(nav.run("globalThis.__themesHtml()") as string, /data-ie-key="theme:c1"/);
  nav.run("A.inlineEditCommit({ key: 'theme:c1' }, { value: '深夜新主题', dataset: { ieKey: 'theme:c1' } });");
  assert.equal(nav.run("globalThis.__savedThemeName"), '深夜新主题');
});

test('sidebar topic row menu includes settings and loads/updates caps for non-current topics', async () => {
  const rowItems = pdl.frags.topicRowActions[0].items as { act?: string; label?: string; when?: string; args?: Record<string, string> }[];
  const setItem = rowItems.find((item) => item.act === 'hlTopicSet');
  assert.deepEqual(setItem, { label: 't:hl.pdl.s195', act: 'hlTopicSet', args: { id: '@id' }, when: '!@archived' });

  const nav = consoleNav(true);
  nav.run(`
    const cur = { id: 'top_cur', title: '当前', tags: [], members: [], archivedAt: null };
    const other = { id: 'top_other', title: '别的父题', tags: ['ops'], members: [], archivedAt: null };
    fixtureTopics([cur, other]);
    HL.topic = { id: cur.id };
    HL.about = { id: cur.id, about: { topic: cur, summary: '', above: [], refs: [], topicRefs: [], referencedBy: [] }, caps: [{ id: 'skill:cur', title: 'cur', group: 'Skill', on: true, own: null }], roots: [] };
    globalThis.__capCalls = [];
    let otherCaps = [{ id: 'skill:travel', title: 'travel', about: '旅行', group: 'Skill', on: true, own: null }];
    globalThis.hlFetch = (method, path, body) => {
      __capCalls.push([method, path, body ?? null]);
      if (method === 'GET' && path === '/api/topics/top_other/caps') return Promise.resolve(otherCaps.slice());
      if (method === 'PUT' && path === '/api/topics/top_other/caps') {
        otherCaps = [{ ...otherCaps[0], on: body.on === null ? true : body.on, own: body.on }];
        return Promise.resolve({ ok: true });
      }
      return Promise.resolve({});
    };
    A.hlTopicSet({ id: 'top_other' });
  `);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(__capCalls)')), [['GET', '/api/topics/top_other/caps', null]]);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(VM.hlTopicSet().tabs)')), [
    { v: 'basic', label: '基本' },
    { v: 'g:Skill', label: 'Skill' },
  ]);

  nav.run("A.hlTsTab({ v: 'g:Skill' }); A.hlCapToggle({ id: 'skill:travel' });");
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(__capCalls.slice(1))')), [
    ['PUT', '/api/topics/top_other/caps', { id: 'skill:travel', on: false }],
    ['GET', '/api/topics/top_other/caps', null],
  ]);
  assert.equal(nav.run('VM.hlTopicSet().capGroups[0].items[0].on'), false);
  assert.equal(nav.run('VM.hlTopicSet().capGroups[0].items[0].reset'), true);

  nav.run("A.hlCapReset({ id: 'skill:travel' });");
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(__capCalls.slice(3))')), [
    ['PUT', '/api/topics/top_other/caps', { id: 'skill:travel', on: null }],
    ['GET', '/api/topics/top_other/caps', null],
  ]);
  assert.equal(nav.run('VM.hlTopicSet().capGroups[0].items[0].reset'), false);
});

test('multi-select member picker renders removable chips and an add trigger without losing empty hint', () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/registry.js', 'pdl/library/format.js', 'pdl/library/icons.js', 'pdl/library/identity.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js', 'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/blocks.js');
  nav.run(`
    HL.members = [
      { id: 'mem_a', name: 'Alpha', handle: 'alpha', adapter: 'echo', enabled: true, canReceive: true },
      { id: 'mem_b', name: 'Beta', handle: 'beta', adapter: 'echo', enabled: true, canReceive: true },
    ];
    const t = { id: 'top_m', title: '成员测试', tags: [], members: [], defaultMember: '', archivedAt: null };
    fixtureTopics([t]);
    HL.topic = { id: t.id, live: {} };
    HL.about = { id: t.id, about: { topic: t, summary: '', above: [], refs: [], topicRefs: [], referencedBy: [] }, caps: [], roots: [] };
    HU.topicSet = { id: t.id, tab: 'basic', title: t.title, parentId: '', tags: '', members: [], defaultMember: '', caps: [] };
    globalThis.__memberCtl = pdl.views['dlg.hlTopicSet'].blocks[1].blocks[7].items[0];
  `);
  const emptyHtml = nav.run('pvControl(__memberCtl, {}, VM.hlTopicSet())') as string;
  assert.match(emptyHtml, /class="chips tag-ed"/);
  assert.match(emptyHtml, /class="faint chip-empty">不限制（所有成员）<\/span>/);
  assert.match(emptyHtml, /id="hl-ts-members"[^>]*data-for="hl-ts-members"[^>]*aria-haspopup="menu"/);
  assert.doesNotMatch(emptyHtml, /class="chip"/);

  nav.run("A.hlTsMember({ id: 'mem_a' });");
  const onePickedHtml = nav.run('pvControl(__memberCtl, {}, VM.hlTopicSet())') as string;
  assert.doesNotMatch(onePickedHtml, /chip-empty/);
  assert.equal((onePickedHtml.match(/class="chip"/g) ?? []).length, 1);
  assert.match(onePickedHtml, /Alpha[\s\S]*class="chip-x" data-act="selToggle"/);
  assert.match(onePickedHtml, /data-act="selOpen"/);
  assert.doesNotMatch(onePickedHtml, /id="hl-ts-members"[^>]*disabled/);

  nav.run("globalThis.menuAnchor = () => {}; A.selOpen({ for: 'hl-ts-members' }, {});");
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(S.menu.items.map((x) => x.label))')), ['Beta @beta']);

  nav.run("A.selToggle({ for: 'hl-ts-members', v: 'mem_b' });");
  assert.equal(nav.run('S.menu'), null, 'menu closes automatically once all options are selected');
  const allPickedHtml = nav.run('pvControl(__memberCtl, {}, VM.hlTopicSet())') as string;
  assert.equal((allPickedHtml.match(/class="chip"/g) ?? []).length, 2);
  assert.match(allPickedHtml, /id="hl-ts-members"[^>]*disabled/);

  nav.run("A.selToggle({ for: 'hl-ts-members', v: 'mem_a' });");
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(HU.topicSet.members)')), ['mem_b']);
  nav.run("A.selToggle({ for: 'hl-ts-members', v: 'mem_b' });");
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(HU.topicSet.members)')), []);
  const restoredHtml = nav.run('pvControl(__memberCtl, {}, VM.hlTopicSet())') as string;
  assert.match(restoredHtml, /class="faint chip-empty">不限制（所有成员）<\/span>/);
});

test('message actions render in a sticky rail with context-host metadata and danger delete styling', () => {
  const nav = consoleNav(true);
  nav.load(
    'pdl/engine/pdl-doc.js',
    'pdl/library/icons.js',
    'pdl/library/buttons.js',
    'pdl/library/feedback.js',
    'pdl/library/tabs.js',
    'pdl/library/capsules.js',
    'pdl/library/message.js',
    'pdl/library/page.js',
    'pdl/library/blocks.js',
  );
  nav.run(`
    PDL_SLOTS['chat.msg'] = pdlClone(pdl.slots['chat.msg']);
    Object.assign(PDL_NODES, pdlClone(pdl.nodes));
    pdlEntryReset();
    pdlBaseTake();
    globalThis.landed = () => false;
  `);

  const peerHtml = nav.run(`
    pvNode(PDL_NODES['chat.node/peer'], {
      mid: 'msg_peer_1',
      from: { kind: 'member', id: 'echo' },
      time: '03:20',
      segs: [{ html: '<p>正文</p>' }],
      actx: { mid: 'msg_peer_1', archived: false, running: false, canReply: true, canPromote: true, canStop: false },
    }, {})
  `) as string;
  assert.match(peerHtml, /class="msg peer-msg"[^>]*data-context-host/);
  assert.match(peerHtml, /class="stream-message-actions-rail theirs"><div class="stream-message-actions theirs"[^>]*data-context-actions/);
  assert.match(peerHtml, /class="btn btn-sm btn-icon danger"[^>]*data-act="hlMsgDelete"/);

  const typingHtml = nav.run(`
    pvNode(PDL_NODES['chat.node/typing'], {
      mid: 'msg_live_1',
      from: { kind: 'member', id: 'echo' },
      time: '03:21',
      segs: [{ html: '<p>流式输出</p>' }],
      actx: { mid: 'msg_live_1', memberId: 'echo', archived: false, running: true, canReply: false, canPromote: false, canStop: true },
    }, {})
  `) as string;
  assert.match(typingHtml, /class="stream-message-actions-rail theirs"><div class="stream-message-actions theirs"[^>]*data-context-actions/);
  assert.match(typingHtml, /data-act="hlStopOne"[^>]*data-id="echo"/);

  const mineHtml = nav.run(`
    msgFrame({
      frame: 'msg', side: 'right', surface: 'bubble', mid: 'msg_mine_1', time: '03:22',
      body: '<div class="msg-body"><p>好</p></div>',
      acts: '<div class="stream-message-actions mine" data-context-actions></div>',
    })
  `) as string;
  assert.match(mineHtml, /class="msg user-msg"[^>]*data-context-host/);
  assert.match(mineHtml, /class="stream-message-actions-rail mine"><div class="stream-message-actions mine" data-context-actions><\/div><\/div>/);

  const outgoingHtml = nav.run(`
    msgFrame({
      frame: 'msg', side: 'left', surface: 'bar', mid: 'msg_out_1', time: '03:23',
      from: { kind: 'member', id: 'echo' },
      via: { dir: 'out', title: '目标', summary: '已交办' },
      acts: '<div class="stream-message-actions theirs" data-context-actions></div>',
    })
  `) as string;
  assert.match(outgoingHtml, /class="msg peer-msg"[^>]*data-context-host/);
  assert.doesNotMatch(outgoingHtml, /stream-message-actions-rail/);
  assert.match(outgoingHtml, /class="author-row">[\s\S]*class="stream-message-actions theirs" data-context-actions/);

  const partsCss = read('pdl/library/css/parts.css');
  assert.match(partsCss, /\.stream-message-actions-rail\s*\{[^}]*position:\s*absolute;[^}]*top:\s*0;[^}]*bottom:\s*0;/);
  assert.match(partsCss, /\.stream-message-actions\s*\{[^}]*position:\s*sticky;[^}]*top:\s*var\(--sp-m\);/);
  assert.doesNotMatch(partsCss, /--msg-body/);
});

test('contextmenu builds menu items from context-actions toolbar and yields to links, media, inputs and active selections', () => {
  const nav = consoleNav(true);
  let ctxListener: ((e: Record<string, unknown>) => void) | null = null;
  let activeSelection: {
    isCollapsed: boolean;
    rangeCount: number;
    toString(): string;
    getRangeAt(): { intersectsNode(n: unknown): boolean };
  } | null = null;
  nav.run(`
    S.popOrder = [];
    S.editLayout = false;
    S.menu = null;
    globalThis.__anchored = null;
    globalThis.__renders = 0;
    menuAnchor = (el) => { globalThis.__anchored = el; };
    render = () => { globalThis.__renders += 1; };
    A.menu = (args, spot) => { globalThis.__declMenu = { args, spot }; };
  `);
  const bindHooks = nav.run(`(captureCtx, getSel) => {
    const _add = document.addEventListener.bind(document);
    document.addEventListener = (type, fn, opts) => {
      if (type === 'contextmenu') captureCtx(fn);
      return _add(type, fn, opts);
    };
    document.getSelection = () => getSel();
  }`) as (capture: (fn: (e: Record<string, unknown>) => void) => void, getSel: () => typeof activeSelection) => void;
  bindHooks((fn) => { ctxListener = fn; }, () => activeSelection);
  nav.load('pdl/engine/anchor.js');
  assert.ok(ctxListener, 'anchor.js registered contextmenu listener');

  nav.run(`
    globalThis.__spots = [];
    spotOpen = (name, host, rect, open) => {
      const spot = { name, host, rect };
      __spots.push(spot);
      open(spot);
    };
  `);

  type MockEl = {
    nodeType: number;
    parentElement: MockEl | null;
    attrs: Record<string, string>;
    classes: string[];
    dataset: Record<string, string>;
    hidden?: boolean;
    disabled?: boolean;
    textContent?: string;
    svgHtml?: string;
    children: MockEl[];
    tagName: string;
    hasAttribute(k: string): boolean;
    getAttribute(k: string): string | null;
    matches(sel: string): boolean;
    closest(sel: string): MockEl | null;
    querySelector(sel: string): { outerHTML: string } | null;
    querySelectorAll(sel: string): MockEl[];
    classList: { contains(c: string): boolean };
  };
  const makeEl = (tag: string, opts: {
    attrs?: Record<string, string>;
    classes?: string[];
    dataset?: Record<string, string>;
    text?: string;
    svgHtml?: string;
  } = {}): MockEl => {
    const el: MockEl = {
      nodeType: 1,
      parentElement: null,
      tagName: tag.toUpperCase(),
      attrs: opts.attrs || {},
      classes: opts.classes || [],
      dataset: opts.dataset || {},
      textContent: opts.text || '',
      svgHtml: opts.svgHtml,
      children: [],
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); },
      getAttribute(k) { return this.hasAttribute(k) ? this.attrs[k] : null; },
      matches(sel) {
        return sel.split(',').map((s) => s.trim()).some((part) => {
          if (part === 'a[href]') return this.tagName === 'A' && this.hasAttribute('href');
          if (/^[a-z]+$/i.test(part)) return this.tagName === part.toUpperCase();
          if (part === 'button[data-act]') return this.tagName === 'BUTTON' && this.hasAttribute('data-act');
          if (part === 'button[aria-disabled="true"]') return this.tagName === 'BUTTON' && this.attrs['aria-disabled'] === 'true';
          const attr = /^\[([\w-]+)\]$/.exec(part);
          if (attr) return this.hasAttribute(attr[1]);
          return false;
        });
      },
      closest(sel) {
        let cur: MockEl | null = this;
        while (cur) {
          if (cur.matches(sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel) {
        if (sel === 'svg' && this.svgHtml) return { outerHTML: this.svgHtml };
        return null;
      },
      querySelectorAll(sel) {
        const out: MockEl[] = [];
        const walk = (node: MockEl) => {
          for (const child of node.children) {
            if (child.matches(sel)) out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      },
      classList: { contains: (c) => (opts.classes || []).includes(c) },
    };
    return el;
  };
  const append = (parent: MockEl, child: MockEl) => { child.parentElement = parent; parent.children.push(child); };

  const host = makeEl('div', { attrs: { 'data-context-host': '' } });
  const body = makeEl('div');
  const para = makeEl('p', { text: '普通正文' });
  const link = makeEl('a', { attrs: { href: 'https://example.com' }, text: '链接' });
  const img = makeEl('img', { attrs: { src: 'sample.png' } });
  const input = makeEl('textarea');
  const bar = makeEl('div', { attrs: { 'data-context-actions': '' } });
  const copyBtn = makeEl('button', {
    attrs: {
      'data-act': 'hlCopy',
      'data-mid': 'msg_1',
      'data-arg-types': JSON.stringify([['mid', 'string']]),
      'aria-label': '复制',
      'data-tip': '复制',
      'data-mean': 'copy',
    },
    dataset: { act: 'hlCopy', mid: 'msg_1', argTypes: JSON.stringify([['mid', 'string']]), tip: '复制', mean: 'copy' },
    svgHtml: '<svg class="ic"><path/></svg>',
  });
  const delBtn = makeEl('button', {
    attrs: {
      'data-act': 'hlMsgDelete',
      'data-mid': 'msg_1',
      'data-arg-types': JSON.stringify([['mid', 'string']]),
      'aria-label': '删除',
      'data-tip': '删除',
    },
    classes: ['btn', 'danger'],
    dataset: { act: 'hlMsgDelete', mid: 'msg_1', argTypes: JSON.stringify([['mid', 'string']]), tip: '删除' },
    svgHtml: '<svg class="ic"><rect/></svg>',
  });
  append(host, body);
  append(body, para);
  append(body, link);
  append(body, img);
  append(host, bar);
  append(bar, copyBtn);
  append(bar, delBtn);

  const fire = (target: MockEl, x = 240, y = 320) => {
    let prevented = false;
    ctxListener!({ target, clientX: x, clientY: y, preventDefault: () => { prevented = true; } });
    return prevented;
  };

  // 1. Right-clicking plain text opens context menu with toolbar items
  assert.equal(fire(para, 240, 320), true);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(S.menu.items)')), [
    { label: '复制', lead: '<svg class="ic"><path/></svg>', act: 'hlCopy', data: { mid: 'msg_1' }, danger: false, cur: false, why: '' },
    { label: '删除', lead: '<svg class="ic"><rect/></svg>', act: 'hlMsgDelete', data: { mid: 'msg_1' }, danger: true, cur: false, why: '' },
  ]);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(__spots[0].rect)')), { left: 240, top: 320, width: 1, height: 1 });

  // 2. Native right-click pass-through on link, image, textarea, toolbar button, editLayout
  nav.run('S.menu = null;');
  assert.equal(fire(link), false);
  assert.equal(fire(img), false);
  assert.equal(fire(input), false);
  assert.equal(fire(copyBtn), false);
  assert.equal(nav.run('S.menu'), null);

  nav.run('S.editLayout = true;');
  assert.equal(fire(para), false);
  assert.equal(nav.run('S.menu'), null);
  nav.run('S.editLayout = false;');

  // 3. Active non-collapsed text selection inside the same host yields to browser native menu
  activeSelection = {
    isCollapsed: false,
    rangeCount: 1,
    toString: () => '选中的词',
    getRangeAt: () => ({ intersectsNode: (n) => n === host }),
  };
  assert.equal(fire(para), false);
  assert.equal(nav.run('S.menu'), null);

  // 4. Selection elsewhere (not intersecting this host) does NOT block right-clicking this host
  activeSelection = {
    isCollapsed: false,
    rangeCount: 1,
    toString: () => '别的面板里的选区',
    getRangeAt: () => ({ intersectsNode: () => false }),
  };
  assert.equal(fire(para, 180, 260), true);
  assert.equal(nav.run('S.menu.items.length'), 2);

  // 5. Regression: existing [data-menu-decl] rows (e.g. topic tree rows) keep opening their menu even when row text is selected
  const topicRow = makeEl('div', { classes: ['lr'] });
  const topicTitle = makeEl('span', { classes: ['lr-title'], text: '控制台与呈现' });
  const topicRightBlank = makeEl('div', { classes: ['lr-end'] });
  const topicMore = makeEl('button', {
    attrs: {
      'data-act': 'menu',
      'data-menu': 'topic',
      'data-k': 'top_1',
      'data-menu-decl': '',
    },
    dataset: { act: 'menu', menu: 'topic', k: 'top_1', menuDecl: '' },
  });
  append(topicRow, topicTitle);
  append(topicRow, topicRightBlank);
  append(topicRightBlank, topicMore);
  nav.run('globalThis.__declMenu = null;');
  activeSelection = {
    isCollapsed: false,
    rangeCount: 1,
    toString: () => '控制台与呈现',
    getRangeAt: () => ({ intersectsNode: (n) => n === topicRow || n === topicTitle }),
  };
  assert.equal(fire(topicRightBlank, 160, 140), true);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(__declMenu.args)')), {
    act: 'menu',
    menu: 'topic',
    k: 'top_1',
    menuDecl: '',
  });
});

test('approvals page separates approval exceptions into a single-row list with create/detail modal and co-sign section', async () => {
  const sections = pdl.views['page.approvals'].blocks.filter((b: { type: string }) => b.type === 'section');
  assert.equal(sections.length, 3);
  assert.equal(sections[0].title, 't:hl.system.approvalRulesTitle');
  assert.equal(sections[0].actions[0].act, 'hlApprovalRuleAdd');
  assert.equal(sections[0].blocks[0].type, 'list');
  assert.equal(sections[0].blocks[0].row.layout, 'line');
  assert.equal(sections[0].blocks[0].row.act, 'hlApprovalRuleOpen');
  assert.equal(sections[1].blocks[0].data.section, 'coSign');
  assert.equal(sections[2].blocks[0].data.section, 'clientPermissions');
  assert.equal(pdl.views['dlg.hlApprovalRule'].vm, 'hlApprovalRule');

  const nav = consoleNav(true);
  nav.run(`
    HLP.config = {
      groups: [{
        scope: 'settings',
        fields: [{
          key: 'approval.rules', kind: 'records', section: 'approvals',
          value: [
            { op: 'mcp.save', tier: 'free', label: '允许配置 MCP', card: 'msg_1', at: '2026-12-03T10:00:00.000Z' },
            { op: 'host.config_set', tier: 'free' },
          ],
        }],
      }],
    };
    HLP.approvalOps = {
      ops: [
        { name: 'mcp.save', group: 'mcp', about: '保存全局 MCP', defaultTier: 'owner', maxTier: 'free', canSign: false, minSignMembers: 2, minSignWait: 0, hasGrant: false },
        { name: 'host.config_set', group: 'host', about: '修改配置', defaultTier: 'owner', maxTier: 'owner', canSign: false, minSignMembers: 2, minSignWait: 0, hasGrant: false },
        { name: 'host.plugin_switch', group: 'host', about: '启停插件', defaultTier: 'owner', maxTier: 'free', canSign: false, minSignMembers: 2, minSignWait: 0, hasGrant: true, grantKey: '^[^|]+\\\\|[\\\\w-]+:\\\\d+:\\\\d+\\\\|disable$' },
        { name: 'channel.stop', group: 'channel', about: '停止回合', defaultTier: 'sign', maxTier: 'free', canSign: true, minSignMembers: 2, minSignWait: 5, hasGrant: false },
      ],
      problems: [null, '这个操作不能放宽'],
    };
  `);

  const listVm = JSON.parse(nav.run('JSON.stringify(VM.hlApprovals())'));
  assert.equal(listVm.rows.length, 2);
  assert.equal(listVm.rows[0].title, 'mcp.save');
  assert.equal(listVm.rows[0].tierTone, 'ok');
  assert.equal(listVm.rows[0].problem, '');
  assert.match(listVm.rows[0].summary, /允许配置 MCP/);
  assert.equal(listVm.rows[1].title, 'host.config_set');
  assert.equal(listVm.rows[1].problem, '这个操作不能放宽');

  // Open detail/edit modal for row 0: shows read-only source card metadata, hides key & sign fields.
  nav.run('A.hlApprovalRuleOpen({ i: 0 });');
  assert.equal(nav.run('S.dialog.kind'), 'hlApprovalRule');
  const detailVm = JSON.parse(nav.run('JSON.stringify(VM.hlApprovalRule())'));
  assert.equal(detailVm.op, 'mcp.save');
  assert.equal(detailVm.tier, 'free');
  assert.equal(detailVm.showKey, false);
  assert.equal(detailVm.showSign, false);
  assert.equal(detailVm.hasMeta, true);
  assert.equal(detailVm.card, 'msg_1');
  assert.equal(detailVm.showNote, true);
  assert.equal(detailVm.label, '允许配置 MCP');

  // Switching to a locked op disables free & sign tiers and picks owner.
  nav.run("CHANGES.hlApprovalRuleOp({ target: { value: 'host.config_set' } });");
  const lockedVm = JSON.parse(nav.run('JSON.stringify(VM.hlApprovalRule())'));
  assert.equal(lockedVm.tier, 'owner');
  assert.ok(lockedVm.tiers.find((t: { v: string; why?: string }) => t.v === 'free')?.why);
  assert.ok(lockedVm.tiers.find((t: { v: string; why?: string }) => t.v === 'sign')?.why);

  // Switching to a grant op shows the key input; switching to channel.stop + sign shows sign fields.
  nav.run("CHANGES.hlApprovalRuleOp({ target: { value: 'host.plugin_switch' } });");
  assert.equal(nav.run('VM.hlApprovalRule().showKey'), true);
  nav.run("CHANGES.hlApprovalRuleTier({ target: { value: 'free' } }); dialogSubmit()");
  assert.equal(nav.run('S.dialog.error'), nav.run("tc('hl.system.approvalKeyRequired')"));
  nav.run("CHANGES.hlApprovalRuleOp({ target: { value: 'channel.stop' } }); CHANGES.hlApprovalRuleTier({ target: { value: 'sign' } });");
  assert.equal(nav.run('VM.hlApprovalRule().showSign'), true);
  assert.equal(nav.run('VM.hlApprovalRule().showKey'), false);
});

test('approval exception notes preserve card grants and distinguish the automatic whole-operation label', () => {
  const nav = consoleNav(true);
  nav.run(`
    const generated = '所有 example.install 调用';
    const cardRule = { op: 'example.install', tier: 'free', label: generated, card: 'msg_source', at: '2026-12-03T15:05:00Z' };
    const rules = [cardRule, { op: 'example.install', label: generated }, { ...cardRule, key: 'package-a' }];
    hlApprovalRules = () => rules;
    HLP.approvalOps = { ops: [], problems: [] };
    S.lang = 'en';
    let saved;
    hlApprovalRuleSaveAll = (next) => { saved = next; };
    hlSave = () => false;
    A.hlApprovalRuleOpen({ i: 0 });
  `);
  assert.match(nav.run('VM.hlApprovals().rows[0].summary'), /All example\.install calls/);
  assert.equal(nav.run('VM.hlApprovalRule().showNote'), false);
  assert.equal(nav.run('VM.hlApprovalRule().label'), '');
  nav.run('S.dialog.on()');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(saved[0])')), JSON.parse(nav.run('JSON.stringify(cardRule)')));
  nav.run('A.hlApprovalRuleNote(); HU.approvalRule.label = "审批窗口调整"; S.dialog.on()');
  assert.equal(nav.run('saved[0].label'), '审批窗口调整');
  nav.run("A.hlApprovalRuleOpen({ i: 0 }); CHANGES.hlApprovalRuleOp({ target: { value: 'example.update' } }); S.dialog.on()");
  assert.equal(nav.run('saved[0].label'), undefined);
  for (const index of [1, 2]) {
    nav.run(`A.hlApprovalRuleOpen({ i: ${index} }); S.dialog.on()`);
    assert.equal(nav.run('VM.hlApprovalRule().showNote'), true);
    assert.equal(nav.run(`saved[${index}].label`), '所有 example.install 调用');
  }
});

test('record rows adaptively truncate inline meta summaries without overflowing status columns or shrinking short inline tags on other layouts', () => {
  const rowsCss = read('pdl/library/css/rows.css');
  assert.match(rowsCss, /\.lr-line\s*>\s*:not\(\.lr-title\)\s*\{\s*flex:\s*none;\s*white-space:\s*nowrap;\s*\}/);
  assert.match(rowsCss, /\.lr-line\s*>\s*\.vw-meta\s*\{\s*max-width:\s*100%;\s*overflow:\s*clip;\s*text-overflow:\s*ellipsis;\s*\}/);
  assert.match(rowsCss, /\.lr\[data-layout="record"\]\s*>\s*\.lr-head\s*>\s*\.lr-main\s*>\s*\.lr-line\s*>\s*\.vw-meta\s*\{\s*flex:\s*1\s+1\s+0;\s*min-width:\s*0;\s*max-width:\s*max-content;\s*\}/);

  const nav = consoleNav();
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/registry.js', 'pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/identity.js', 'pdl/library/blocks.js', 'pdl/library/rows.js');
  const trajRowHtml = nav.run(`
    pvRowHtml(${JSON.stringify(pdl.frags.trajList[1].row)}, {
      key: 'step_1',
      icon: 'wrench',
      title: 'Run mcp_hostlet_host_invoke',
      sub: '{"toolSummary":"List pending approval cards with a very long argument payload"}',
      state: '失败',
      tone: 'danger',
      cur: false,
    }, { trajMid: 'sess_1' }, 'hl-traj')
  `) as string;
  assert.match(trajRowHtml, /data-layout="record"/);
  assert.match(trajRowHtml, /<span class="lr-line"><span class="lr-title">Run mcp_hostlet_host_invoke<\/span><span class="vw-meta">\{&quot;toolSummary&quot;:&quot;List pending approval cards/);
  assert.match(trajRowHtml, /<span class="lr-end"><span class="lr-cols"><span class="lr-col danger"[^>]*>失败<\/span><\/span><\/span>/);
});

test('extensions page inlines installed and recommended catalog disclosures with search, pagination, and catalog detail', async () => {
  const nav = consoleNav(true);
  nav.load('app/config-form.js', 'pdl/engine/pdl-doc.js', 'pdl/library/registry.js', 'pdl/library/icons.js', 'pdl/library/buttons.js',
    'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/identity.js', 'pdl/library/blocks.js', 'pdl/library/rows.js');
  const json = (expr: string) => JSON.parse(nav.run('JSON.stringify(' + expr + ')') as string);

  // Verify the legacy modal dialog is removed and page.ext uses collapsible installed/recommended disclosures + install dropdown.
  assert.equal('dlg.hlPluginCatalog' in pdl.views, false, 'legacy catalog modal should be removed');
  const leftBlocks = pdl.views['page.ext'].blocks[1].left;
  assert.equal(leftBlocks[0].actions.length, 1);
  assert.deepEqual(leftBlocks[0].actions[0].items.map((x: { act: string }) => x.act), ['hlPluginNpm', 'hlPluginDirectory', 'hlPluginArchive']);
  const scrollBox = leftBlocks[2];
  assert.equal(scrollBox.type, 'box');
  assert.equal(scrollBox.variant, 'scroll');
  assert.deepEqual(scrollBox.blocks.map((b: { type: string; key: string }) => [b.type, b.key]), [
    ['disclosure', 'hl-ext-installed'],
    ['disclosure', 'hl-ext-catalog'],
  ]);
  const installedList = scrollBox.blocks[0].blocks[0];
  assert.equal(installedList.from, '$.installedItems');
  assert.equal(installedList.groups, undefined, 'installed list should be flat without sub-group headers');
  assert.deepEqual(installedList.row.lead, [{ glyph: '@glyph' }]);
  assert.equal(pdl.views['page.ext'].blocks[1].right[1].label, '$.sel.category');

  // Seed installed plugins (one npm-installed with local icon, one local-directory without local icon falling back to catalog icon, one built-in with named icon) and 26 catalog plugins across 2 sources.
  nav.run(`
    hlEnsure = () => {};
    HLP.hooks = [];
    HLP.config = { env: {}, groups: [] };
    HLP.plugins = [
      { name: 'github', title: 'GitHub 协作', icon: '/api/plugins/github/icon?v=1', external: true, source: { kind: 'npm', package: '@hostlet-plugins/github' }, state: 'started', version: '0.5.0', provides: [] },
      { name: 'feishu', title: '飞书 / Lark', external: true, source: { kind: 'local-directory', path: '/tmp/feishu' }, state: 'started', version: '0.1.0', provides: [] },
      { name: 'signals', title: '信号', icon: 'inbox', external: false, group: '主题页', state: 'started', provides: [] },
    ];
    const catalogPlugins = [
      { id: 'github', package: '@hostlet-plugins/github', name: 'GitHub 协作', description: 'Track PRs and issues' },
      { id: 'feishu', package: '@hostlet-plugins/feishu', name: '飞书 / Lark', description: '连接飞书会话', icon: 'https://hostlet.dev/plugin-icons/icon-feishu.svg' },
      ...Array.from({ length: 24 }, (_, i) => ({
        id: 'ext-' + String(i + 1).padStart(2, '0'),
        package: '@hostlet-plugins/ext-' + String(i + 1).padStart(2, '0'),
        name: 'Extension ' + String(i + 1).padStart(2, '0'),
        description: i === 22 ? 'Special travel planner' : 'Community extension #' + (i + 1),
        ...(i === 0 ? { icon: 'https://hostlet.dev/plugin-icons/icon-ext-01.svg' } : {}),
      })),
    ];
    HLP.pluginCatalog = {
      sources: [
        { address: 'https://hostlet.dev/plugins.json', plugins: catalogPlugins },
        { address: 'https://broken.invalid/plugins.json', plugins: [], error: 'HTTP 503' },
        { address: 'https://mirror.invalid/plugins.json', plugins: [{ id: 'ext-01', package: '@hostlet-plugins/ext-01', name: 'Duplicate' }] },
      ],
    };
    HLP.pluginCatalogPending = false;
  `);

  const vm1 = json('VM.hlExt()');
  assert.equal(vm1.installedCount, 3);
  assert.equal(vm1.hasInstalled, true);
  assert.deepEqual(vm1.installedItems.map((x: { name: string; glyph: string; category: string }) => [x.name, x.glyph, x.category]), [
    ['github', '/api/plugins/github/icon?v=1', '外部插件'],
    ['feishu', 'https://hostlet.dev/plugin-icons/icon-feishu.svg', '外部插件'],
    ['signals', 'inbox', '主题页'],
  ]);
  assert.equal(vm1.showCatalog, true);
  assert.equal(vm1.catalogCount, 24, 'duplicates across sources are deduplicated and installed plugins are left out');
  assert.equal(vm1.catalogItems.length, 20, 'first page caps at 20 items');
  assert.equal(vm1.catalogMore, true);
  assert.equal(vm1.catalogItems[0].package, '@hostlet-plugins/ext-01');
  assert.equal(vm1.catalogItems[0].title, 'Extension 01');
  assert.equal(vm1.catalogItems[0].sub, 'Community extension #1', 'recommended row subtitle shows only description without npm package name');
  assert.equal(vm1.catalogItems[0].glyph, 'https://hostlet.dev/plugin-icons/icon-ext-01.svg');
  assert.equal(vm1.catalogItems[1].glyph, 'puzzle', 'catalog item without icon falls back to generic plugin glyph');
  assert.equal(vm1.catalogItems[0].install, true);
  assert.equal(vm1.catalogItems[0].pickKey, 'c:@hostlet-plugins/ext-01');
  assert.match(vm1.catalogPartial, /1/);
  assert.equal(vm1.catalogError, '');

  // Verify installed rows render lead glyph (local file URL, catalog icon fallback, built-in icon) and unknown icon falls back to puzzle.
  const installedImgRowHtml = nav.run(`pvRowHtml(pdl.views['page.ext'].blocks[1].left[2].blocks[0].blocks[0].row, VM.hlExt().installedItems[0], VM.hlExt(), 'hl-ext')`) as string;
  assert.match(installedImgRowHtml, /<span class="glyph"><img src="\/api\/plugins\/github\/icon\?v=1"/);
  const installedBuiltInRowHtml = nav.run(`pvRowHtml(pdl.views['page.ext'].blocks[1].left[2].blocks[0].blocks[0].row, VM.hlExt().installedItems[2], VM.hlExt(), 'hl-ext')`) as string;
  assert.match(installedBuiltInRowHtml, /<span class="glyph"><svg[^>]*data-i="inbox"/);
  assert.match(nav.run(`glyph('plugin:stopped/custom')`) as string, /<svg[^>]*data-i="puzzle"/);

  // Verify PDL row HTML renders <img> for icon URL and <svg data-i="puzzle"> fallback without icon.
  const iconRowHtml = nav.run(`pvRowHtml(pdl.views['page.ext'].blocks[1].left[2].blocks[1].blocks[2].row, VM.hlExt().catalogItems[0], VM.hlExt(), 'hl-ext-catalog-list')`) as string;
  assert.match(iconRowHtml, /<span class="glyph"><img src="https:\/\/hostlet\.dev\/plugin-icons\/icon-ext-01\.svg"/);
  const fallbackRowHtml = nav.run(`pvRowHtml(pdl.views['page.ext'].blocks[1].left[2].blocks[1].blocks[2].row, VM.hlExt().catalogItems[1], VM.hlExt(), 'hl-ext-catalog-list')`) as string;
  assert.match(fallbackRowHtml, /<span class="glyph"><svg[^>]*data-i="puzzle"/);

  // Load next page via A.hlExtCatalogMore().
  nav.run('A.hlExtCatalogMore()');
  const vm2 = json('VM.hlExt()');
  assert.equal(vm2.catalogItems.length, 24);
  assert.equal(vm2.catalogMore, false);
  // Installed plugins, by npm package or by plugin ID, appear only under 已安装.
  assert.equal(vm2.catalogItems.some((x: { package: string }) => x.package === '@hostlet-plugins/github'), false);
  assert.equal(vm2.catalogItems.some((x: { package: string }) => x.package === '@hostlet-plugins/feishu'), false);
  // When every recommended plugin is installed the section stays, saying so rather than calling the catalog empty.
  const allInstalled = json(`(() => {
    const saved = HLP.pluginCatalog;
    HLP.pluginCatalog = { sources: [{ address: 'https://hostlet.dev/plugins.json', plugins: [{ id: 'github', package: '@hostlet-plugins/github' }, { id: 'feishu', package: '@hostlet-plugins/feishu' }] }] };
    const vm = VM.hlExt();
    HLP.pluginCatalog = saved;
    return { items: vm.catalogItems.length, empty: vm.catalogEmpty, shown: vm.showCatalog };
  })()`);
  assert.deepEqual(allInstalled, { items: 0, empty: '推荐的插件都已安装。', shown: true });
  nav.run("HU.extSel.plugins = 'c:@hostlet-plugins/feishu'");
  assert.equal(json('VM.hlExt().sel').key, 'p:feishu', 'a catalog key of an installed plugin opens the installed detail');

  // Local-directory installed plugin matching a catalog ID offers "改为从 npm 安装"; npm-installed and built-in plugins do not.
  nav.run("HU.extSel.plugins = 'p:feishu'");
  const feishuSel = json('VM.hlExt().sel');
  assert.equal(feishuSel.canSwitchToNpm, true);
  assert.equal(feishuSel.switchNpmPackage, '@hostlet-plugins/feishu');
  nav.run("HU.extSel.plugins = 'p:github'");
  assert.equal(json('VM.hlExt().sel').canSwitchToNpm, false);
  nav.run("HU.extSel.plugins = 'p:signals'");
  const signalsSel = json('VM.hlExt().sel');
  assert.equal(signalsSel.canSwitchToNpm, false);
  assert.equal(signalsSel.category, '主题页');
  assert.equal(signalsSel.glyph, 'inbox');
  const signalsHeadHtml = nav.run(`pvHead(pdl.views['page.ext'].blocks[1].right[1], VM.hlExt(), VM.hlExt())`) as string;
  assert.match(signalsHeadHtml, /<span class="vw-label after">主题页<\/span>/);
  assert.match(signalsHeadHtml, /<span class="glyph glyph-xl"><svg[^>]*data-i="inbox"/);

  // Searching by category matches installed plugins belonging to that category.
  nav.run("INPUTS.hlExtQ({ target: { value: '主题页' } })");
  assert.deepEqual(json('VM.hlExt().installedItems.map(x => x.name)'), ['signals']);
  nav.run("INPUTS.hlExtQ({ target: { value: '' } })");

  // Triggering A.hlPluginSwitchToNpm runs replace:false -> 409 overwrite confirmation -> replace:true.
  const switchTrace = JSON.parse(await (nav.run(`(async () => {
    const calls = [];
    const prevFetch = hlFetch, prevDialog = dialog, prevSave = hlSave, prevReload = hlReload;
    let opened = null;
    try {
      hlFetch = (method, url, body) => {
        calls.push({ method, url, body });
        if (!body.replace) return Promise.reject(Object.assign(new Error('插件 feishu 已安装'), { status: 409 }));
        return Promise.resolve({ name: 'feishu' });
      };
      dialog = (d) => { opened = d; };
      hlSave = (p) => p;
      hlReload = () => Promise.resolve();
      await A.hlPluginSwitchToNpm({ package: '@hostlet-plugins/feishu' });
      if (opened && opened.on) await opened.on();
      return JSON.stringify({ calls, openedTitle: opened?.title || '' });
    } finally {
      hlFetch = prevFetch; dialog = prevDialog; hlSave = prevSave; hlReload = prevReload;
    }
  })()`) as Promise<string>));
  assert.equal(switchTrace.calls.length, 2);
  assert.deepEqual(switchTrace.calls[0].body, { source: { kind: 'npm', package: '@hostlet-plugins/feishu' }, replace: false });
  assert.deepEqual(switchTrace.calls[1].body, { source: { kind: 'npm', package: '@hostlet-plugins/feishu' }, replace: true });
  assert.ok(switchTrace.openedTitle);

  // Selecting an uninstalled catalog entry populates the right-pane detail with icon, description, and npm package ONLY inside catalogMeta.
  nav.run("HU.extSel.plugins = 'c:@hostlet-plugins/ext-23'");
  const catSel = json('VM.hlExt().sel');
  assert.equal(catSel.isCatalog, true);
  assert.equal(catSel.canInstallCatalog, true);
  assert.equal(catSel.package, '@hostlet-plugins/ext-23');
  assert.equal(catSel.title, 'Extension 23');
  assert.equal(catSel.glyph, 'puzzle');
  assert.equal(catSel.sub, '', 'npm package name must not appear in detail subtitle');
  assert.equal(catSel.installInfo.includes('@hostlet-plugins/ext-23'), false, 'npm package name must not appear in detail meta line');
  assert.equal(catSel.about, 'Special travel planner');
  assert.equal(catSel.catalogMeta[0].v, '@hostlet-plugins/ext-23');
  assert.equal(catSel.catalogMeta[0].copy, true);
  assert.equal(catSel.catalogMeta[1].v, 'https://hostlet.dev/plugins.json');
  nav.run('A.hlExtBack()');
  assert.equal(nav.run('HU.extSel.plugins'), '');
  assert.equal(json('VM.hlExt().sel'), null);

  // Unified search filters both installed & recommended, hides empty installed section when only catalog matches, and resets pagination.
  nav.run("INPUTS.hlExtQ({ target: { value: 'travel' } })");
  const searchVm = json('VM.hlExt()');
  assert.equal(searchVm.hasInstalled, false);
  assert.equal(searchVm.catalogCount, 1);
  assert.equal(searchVm.catalogItems[0].package, '@hostlet-plugins/ext-23');
  assert.equal(searchVm.none, false);
  assert.equal(nav.run('HU.extCatalogLimit'), 20);

  // Searching with zero hits in both installed and catalog shows the page empty state.
  nav.run("INPUTS.hlExtQ({ target: { value: 'no-such-plugin-xyz' } })");
  const emptyVm = json('VM.hlExt()');
  assert.equal(emptyVm.hasInstalled, false);
  assert.equal(emptyVm.showCatalog, false);
  assert.equal(emptyVm.none, true);

  // When all configured sources fail, surface catalogError without breaking installed plugins.
  nav.run(`
    INPUTS.hlExtQ({ target: { value: '' } });
    HLP.pluginCatalog = { sources: [{ address: 'https://hostlet.dev/plugins.json', plugins: [], error: 'fetch failed' }] };
  `);
  const errVm = json('VM.hlExt()');
  assert.equal(errVm.hasInstalled, true);
  assert.match(errVm.catalogError, /fetch failed/);
  assert.equal(errVm.showCatalogList, false);

  // Empty configured registries show the noCatalog empty copy.
  nav.run("HLP.pluginCatalog = { sources: [] }");
  const noCatVm = json('VM.hlExt()');
  assert.equal(noCatVm.catalogError, '');
  assert.equal(noCatVm.catalogEmpty, nav.run("tc('hl.ext.noCatalog')"));
  assert.equal(noCatVm.catalogCount, 0);
});

test('plugin topicViews inherit plugin default named and image icons when omitted and allow per-view override', () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/blocks.js', 'pdl/library/rows.js', 'pdl/library/tabs.js', 'app/plugins.js');
  const result = JSON.parse(nav.run(`(() => {
    const prevRender = render;
    render = () => {};
    try {
      hlPluginIndexApply(
        [
          { name: 'alpha', icon: 'terminal', state: 'started', provides: [] },
          { name: 'beta', icon: '/api/plugins/beta/icon?v=1', state: 'started', provides: [] },
        ],
        {
          alpha: {
            revision: 1,
            views: {
              'alpha.default': { blocks: [] },
              'alpha.custom': { blocks: [] },
            },
            topicViews: [
              { id: 'alpha-default', view: 'alpha.default', title: 'Default Tab', places: ['panel'] },
              { id: 'alpha-custom', view: 'alpha.custom', title: 'Custom Tab', icon: 'code', places: ['panel'] },
            ],
          },
          beta: {
            revision: 1,
            views: {
              'beta.default': { blocks: [] },
              'beta.custom': { blocks: [] },
            },
            topicViews: [
              { id: 'beta-default', view: 'beta.default', title: 'SVG Inherited Tab', places: ['panel'] },
              { id: 'beta-custom', view: 'beta.custom', title: 'SVG Override Tab', icon: 'bell', places: ['panel'] },
            ],
          },
        }
      );
      const betaRowHtml = rtToolRow('panel', 'beta-default');
      const betaOverrideRowHtml = rtToolRow('panel', 'beta-custom');
      const betaRailHtml = icon(VIEW_ENTRIES.get('beta-default')?.icon, 20);
      // Updating the plugin icon URL refreshes inherited topicView icon even when fragment revision is unchanged.
      hlPluginIndexApply(
        [
          { name: 'alpha', icon: 'terminal', state: 'started', provides: [] },
          { name: 'beta', icon: '/api/plugins/beta/icon?v=2', state: 'started', provides: [] },
        ],
        {
          alpha: {
            revision: 1,
            views: { 'alpha.default': { blocks: [] }, 'alpha.custom': { blocks: [] } },
            topicViews: [
              { id: 'alpha-default', view: 'alpha.default', title: 'Default Tab', places: ['panel'] },
              { id: 'alpha-custom', view: 'alpha.custom', title: 'Custom Tab', icon: 'code', places: ['panel'] },
            ],
          },
          beta: {
            revision: 1,
            views: { 'beta.default': { blocks: [] }, 'beta.custom': { blocks: [] } },
            topicViews: [
              { id: 'beta-default', view: 'beta.default', title: 'SVG Inherited Tab', places: ['panel'] },
              { id: 'beta-custom', view: 'beta.custom', title: 'SVG Override Tab', icon: 'bell', places: ['panel'] },
            ],
          },
        }
      );
      return JSON.stringify({
        inherited: VIEW_ENTRIES.get('alpha-default')?.icon,
        overridden: VIEW_ENTRIES.get('alpha-custom')?.icon,
        panelInserted: (PDL_PLUGIN_FRAGS.alpha?.inserts || []).map((x) => [x.id, x.node?.icon]),
        betaPanelInserted: (PDL_PLUGIN_FRAGS.beta?.inserts || []).map((x) => [x.id, x.node?.icon]),
        betaRowHtml,
        betaOverrideRowHtml,
        betaRailHtml,
        betaRefreshed: VIEW_ENTRIES.get('beta-default')?.icon,
      });
    } finally {
      render = prevRender;
    }
  })()`) as string);
  assert.equal(result.inherited, 'terminal');
  assert.equal(result.overridden, 'code');
  assert.deepEqual(result.panelInserted, [
    ['panel.alpha-default', 'terminal'],
    ['panel.alpha-custom', 'code'],
  ]);
  assert.deepEqual(result.betaPanelInserted, [
    ['panel.beta-default', '/api/plugins/beta/icon?v=2'],
    ['panel.beta-custom', 'bell'],
  ]);
  assert.match(result.betaRowHtml, /<img class="ic" src="\/api\/plugins\/beta\/icon\?v=1" width="15" height="15"/);
  assert.match(result.betaOverrideRowHtml, /<svg class="ic" data-i="bell"/);
  assert.match(result.betaRailHtml, /<img class="ic" src="\/api\/plugins\/beta\/icon\?v=1" width="20" height="20"/);
  assert.equal(result.betaRefreshed, '/api/plugins/beta/icon?v=2');
});

test('inbox exposes category/item mute actions only for keyed notices and lists muted rules for restore', async () => {
  const nav = consoleNav(true);
  mountConsolePlugin(nav, 'inbox');
  nav.run(`
    globalThis.__muteCalls = [];
    globalThis.__muteToasts = [];
    toast = function (msg) { globalThis.__muteToasts.push(msg); };
    hlFetch = function (method, path, body) {
      globalThis.__muteCalls.push({ method: method, path: path, body: body });
      if (method === 'POST') return Promise.resolve({ id: 'nmt_1', key: body && body.scope === 'item' ? 'github:pr:r#1' : 'github:pr:', scope: body && body.scope === 'item' ? 'item' : 'category' });
      if (path === '/api/notices') return Promise.resolve(globalThis.__notices);
      if (path === '/api/notices/muted') return Promise.resolve(globalThis.__mutedNotices);
      return Promise.resolve({});
    };
    globalThis.__notices = [
      { id: 'ntc_cat', key: 'github:pr:owner/repo#1', muteCategory: 'github:pr:', from: { kind: 'system', id: 'github' }, text: 'PR #1 updated', at: 1770000001000 },
      { id: 'ntc_single', key: 'recovery.outage', from: { kind: 'system', id: 'recovery' }, text: 'Outage detected', at: 1770000002000 },
      { id: 'ntc_plain', from: { kind: 'system', id: 'restart' }, text: 'Restart done', at: 1770000003000 },
    ];
    globalThis.__mutedNotices = [
      { id: 'nmt_9', key: 'github:issue:', scope: 'category', from: { kind: 'system', id: 'github' }, label: 'Issue #5 opened', at: 1770000004000 },
    ];
  `);
  inboxEvent(nav, 'notices.changed');
  await flushConsolePromises();
  const vm = JSON.parse(nav.run("JSON.stringify(VM['plugin:inbox/drawer']())") as string);
  const items = vm.groups.find((g: { key: string }) => g.key === 'notices').items;
  assert.equal(items[0].canMute, true);
  assert.equal(items[0].canMuteCategory, true);
  assert.equal(items[1].canMute, true);
  assert.equal(items[1].canMuteCategory, false);
  assert.equal(items[2].canMute, false);
  assert.equal(vm.hasMuted, true);
  assert.equal(vm.mutedCount, 1);
  assert.equal(vm.muted[0].id, 'nmt_9');
  assert.match(vm.muted[0].sub, /github:issue:/);

  await nav.run("A['plugin:inbox/noticeMute']({ id: 'ntc_cat', scope: 'category' })");
  await nav.run("A['plugin:inbox/noticeUnmute']({ id: 'nmt_9' })");
  assert.deepEqual(JSON.parse(nav.run("JSON.stringify(globalThis.__muteCalls.filter(c => c.method !== 'GET'))") as string), [
    { method: 'POST', path: '/api/notices/ntc_cat/mute', body: { scope: 'category' } },
    { method: 'DELETE', path: '/api/notices/muted/nmt_9' },
  ]);
});

test('PDL control containers support plugin view inserts, keyed capsule stacks, message body anchors, and explicit plugin ui contract', async () => {
  // 1. Universal container anchors in theme.json & CSS rules
  const lanes = pdl.views['chat.composer'].blocks[0].blocks[0].lanes;
  assert.deepEqual(lanes.map((l: { key?: string }) => l.key), ['composer.run', 'composer.notice', 'composer.end']);
  assert.ok(pdl.nodes['chat.node/peer'].body.some((b: { key?: string; type?: string }) => b.type === 'box' && b.key === 'chat.msg.body'));
  assert.ok(pdl.nodes['chat.node/typing'].body.some((b: { key?: string; type?: string }) => b.type === 'box' && b.key === 'chat.msg.body'));

  assert.match(read('pdl/library/css/controls.css'), /\.list-next:empty\s*\{\s*display:\s*none;\s*\}/, 'an empty load-more anchor takes no row');
  const composerCss = read('pdl/library/css/composer-top.css');
  assert.match(composerCss, /\.lanes:not\(:has\([^\n]*\.vw-view:not\(:empty\)[^\n]*\)\)\s*\{\s*display:\s*none;\s*\}/);
  // 道浮在消息流上方：所有道（不只骑线道）和透明包装都让指针穿透，只有道里的实际控件接收点击；编辑布局时有内容的道才整道接收。
  assert.match(composerCss, /\.lanes > \.lane:not\(\[data-edit\]\)\s*\{\s*pointer-events:\s*none;\s*\}/);
  assert.match(composerCss, /\.lanes > \.lane\[data-edit\]:has\([^\n]*\)\s*\{\s*pointer-events:\s*auto;\s*\}/);
  assert.match(composerCss, /:where\([^\n]*\.composer > \.lanes > \.lane > \.lane-in > :is\(\.vw-view, \.vstack\) > :not\(\.vw-view, \.vstack, \[hidden\]\)[^\n]*\)\s*\{\s*pointer-events:\s*auto;\s*\}/);
  assert.doesNotMatch(composerCss, /^\.lanes > \.lane\s*\{\s*pointer-events:\s*auto;/m);

  // 2. Keyed capStack & non-island lanes + pvControl view inserts into composer.run and chat.msg.body
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/capsules.js', 'pdl/library/page.js', 'pdl/library/message.js', 'pdl/library/tabs.js', 'pdl/library/blocks.js');
  nav.run(`
    Object.assign(PDL_VIEWS, JSON.parse(JSON.stringify(pdl.views)));
    Object.assign(PDL_NODES, JSON.parse(JSON.stringify(pdl.nodes)));
    PDL_SLOTS['chat.msg'] = pdlClone(pdl.slots['chat.msg']);
    HL.owner = { id: 'owner', name: 'lang' };
    HL.members = [{ id: 'dex', name: 'Dex', handle: '@dex', tint: 2, enabled: true }];
    fixtureTopics([{ id: 'top_a', title: 'Alpha', tags: ['t1'], archivedAt: null }, { id: 'top_b', title: 'Beta', tags: [], archivedAt: null }]);
    HL.topic = { id: 'top_a', chatView: 'floors', messages: [
      { id: 'msg_1', seq: 1, from: { kind: 'member', id: 'dex' }, content: 'one', createdAt: 1000 },
      { id: 'msg_2', seq: 2, from: { kind: 'member', id: 'dex' }, content: 'two', createdAt: 2000 },
    ], live: {}, unread: [], turns: {}, draft: {}, draftTargets: {}, text: '', topicRefs: [], attach: [], before: null, more: false, expandedRetries: new Set(), expandedFloors: new Set() };
    S.route = 'chat'; S.panel = 'run';
    globalThis.__uiEvents = [];
    globalThis.__navGo = [];
    globalThis.__openCalls = [];
    const origHlGo = A.hlGo, origGo = go;
    A.hlGo = function (d) { globalThis.__navGo.push(d?.a); };
    go = function (page, args) { globalThis.__openCalls.push({ page, args }); };

    const frag = {
      ns: 'demoPlug',
      views: {
        'demo.composer': {
          vm: 'plugin:demo/composer',
          blocks: [{ type: 'capsules', from: '$.items', label: 'Demo' }],
        },
        'demo.msgState': {
          vm: 'plugin:demo/msgState',
          inputVm: true,
          bare: true,
          blocks: [{ type: 'text', variant: 'meta', text: '$.badge', when: '$.badge' }],
        },
      },
      inserts: [
        { id: 'run-cap', anchor: 'composer.run', at: 'inside', node: { type: 'view', id: 'demo.composer' } },
        { id: 'end-cap', anchor: 'composer.end', at: 'inside', node: { type: 'view', id: 'demo.composer' } },
        { id: 'msg-body', anchor: 'chat.msg.body', at: 'inside', node: { type: 'view', id: 'demo.msgState', data: '@' } },
      ],
    };
    globalThis.__pluginLoads = [];
    ENGINE_PARTS.pluginLoad = function (pk) { globalThis.__pluginLoads.push(pk); return Promise.resolve({}); };
    S.plugins['demo'] = { installed: true, on: true };
    PLUG_INDEX.set('demo', { name: 'demo', revision: '1', enabled: true, routes: [] });
    pdlRegister(frag, 'demo', S.plugins['demo']);
    PDL_PLUGIN_LOADED['demo'] = Promise.resolve();
    globalThis.__demoItems = [];
    globalThis.__demoMsgBadge = {};
    globalThis.__demoUi = null;
    hlPluginBind('demo', PLUG_INDEX.get('demo'), {
      default(ui) {
        globalThis.__demoUi = ui;
        ui.onTopicChange((next, prev) => globalThis.__uiEvents.push({ next, prev }));
        return {
          models: {
            composer: () => ({ items: globalThis.__demoItems }),
            msgState: (ctx) => ({ badge: globalThis.__demoMsgBadge[ctx?.mid] || '' }),
          },
        };
      },
    });
  `);

  // Verify lanes renders without data-island, includes empty vw-view placeholders, and disambiguates multi-mounted views
  const lanesEmptyHtml = nav.run(`(() => {
    ctBegin();
    const out = pdlViewOf('chat.composer', {
      composerKey: 'c1', lanes: true, runners: [], jobRunners: [], notices: [], showJump: false,
      text: '', placeholder: '', hasReferences: false, compose: true, on: {},
    });
    ctEnd(new Set());
    return out;
  })()`) as string;
  assert.doesNotMatch(lanesEmptyHtml, /data-island="lanes:/);
  assert.match(lanesEmptyHtml, /class="lanes"/);
  assert.match(lanesEmptyHtml, /data-pv="view:demo\.composer@:#plugin:demo\/run-cap"/);
  assert.match(lanesEmptyHtml, /data-pv="view:demo\.composer@:#plugin:demo\/end-cap"/);

  // Verify unkeyed duplicate mounts also receive distinct data-pv keys via CT_SEEN
  const dupUnkeyed = nav.run(`(() => {
    ctBegin();
    const out = pdlView('demo.composer') + pdlView('demo.composer');
    ctEnd(new Set());
    return out;
  })()`) as string;
  assert.match(dupUnkeyed, /data-pv="view:demo\.composer@:"/);
  assert.match(dupUnkeyed, /data-pv="view:demo\.composer@:~2"/);

  // Verify capStack escapes separator so duplicate keys never steal explicit keys (e.g. deleting 2nd 'x' keeps 'x#2' stable)
  const collisionUks1 = Array.from((nav.run(`capStack([
    { key: 'x', lead: 'a' }, { key: 'x', lead: 'b' }, { key: 'x#2', lead: 'c' },
  ], { size: 'm' })`) as string).matchAll(/data-uk="([^"]+)"/g), (m) => m[1]);
  assert.deepEqual(collisionUks1, ['cap:x', 'cap:x#2', 'cap:x%232']);
  const afterDeleteMid = Array.from((nav.run(`capStack([
    { key: 'x', lead: 'a' }, { key: 'x#2', lead: 'c' },
  ], { size: 'm' })`) as string).matchAll(/data-uk="([^"]+)"/g), (m) => m[1]);
  assert.deepEqual(afterDeleteMid, ['cap:x', 'cap:x%232']);
  assert.equal(afterDeleteMid[1], collisionUks1[2], 'explicit x#2 keeps identical data-uk after removing duplicate x');
  const collisionUks2 = Array.from((nav.run(`capStack([
    { key: 'x#2', lead: 'a' }, { key: 'x', lead: 'b' }, { key: 'x', lead: 'c' }, { key: 'x%232', lead: 'd' },
  ], { size: 'm' })`) as string).matchAll(/data-uk="([^"]+)"/g), (m) => m[1]);
  assert.equal(collisionUks2.length, 4);
  assert.equal(new Set(collisionUks2).size, 4);

  // Add 2 capsules with same who + different keys and verify keyed rstack-in with deduplicated data-uk
  nav.run(`globalThis.__demoItems = [
    { key: 'j1', who: 'dex', state: 'running 1' },
    { key: 'j2', who: 'dex', state: 'running 2' },
  ];`);
  const lanesFilledHtml = nav.run(`pdlViewOf('chat.composer', {
    composerKey: 'c1', lanes: true, runners: [{ who: 'dex', state: 'thinking', mid: 'msg_1' }], jobRunners: [], notices: [], showJump: false,
    text: '', placeholder: '', hasReferences: false, compose: true, on: {},
  })`) as string;
  assert.match(lanesFilledHtml, /<span class="rstack-in">/);
  assert.match(lanesFilledHtml, /data-uk="cap:dex:msg_1"/);
  assert.match(lanesFilledHtml, /data-uk="cap:j1"/);
  assert.match(lanesFilledHtml, /data-uk="cap:j2"/);

  // Verify explicit ui contract snapshots & actions
  const contract = JSON.parse(nav.run(`JSON.stringify({
    topic: globalThis.__demoUi.topic(),
    topicById: globalThis.__demoUi.topicById('top_b')?.title,
    topicsCount: globalThis.__demoUi.topics().length,
    memberName: globalThis.__demoUi.member('dex')?.name,
    membersCount: globalThis.__demoUi.members().length,
    ownerName: globalThis.__demoUi.owner()?.name,
    route: globalThis.__demoUi.route(),
    hasIcon: /<svg/.test(globalThis.__demoUi.icon('wrench', 14)),
  })`) as string);
  assert.equal(contract.topic.id, 'top_a');
  assert.equal(contract.topic.title, 'Alpha');
  assert.equal(contract.topicById, 'Beta');
  assert.equal(contract.topicsCount, 2);
  assert.equal(contract.memberName, 'Dex');
  assert.equal(contract.membersCount, 1);
  assert.equal(contract.ownerName, 'lang');
  assert.equal(contract.route.route, 'chat');
  assert.equal(contract.route.tab, 'run');
  assert.equal(contract.route.topicId, 'top_a');
  assert.equal(contract.route.param, null);
  assert.equal(contract.route.panelWide, false);
  assert.equal(typeof contract.route.navSeq, 'number');
  assert.equal(contract.hasIcon, true);

  await nav.run(`(async () => {
    globalThis.__demoUi.go('#chat-top_b');
    globalThis.__demoUi.open('plans', { tab: 'all' });
    globalThis.__dlgErrors = [];
    const origDlgError = typeof dlgError === 'function' ? dlgError : null;
    dlgError = function (msg) { globalThis.__dlgErrors.push(msg); };

    // 1. Real dialogSubmit() + active plugin: resolve closes dialog
    dialog({ title: 'D1', ok: 'Save', on: () => globalThis.__demoUi.save(Promise.resolve('ok')) });
    globalThis.__saveReturn = dialogSubmit();
    await Promise.resolve(); await Promise.resolve();
    globalThis.__saveClosedD1 = S.dialog === null;

    // 2. Real dialogSubmit() + active plugin: reject keeps dialog open and reports error
    dialog({ title: 'DErr', ok: 'Save', on: () => globalThis.__demoUi.save(Promise.reject(new Error('boom'))) });
    const dErr = S.dialog;
    dialogSubmit();
    await Promise.resolve(); await Promise.resolve();
    globalThis.__saveErrStillOpen = S.dialog === dErr;

    // 3. Real dialogSubmit() + disposing a plugin mid-save ignores AbortError and does not pollute a subsequently opened dialog
    const reg2 = { name: 'demo2', revision: '1', routes: [] };
    let ui2 = null;
    hlPluginBind('demo2', reg2, { default(ui) { ui2 = ui; return {}; } });
    let rejectInFlight;
    const inFlight = new Promise((_, rej) => { rejectInFlight = rej; });
    ui2.dialog({ title: 'PluginDialog', ok: 'Save', on: () => ui2.save(inFlight) });
    dialogSubmit();
    reg2.dispose();
    const dOther = { title: 'OtherDialog' };
    S.dialog = dOther;
    rejectInFlight(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
    await Promise.resolve(); await Promise.resolve();
    globalThis.__otherDialogKept = S.dialog === dOther;
    S.dialog = null;
    if (origDlgError) dlgError = origDlgError;
  })()`);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalThis.__navGo)') as string), ['#chat-top_b']);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalThis.__openCalls)') as string), [{ page: 'plans', args: { tab: 'all' } }]);
  assert.equal(nav.run('globalThis.__saveReturn'), false);
  assert.equal(nav.run('globalThis.__saveClosedD1'), true);
  assert.equal(nav.run('globalThis.__saveErrStillOpen'), true);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalThis.__dlgErrors)') as string), ['boom']);
  assert.equal(nav.run('globalThis.__otherDialogKept'), true);

  // Verify unloaded plugin view guard in pdlViewOf triggers pluginLoad and returns empty string without throwing
  const lazyHtml = nav.run(`
    PDL_PLUGIN_FRAGS['lazy'] = { views: { 'lazy.stub': { plugin: 'lazy' } } };
    PDL_VIEWS['lazy.stub'] = { plugin: 'lazy' };
    pdlViewOf('lazy.stub', { mid: 'msg_1' });
  `) as string;
  assert.equal(lazyHtml, '');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalThis.__pluginLoads)') as string), ['lazy']);

  // Verify touchMessage invalidates ONLY the targeted message fingerprint
  const sigsBefore = JSON.parse(nav.run(`JSON.stringify([
    hlStreamEntryFp(HL.topic, { byId: new Map(), savedById: new Map(), archived: false, canCompose: true }, { kind: 'msg', x: { m: HL.topic.messages[0] } }, new Map(), new Map(), new Map()),
    hlStreamEntryFp(HL.topic, { byId: new Map(), savedById: new Map(), archived: false, canCompose: true }, { kind: 'msg', x: { m: HL.topic.messages[1] } }, new Map(), new Map(), new Map()),
  ])`) as string);
  nav.run(`globalThis.__demoMsgBadge['msg_2'] = '运行中 · 3s'; globalThis.__demoUi.touchMessage('top_a', 'msg_2');`);
  const sigsAfter = JSON.parse(nav.run(`JSON.stringify([
    hlStreamEntryFp(HL.topic, { byId: new Map(), savedById: new Map(), archived: false, canCompose: true }, { kind: 'msg', x: { m: HL.topic.messages[0] } }, new Map(), new Map(), new Map()),
    hlStreamEntryFp(HL.topic, { byId: new Map(), savedById: new Map(), archived: false, canCompose: true }, { kind: 'msg', x: { m: HL.topic.messages[1] } }, new Map(), new Map(), new Map()),
  ])`) as string);
  assert.equal(sigsAfter[0], sigsBefore[0], 'untouched message keeps identical signature');
  assert.notEqual(sigsAfter[1], sigsBefore[1], 'touched message updates signature');

  const msg2Html = nav.run(`pvNode(PDL_NODES['chat.node/peer'], {
    mid: 'msg_2', who: { name: 'Dex' }, from: { kind: 'member', id: 'dex' }, time: '12:00', segs: [], actx: {},
  }, {})`) as string;
  assert.match(msg2Html, /运行中 · 3s/);

  // Verify onTopicChange fires on topic switch and stops after dispose
  nav.run(`
    fetch = () => new Promise(() => {});
    HL.topic = { ...HL.topic, id: 'top_a' };
    RENDER_AFTER.forEach(function (f) { f(); });
    HL.topic = { ...HL.topic, id: 'top_b' };
    RENDER_AFTER.forEach(function (f) { f(); });
  `);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(globalThis.__uiEvents)') as string).slice(-1), [
    { next: 'top_b', prev: 'top_a' },
  ]);

  // Verify dispose unsubscribes onTopicChange and blocks stale render/touchMessage calls
  nav.run(`
    PLUG_INDEX.get('demo').dispose();
    HL.topic = { ...HL.topic, id: 'top_a' };
    RENDER_AFTER.forEach(function (f) { f(); });
  `);
  assert.equal(JSON.parse(nav.run('JSON.stringify(globalThis.__uiEvents)') as string).at(-1).next, 'top_b', 'disposed plugin no longer receives onTopicChange');
  const verBeforeStale = nav.run(`hlMsgPluginVer('top_a', 'msg_2')`);
  nav.run(`globalThis.__demoUi.touchMessage('top_a', 'msg_2');`);
  assert.equal(nav.run(`hlMsgPluginVer('top_a', 'msg_2')`), verBeforeStale, 'disposed plugin cannot touch messages');
});

test('background console frontend is fully decoupled into src/plugins/background/console with zero globals and clean enable/disable lifecycle', async () => {
  // 1. Static decoupling guard: console/app/ and theme.json contain zero background-specific logic
  const appFiles = ['api.js', 'boot.js', 'pages.js', 'plugins.js', 'topic-nav.js'];
  for (const file of appFiles) {
    const src = read('app/' + file);
    assert.doesNotMatch(src, /\/api\/jobs|background\.changed|hlRunRefreshJobs|hlRunReadJobs|hlRunStopJob|hlRunMoreJobs|hlOpenJobAddress|jobRunners|liveByMessage/, `${file} has no background-specific code`);
  }
  const themeSrc = read('theme/theme.json');
  assert.doesNotMatch(themeSrc, /jobRunners|hl-run-jobs|hlRunMoreJobs|hlRunStopJob|@jobTip/, 'theme.json has no hardcoded background blocks');

  // 2. Static zero-global guard for src/plugins/background/console/view.mjs
  const bgViewSrc = readPlugin('background/console/view.mjs');
  assert.doesNotMatch(
    bgViewSrc,
    /(?<!\.)\b(?:HL|HLP|HU|S|A|VM|render|hlFetch|hlSave|hlFail|hlTopic|hlMember|hlGo|hlOpen|hlTook|pdlKeyed|pdlKeyedList|tc|toast|icon)\b/,
    'background/console/view.mjs must not reference shell globals',
  );

  // 3. Full lifecycle: topic tree indicators, message body running state, composer capsules, and clean disable
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/capsules.js', 'pdl/library/page.js', 'pdl/library/message.js', 'pdl/library/rows.js', 'pdl/library/tabs.js', 'pdl/library/blocks.js');
  nav.run(`
    Object.assign(PDL_VIEWS, JSON.parse(JSON.stringify(pdl.views)));
    Object.assign(PDL_NODES, JSON.parse(JSON.stringify(pdl.nodes)));
    PDL_SLOTS['chat.msg'] = pdlClone(pdl.slots['chat.msg']);
    pdlBaseTake();
    HL.owner = { id: 'owner', name: 'lang', handle: 'lang' };
    HL.members = [{ id: 'ann', name: 'Ann', handle: '@ann', tint: 1, enabled: true }];
    fixtureTopics([
      { id: 'top_p', title: 'Parent', tags: [], archivedAt: null },
      { id: 'top_c', title: 'Child', parentId: 'top_p', tags: [], archivedAt: null },
    ]);
    HL_NAV.state.apply([{ type: 'set', path: ['top_p', 'top_c'], group: 'tree', values: { runningJobs: 2 } }]);
    HL.topic = { id: 'top_c', chatView: 'floors', messages: [
      { id: 'msg_job', seq: 1, from: { kind: 'member', id: 'ann' }, content: 'Started', createdAt: 1000 },
    ], live: {}, unread: [], turns: {}, draft: {}, draftTargets: {}, text: '', topicRefs: [], attach: [], before: null, more: false, expandedRetries: new Set(), expandedFloors: new Set() };
    S.route = 'chat';
    hlFetch = (method, path) => {
      if (path.startsWith('/api/jobs')) return Promise.resolve([
        { id: 'j_live', topicId: 'top_c', messageId: 'msg_job', memberId: 'ann', status: 'starting', command: 'serve', note: 'Dev server', startedAt: 5000 },
      ]);
      return Promise.resolve([]);
    };
  `);
  mountConsolePlugin(nav, 'background');
  await nav.run(`(async () => { PLUG_INDEX.get('background').ui.update(); await new Promise(r => setTimeout(r, 15)); })()`);

  // Topic tree indicator present on child row and collapsed parent summary
  const childDots = JSON.parse(nav.run(`JSON.stringify(hlNavTopicRow(hlTopic('top_c'), true).pluginDots)`) as string);
  assert.equal(childDots.length, 1);
  assert.equal(childDots[0].dot, 'run');
  assert.match(childDots[0].tip, /2 条后台命令运行中/);
  const parentCollapsedTip = nav.run(`hlCollapsedTopicTip(HL_NAV.state.totals(['top_p'], 'tree', true), '子主题', ['top_p'], false)`) as string;
  assert.match(parentCollapsedTip, /2 条后台命令运行中/);

  // Composer run lane merges member runners and background job capsules into ONE shared .rstack
  const mergedComposerHtml = nav.run(`(() => {
    HL.topic.live = { ann: { memberId: 'ann', status: 'streaming', startedAt: 2000, mid: 'msg_live', parts: [] } };
    return pdlViewOf('chat.composer', VM.hlComposer());
  })()`) as string;
  const runLaneMatch = mergedComposerHtml.match(/data-lane="run"[^>]*><div class="lane-in">([\s\S]*?)<\/div><\/div><div class="lane/);
  assert.ok(runLaneMatch, 'composer.run lane rendered');
  const runLaneInner = runLaneMatch![1]!;
  assert.equal((runLaneInner.match(/class="rstack(?:\s|")/g) || []).length, 1, 'member and plugin capsules share a single .rstack');
  assert.match(runLaneInner, /class="rstack m" style="--n:2"/, 'combined stack reports total count --n:2');
  assert.match(runLaneInner, /data-uk="cap:ann"[^>]*style="[^"]*--z:1"/, 'member capsule gets --z:1 in shared stack');
  assert.match(runLaneInner, /data-uk="cap:job:j_live"[^>]*style="[^"]*--z:2"/, 'background job capsule gets --z:2 in same .rstack-in');
  assert.doesNotMatch(runLaneInner, /class="vw-view"/, 'no separate .vw-view wrapper splits the capsule stack');

  // Empty capsules stack keeps a hidden single-root anchor for Tier 2 renderLocal (0 <-> 1 transitions)
  const emptyComposerHtml = nav.run(`(() => {
    HL.topic.live = {};
    const prevFetch = hlFetch;
    hlFetch = (m, p) => p.startsWith('/api/jobs') ? Promise.resolve([]) : prevFetch(m, p);
    return pdlViewOf('chat.composer', VM.hlComposer());
  })()`) as string;
  assert.match(emptyComposerHtml, /class="rstack m" style="--n:1"/, 'job capsule alone renders single visible .rstack');
  await nav.run(`(async () => { PLUG_INDEX.get('background').ui.events['background.changed']({ topicId: 'top_c' }); await new Promise(r => setTimeout(r, 15)); })()`);
  const bothEmptyHtml = nav.run(`pdlViewOf('chat.composer', VM.hlComposer())`) as string;
  assert.match(bothEmptyHtml, /<span class="rstack m" style="--n:0" hidden[^>]*data-pv="capsules:composer\.run\.capsules@[^"]*"><span class="rstack-in"><\/span><\/span>/, 'empty stack keeps hidden single-root anchor');

  // Restore live job + member before disable check
  nav.run(`
    HL.topic.live = { ann: { memberId: 'ann', status: 'streaming', startedAt: 2000, mid: 'msg_live', parts: [] } };
    hlFetch = (m, p) => p.startsWith('/api/jobs')
      ? Promise.resolve([{ id: 'j_live', topicId: 'top_c', messageId: 'msg_job', memberId: 'ann', status: 'starting', command: 'serve', note: 'Dev server', startedAt: 5000 }])
      : Promise.resolve([]);
  `);
  await nav.run(`(async () => { PLUG_INDEX.get('background').ui.events['background.changed']({ topicId: 'top_c' }); await new Promise(r => setTimeout(r, 15)); })()`);

  // Custom theme upgraded from pre-composer.run.capsules base (saved composer.lanes.order + { ref: 'plugin:background/composer-jobs' } inside composer.run.items)
  // must preserve saved lane order AND migrate the stale ref into composer.run.capsules.from with zero console.error noise.
  const upgradeResult = nav.run(`(() => {
    const errs = [];
    const prevErr = console.error;
    console.error = (...a) => errs.push(a.join(' '));
    try {
      const oldBaseView = pdlRootNow('views', 'chat.composer');
      const oldRunLane = oldBaseView.blocks[0].blocks[0].lanes[0];
      delete oldRunLane.items[0].key;
      const oldUserView = pdlClone(oldBaseView);
      oldUserView.blocks[0].blocks[0].order = ['balance', 'notice', 'run'];
      oldUserView.blocks[0].blocks[0].lanes[0].items.push({ ref: 'plugin:background/composer-jobs' });
      oldUserView.blocks[0].blocks[0].lanes[0].items.push({ ref: 'plugin:removed/orphan-control' });

      const up = pdlUpgrade({
        full: { views: { 'chat.composer': oldUserView } },
        base: { v: 'old', slots: {}, views: { 'chat.composer': oldBaseView } },
      });
      PDL_VIEWS['chat.composer'] = up.full.views['chat.composer'];
      pdlInsertsApply();

      const upgradedLanesBlock = PDL_VIEWS['chat.composer'].blocks[0].blocks[0];
      const savedOrder = Array.isArray(upgradedLanesBlock.order) ? upgradedLanesBlock.order.slice() : null;
      const upgradedRunLane = upgradedLanesBlock.lanes.find((l) => l && l.key === 'composer.run');
      const capBlock = upgradedRunLane.items.find((x) => x && x.type === 'capsules');
      const misplacedInItems = upgradedRunLane.items.some((x) => x && (x.key === 'plugin:background/composer-jobs' || x.ref === 'plugin:background/composer-jobs' || (!x.type && (x.vm || x.from))));
      const inCapFrom = !!(capBlock && Array.isArray(capBlock.from) && capBlock.from.some((x) => x && x.key === 'plugin:background/composer-jobs'));
      const html = pdlViewOf('chat.composer', VM.hlComposer());
      const renderedLaneOrder = [...html.matchAll(/data-lane="([^"]+)"/g)].map((m) => m[1]);
      const runLane = html.match(/data-lane="run"[^>]*><div class="lane-in">([\\s\\S]*?)<\\/div><\\/div>(?:<div class="lane|<\\/div>)/);
      const inner = runLane ? runLane[1] : '';

      // Also verify hidden: true on an old ref carries over cleanly without errors
      const hiddenUserView = pdlClone(oldBaseView);
      hiddenUserView.blocks[0].blocks[0].lanes[0].items.push({ ref: 'plugin:background/composer-jobs', hidden: true });
      const upHidden = pdlUpgrade({
        full: { views: { 'chat.composer': hiddenUserView } },
        base: { v: 'old', slots: {}, views: { 'chat.composer': oldBaseView } },
      });
      PDL_VIEWS['chat.composer'] = upHidden.full.views['chat.composer'];
      pdlInsertsApply();
      const hiddenHtml = pdlViewOf('chat.composer', VM.hlComposer());

      // Restore baseline chat.composer before subsequent assertions
      PDL_VIEWS['chat.composer'] = pdlClone(PDL_BASE.views['chat.composer']);
      pdlInsertsApply();
      return { errs, savedOrder, renderedLaneOrder, misplacedInItems, inCapFrom, inner, hiddenHtml };
    } finally {
      console.error = prevErr;
    }
  })()`) as { errs: string[]; savedOrder: string[] | null; renderedLaneOrder: string[]; misplacedInItems: boolean; inCapFrom: boolean; inner: string; hiddenHtml: string };
  assert.deepEqual(Array.from(upgradeResult.errs), [], 'upgrading custom theme with old composer-jobs ref and orphan plugin ref produces zero console errors');
  assert.deepEqual(Array.from(upgradeResult.savedOrder || []), ['balance', 'notice', 'run'], 'pdlUpgrade preserves saved composer.lanes.order array');
  assert.deepEqual(Array.from(upgradeResult.renderedLaneOrder), ['balance', 'notice', 'run'], 'upgraded composer renders lanes in preserved custom order');
  assert.equal(upgradeResult.misplacedInItems, false, 'stale composer-jobs ref is removed from composer.run.items');
  assert.equal(upgradeResult.inCapFrom, true, 'background composer-jobs capsule source lands in composer.run.capsules.from');
  assert.equal((upgradeResult.inner.match(/class="rstack(?:\s|")/g) || []).length, 1, 'upgraded custom theme still renders one shared .rstack');
  assert.match(upgradeResult.inner, /class="rstack m" style="--n:2"/);
  assert.match(upgradeResult.inner, /data-uk="cap:ann"[^>]*style="[^"]*--z:1"/);
  assert.match(upgradeResult.inner, /data-uk="cap:job:j_live"[^>]*style="[^"]*--z:2"/);
  assert.doesNotMatch(upgradeResult.hiddenHtml, /cap:job:j_live/, 'hidden flag on legacy ref is preserved after migration');

  // Message body renders running status via chat.msg.body insert
  const msgHtmlEnabled = nav.run(`pvNode(PDL_NODES['chat.node/peer'], {
    mid: 'msg_job', who: { name: 'Ann' }, from: { kind: 'member', id: 'ann' }, time: '12:00', segs: [], actx: {},
  }, {})`) as string;
  assert.match(msgHtmlEnabled, /常驻服务启动中/);

  // Reserved and duplicate topic query params throw
  assert.throws(() => nav.run(`hlPluginBind('badq', { routes: [] }, { default(ui) { ui.registerTopicQuery('source', () => {}); return {}; } })`), /Reserved or invalid/);
  assert.throws(() => nav.run(`hlPluginBind('dupq', { routes: [] }, { default(ui) { ui.registerTopicQuery('job', () => {}); return {}; } })`), /already registered/);

  // Disabling background withdraws indicator, message body status, query handler, composer job capsule, and bumps message plugin epoch
  const fpBeforeDisable = nav.run(`hlStreamEntryFp(HL.topic, { byId: new Map(), savedById: new Map(), archived: false, canCompose: true }, { kind: 'msg', x: { m: HL.topic.messages[0] } }, new Map(), new Map(), new Map())`) as string;
  nav.run(`hlPluginIndexApply([], {});`);
  const fpAfterDisable = nav.run(`hlStreamEntryFp(HL.topic, { byId: new Map(), savedById: new Map(), archived: false, canCompose: true }, { kind: 'msg', x: { m: HL.topic.messages[0] } }, new Map(), new Map(), new Map())`) as string;
  assert.notEqual(fpAfterDisable, fpBeforeDisable, 'disabling plugin invalidates message fingerprint');
  assert.deepEqual(JSON.parse(nav.run(`JSON.stringify(hlNavTopicRow(hlTopic('top_c'), true).pluginDots)`) as string), []);
  assert.equal(nav.run(`hlTopicQueryHandler('job')`), null);
  const composerAfterDisable = nav.run(`pdlViewOf('chat.composer', VM.hlComposer())`) as string;
  assert.match(composerAfterDisable, /class="rstack m" style="--n:1"/, 'disabling background leaves member capsule intact with --n:1');
  assert.doesNotMatch(composerAfterDisable, /cap:job:j_live/, 'disabling background removes job capsule from shared stack');
  const msgHtmlDisabled = nav.run(`pvNode(PDL_NODES['chat.node/peer'], {
    mid: 'msg_job', who: { name: 'Ann' }, from: { kind: 'member', id: 'ann' }, time: '12:00', segs: [], actx: {},
  }, {})`) as string;
  assert.doesNotMatch(msgHtmlDisabled, /常驻服务启动中/);
});

test('job deep-link paging target, highlight, and after callback invalidate on topic switch or leaving execution', async () => {
  const { run } = runPanel();
  run(`
    const page1 = Array.from({ length: 21 }, (_, i) => ({
      id: 'j' + (i + 1), topicId: 'first', memberId: 'echo', status: 'completed', command: 'cmd ' + (i + 1), startedAt: 100 - i,
    }));
    const page2 = [
      { id: 'j21', topicId: 'first', memberId: 'echo', status: 'completed', command: 'cmd 21', startedAt: 79 },
      { id: 'j22', topicId: 'first', memberId: 'echo', status: 'completed', command: 'cmd 22', startedAt: 78 },
    ];
    let heldPage1 = null;
    const highlighted = [];
    let afterCalls = 0;
    hlWorkbenchSourceRegion = (viewId) => ({ viewId });
    hlWorkbenchSourceItem = (_region, _attr, key) => ({
      offsetWidth: 0,
      scrollIntoView() { highlighted.push('scroll:' + key); },
      classList: { remove() {}, add(cls) { highlighted.push(cls + ':' + key); } },
    });
    replies.set(jobsPath('first'), () => {
      if (heldPage1) {
        const current = heldPage1;
        heldPage1 = null;
        return current.promise;
      }
      return page1;
    });
    replies.set(jobsPath('first', 'j20'), () => page2);
    replies.set(jobsPath('second'), () => []);
    fixtureTopics([
      { id: 'first', title: 'First', tags: [], archivedAt: null },
      { id: 'second', title: 'Second', tags: [], archivedAt: null },
    ]);
    hlRunShow = () => showPanel('run');
  `);

  // Case 1: open #chat-first?job=j22 with delayed page 1 -> switch to second -> return to first -> open Execution manually
  await run(`(async () => {
    await hlOpenTopic('first');
    showPanel(null);
    const delay1 = Promise.withResolvers();
    heldPage1 = delay1;
    globalThis.__delay1 = delay1;
    hlOpen('#chat-first?job=j22', () => { afterCalls++; });
    await new Promise(r => setTimeout(r, 10));
    await hlOpenTopic('second');
    showPanel(null);
    await hlOpenTopic('first');
    showPanel('run');
    await new Promise(r => setTimeout(r, 20));
    globalThis.__delay1.resolve(page1);
    await new Promise(r => setTimeout(r, 20));
  })()`);
  assert.equal(run(`requested(jobsPath('first', 'j20'))`), 0, 'returning to topic A must not inherit stale deep-link target or request page 2');
  assert.deepEqual(JSON.parse(run('JSON.stringify(highlighted)') as string), [], 'stale deep-link must not scroll or highlight after topic switch');
  assert.equal(run('afterCalls'), 0, 'stale deep-link must not invoke after after topic switch');

  // Case 2: stay on topic A, open #chat-first?job=j22 with delayed page 1 -> close Execution -> reopen Execution
  await run(`(async () => {
    showPanel(null);
    const delay2 = Promise.withResolvers();
    heldPage1 = delay2;
    globalThis.__delay2 = delay2;
    hlOpen('#chat-first?job=j22', () => { afterCalls++; });
    await new Promise(r => setTimeout(r, 10));
    showPanel(null);
    showPanel('run');
    await new Promise(r => setTimeout(r, 20));
    globalThis.__delay2.resolve(page1);
    await new Promise(r => setTimeout(r, 20));
  })()`);
  assert.equal(run(`requested(jobsPath('first', 'j20'))`), 0, 'leaving and reopening execution must not inherit stale deep-link target or request page 2');
  assert.deepEqual(JSON.parse(run('JSON.stringify(highlighted)') as string), [], 'stale deep-link must not highlight after leaving execution');
  assert.equal(run('afterCalls'), 0, 'stale deep-link must not invoke after after leaving execution');

  // Case 3: uninterrupted deep-link still pages to page 2, highlights target, and invokes after once
  await run(`(async () => {
    showPanel(null);
    hlOpen('#chat-first?job=j22', () => { afterCalls++; });
    await new Promise(r => setTimeout(r, 30));
  })()`);
  assert.equal(run(`requested(jobsPath('first', 'j20'))`), 1, 'active deep-link pages to page 2 to locate j22');
  assert.deepEqual(JSON.parse(run('JSON.stringify(highlighted)') as string), ['scroll:j22', 'is-hi:j22']);
  assert.equal(run('afterCalls'), 1);
});

test('all built-in plugin console/view.mjs modules use explicit ui contract with zero shell global references', () => {
  const browserGlobals = new Set([
    'document', 'location', 'history', 'navigator', 'console', 'performance', 'PerformanceObserver', 'TextDecoderStream',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'queueMicrotask',
    'fetch', 'EventSource', 'WebSocket', 'AbortController', 'AbortSignal', 'URL', 'URLSearchParams', 'Blob', 'File', 'FileReader',
    'FormData', 'Headers', 'Request', 'Response', 'TextEncoder', 'TextDecoder', 'ResizeObserver', 'MutationObserver', 'IntersectionObserver',
    'CustomEvent', 'Event', 'EventTarget', 'MessageChannel', 'DOMRect', 'KeyboardEvent', 'MouseEvent', 'CSS', 'DOMParser', 'HTMLElement', 'Node', 'Element', 'Range', 'Selection',
    'getSelection', 'getComputedStyle', 'matchMedia', 'localStorage', 'sessionStorage', 'crypto', 'atob', 'btoa', 'structuredClone',
    'Object', 'Array', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise', 'Symbol', 'Proxy', 'Reflect', 'Date', 'Math', 'JSON',
    'Number', 'String', 'Boolean', 'RegExp', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'Intl', 'Function', 'BigInt',
    'Uint8Array', 'ArrayBuffer', 'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent', 'decodeURIComponent',
    'encodeURI', 'decodeURI', 'undefined', 'NaN', 'Infinity',
  ]);
  const globalRoots = new Set(['window', 'globalThis', 'self']);
  const allowedGlobalProps = new Set([
    'addEventListener', 'removeEventListener', 'dispatchEvent', 'open', 'close', 'focus', 'blur',
    'location', 'history', 'navigator', 'document', 'console', 'performance', 'PerformanceObserver', 'localStorage', 'sessionStorage',
    'innerWidth', 'innerHeight', 'devicePixelRatio', 'matchMedia', 'getComputedStyle', 'getSelection', 'requestAnimationFrame',
    'cancelAnimationFrame', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'fetch', 'crypto',
  ]);

  const checkFiles = (files: Record<string, string>): Record<string, string[]> => {
    const sfMap = new Map<string, ts.SourceFile>();
    for (const [name, src] of Object.entries(files)) {
      sfMap.set(name, ts.createSourceFile(name, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS));
    }
    const host: ts.CompilerHost = {
      getSourceFile: (fileName) => sfMap.get(fileName),
      writeFile: () => {},
      getCurrentDirectory: () => '',
      getDirectories: () => [],
      fileExists: (fileName) => sfMap.has(fileName),
      readFile: (fileName) => files[fileName],
      getCanonicalFileName: (fileName) => fileName,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
      getDefaultLibFileName: () => 'lib.d.ts',
    };
    const program = ts.createProgram(Object.keys(files), {
      allowJs: true,
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      noLib: true,
      noEmit: true,
      types: [],
    }, host);
    const checker = program.getTypeChecker();

    const isRef = (node: ts.Identifier): boolean => {
      const p = node.parent;
      if (!p) return false;
      if (ts.isPropertyAccessExpression(p) && p.name === node) return false;
      if (ts.isPropertyAssignment(p) && p.name === node) return false;
      if (ts.isMethodDeclaration(p) && p.name === node) return false;
      if (ts.isGetAccessorDeclaration(p) && p.name === node) return false;
      if (ts.isSetAccessorDeclaration(p) && p.name === node) return false;
      if (ts.isPropertyDeclaration(p) && p.name === node) return false;
      if (ts.isLabeledStatement(p) && p.label === node) return false;
      if ((ts.isBreakStatement(p) || ts.isContinueStatement(p)) && p.label === node) return false;
      if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return false;
      if (ts.isExportSpecifier(p) && (p.parent.parent.moduleSpecifier || (p.propertyName && p.name === node))) return false;
      if (ts.isBindingElement(p) && (p.propertyName === node || p.name === node)) return false;
      if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isClassDeclaration(p) || ts.isClassExpression(p)) && p.name === node) return false;
      return true;
    };

    const findComputedMemberForDecl = (
      ref: ts.Identifier,
      decl: ts.Declaration,
    ): ts.MethodDeclaration | ts.GetAccessorDeclaration | ts.SetAccessorDeclaration | null => {
      let cur: ts.Node | undefined = ref;
      while (cur) {
        if (
          ts.isComputedPropertyName(cur) &&
          cur.parent &&
          (ts.isMethodDeclaration(cur.parent) || ts.isGetAccessorDeclaration(cur.parent) || ts.isSetAccessorDeclaration(cur.parent)) &&
          cur.parent.name === cur
        ) {
          const body = cur.parent.body;
          if (body && decl.pos >= body.pos && decl.end <= body.end) return cur.parent;
        }
        cur = cur.parent;
      }
      return null;
    };

    const isInNonArrowFn = (node: ts.Identifier): boolean => {
      let cur: ts.Node | undefined = node.parent;
      while (cur) {
        if (ts.isFunctionLike(cur) && !ts.isArrowFunction(cur)) return true;
        cur = cur.parent;
      }
      return false;
    };

    const results: Record<string, string[]> = {};
    for (const [name, sf] of sfMap) {
      const free = new Set<string>();
      const hasLocalDecl = (node: ts.Identifier): boolean => {
        const p = node.parent;
        const sym = ts.isShorthandPropertyAssignment(p) && p.name === node
          ? checker.getShorthandAssignmentValueSymbol(p)
          : ts.isExportSpecifier(p)
            ? checker.getExportSpecifierLocalTargetSymbol(p)
            : checker.getSymbolAtLocation(node);
        const decls = (sym?.declarations ?? []).filter((d) => d.getSourceFile() === sf);
        if (!decls.length) return false;
        const leakedMember = decls.map((d) => findComputedMemberForDecl(node, d)).find(Boolean) ?? null;
        if (!leakedMember) return true;
        return checker.getSymbolsInScope(leakedMember.parent, ts.SymbolFlags.Value)
          .some((s) => s.name === node.text && (s.declarations ?? []).some((d) => d.getSourceFile() === sf));
      };
      const visit = (node: ts.Node) => {
        if (ts.isIdentifier(node) && isRef(node)) {
          const bound = (node.text === 'arguments' && isInNonArrowFn(node)) || hasLocalDecl(node);
          if (!bound) {
            if (globalRoots.has(node.text)) {
              const p = node.parent;
              if (ts.isPropertyAccessExpression(p) && p.expression === node) {
                if (!allowedGlobalProps.has(p.name.text)) free.add(`${node.text}.${p.name.text}`);
              } else {
                free.add(node.text);
              }
            } else if (!browserGlobals.has(node.text)) {
              free.add(node.text);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      results[name] = [...free].sort();
    }
    return results;
  };

  // Gate self-checks powered by TypeScript's own TypeChecker lexical symbol resolution.
  const selfChecks = checkFiles({
    'sibling-block.mjs': 'export default function () { if (true) { const hlOpen = 1; } hlOpen("#chat-1"); }',
    'window-prop.mjs': 'export default function () { window.hlOpen("#chat-1"); globalThis.HL.topic; window["hlFetch"](); const { render } = window; const w = self; w.foo(); }',
    'method-name.mjs': 'export default function () { return { hlOpen() { return hlOpen("#chat-1"); } }; }',
    'param-default.mjs': 'export default function () { function f(x = hlOpen) { const hlOpen = 1; return x + hlOpen; } return f; }',
    'param-destruct-default.mjs': 'export default function () { function f({ x = hlOpen } = {}, [y = hlFetch] = []) { return [x, y]; } return f; }',
    'computed-method.mjs': 'export default function () { return { [HL.key]() { const HL = 1; return HL; } }; }',
    'computed-method-nested.mjs': 'export default function () { return { [(() => { const k = HL.key; return k; })()]() { const HL = 1; return HL; } }; }',
    'computed-method-outer.mjs': 'export default function () { const HL = { key: "k" }; return { [HL.key]() { const HL = 1; return HL; } }; }',
    'outer-bound.mjs': 'export default function () { const hlOpen = () => 1; return { hlOpen() { return hlOpen(); } }; }',
    'for-var.mjs': 'export default function (obj, arr) { for (var k in obj) {} for (var i = 0; i < 1; i++) {} for (var x of arr) {} return [k, i, x]; }',
    'default-callback.mjs': 'export default function (ui) { function makeAction(open = () => navigate("home"), navigate = ui.go) { return { actions: { open } }; } return makeAction(); }',
    'loop-destructuring.mjs': 'export default function (ui) { for (const [open = () => navigate("home"), navigate] of [[undefined, ui.go]]) { return { actions: { open } }; } }',
    'named-class.mjs': 'export default function () { const base = read => class { static read = read; }; const View = class Panel extends base(() => Panel.name) {}; return { actions: { open: View.read } }; }',
    'for-destruct.mjs': 'export default function (pairs) { for (const [a, b = a] of pairs) { void b; } for (const [c = hlOpen] of pairs) { void c; } }',
    'class-methods.mjs': 'export default function () { return class C { [HL.key]() {} hlOpen() { return hlOpen(); } selfRef() { return C; } }; }',
    'shorthand-export.mjs': 'export default function () { return { hlOpen }; } export { hlFetch };',
  });
  assert.deepEqual(selfChecks['sibling-block.mjs'], ['hlOpen']);
  assert.deepEqual(selfChecks['window-prop.mjs'], ['globalThis.HL', 'self', 'window', 'window.hlOpen']);
  assert.deepEqual(selfChecks['method-name.mjs'], ['hlOpen']);
  assert.deepEqual(selfChecks['param-default.mjs'], ['hlOpen']);
  assert.deepEqual(selfChecks['param-destruct-default.mjs'], ['hlFetch', 'hlOpen']);
  assert.deepEqual(selfChecks['computed-method.mjs'], ['HL']);
  assert.deepEqual(selfChecks['computed-method-nested.mjs'], ['HL']);
  assert.deepEqual(selfChecks['computed-method-outer.mjs'], []);
  assert.deepEqual(selfChecks['outer-bound.mjs'], []);
  assert.deepEqual(selfChecks['for-var.mjs'], []);
  assert.deepEqual(selfChecks['default-callback.mjs'], []);
  assert.deepEqual(selfChecks['loop-destructuring.mjs'], []);
  assert.deepEqual(selfChecks['named-class.mjs'], []);
  assert.deepEqual(selfChecks['for-destruct.mjs'], ['hlOpen']);
  assert.deepEqual(selfChecks['class-methods.mjs'], ['HL', 'hlOpen']);
  assert.deepEqual(selfChecks['shorthand-export.mjs'], ['hlFetch', 'hlOpen']);

  const pluginsRoot = fileURLToPath(new URL('../src/plugins/', import.meta.url));
  const pluginDirs = readdirSync(pluginsRoot).filter((name) => existsSync(`${pluginsRoot}${name}/console/view.mjs`)).sort();
  assert.ok(pluginDirs.length >= 16, `expected at least 16 built-in plugin console/view.mjs files, found ${pluginDirs.length}`);
  const pluginFiles: Record<string, string> = {};
  for (const plugin of pluginDirs) {
    pluginFiles[`${plugin}.mjs`] = readFileSync(`${pluginsRoot}${plugin}/console/view.mjs`, 'utf8');
  }
  const checkedPlugins = checkFiles(pluginFiles);
  const violations: Record<string, string[]> = {};
  for (const plugin of pluginDirs) {
    const globals = checkedPlugins[`${plugin}.mjs`] ?? [];
    if (globals.length) violations[plugin] = globals;
  }
  assert.deepEqual(violations, {}, 'built-in plugin view.mjs modules must not reference shell globals');
});

test('pop head slot keeps hl.inbox and hl.pop headers fixed outside .float-body and omits empty .float-head', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/identity.js', 'pdl/library/page.js', 'pdl/library/rows.js', 'pdl/library/overlays.js', 'pdl/library/shell.js', 'pdl/library/blocks.js');
  assert.equal(nav.run('PDL_SCHEMA.pop.head'), 1);

  const inboxPop = JSON.parse(readPlugin('inbox/console/pdl.json')).views['inbox.drawer'].blocks[0];
  const hlPop = pdl.views['hl.pop'].blocks[0];
  assert.equal(inboxPop.head?.[0]?.type, 'head');
  assert.equal(inboxPop.head?.[0]?.close, 'inbox.drawer');
  assert.equal(inboxPop.blocks.some((b: { type?: string }) => b.type === 'head'), false);
  assert.equal(hlPop.head?.[0]?.type, 'head');
  assert.equal(hlPop.head?.[0]?.when, '$.heading');
  assert.equal(hlPop.blocks.some((b: { type?: string }) => b.type === 'head'), false);

  nav.run(`
    Object.assign(PDL_VIEWS, ${JSON.stringify({ 'inbox.drawer': JSON.parse(readPlugin('inbox/console/pdl.json')).views['inbox.drawer'], 'hl.pop': pdl.views['hl.pop'] })});
    PDL_POPUPS['inbox.drawer'] = ${JSON.stringify(JSON.parse(readPlugin('inbox/console/pdl.json')).popups['inbox.drawer'])};
    VM['plugin:inbox/drawer'] = () => ({ title: '收件箱', none: true, groups: [], hasUnread: false, manyNotices: false, hasMuted: false, muted: [], mutedCount: 0 });
    VM.hlPop = () => ({ label: '选择成员', heading: '发给谁', down: true, tags: false, empty: '无', items: [{ id: 'a', title: 'Dex', act: 'noop' }] });
  `);

  const inboxHtml = nav.run("pdlViewDraw('inbox.drawer')") as string;
  assert.match(inboxHtml, /<div class="float-head" data-pop-handle><div class="ws-dhead">[\s\S]*?<h2 class="ws-h">收件箱<\/h2>[\s\S]*?data-act="close" data-popup="inbox\.drawer"[\s\S]*?<\/div><\/div><div class="scroll float-body">/);
  assert.doesNotMatch(inboxHtml, /<div class="scroll float-body">[\s\S]*?class="ws-dhead"/);

  const popWithHeadingHtml = nav.run("pdlViewDraw('hl.pop')") as string;
  assert.match(popWithHeadingHtml, /<div class="float-head" data-pop-handle><div class="ws-dhead">[\s\S]*?<h2 class="ws-h">发给谁<\/h2>[\s\S]*?<\/div><\/div><div class="scroll float-body">/);

  nav.run(`VM.hlPop = () => ({ label: '筛选标签', heading: '', down: true, tags: true, items: [{ tag: 'a', title: 'hostlet' }] });`);
  const popWithoutHeadingHtml = nav.run("pdlViewDraw('hl.pop')") as string;
  assert.doesNotMatch(popWithoutHeadingHtml, /class="float-head"/);
  assert.match(popWithoutHeadingHtml, /<div class="scroll float-body">/);

  const partsCss = read('pdl/library/css/parts.css');
  assert.match(partsCss, /\.float-head > \.ws-dhead\s*\{[^}]*flex:\s*1 1 auto;[^}]*min-width:\s*0;[^}]*flex-wrap:\s*nowrap/);
  assert.match(partsCss, /\.float-head > \.ws-dhead > \.ws-acts\s*\{\s*flex:\s*none;\s*\}/);
});

test('instant config controls show saving state, guard beforeunload while in flight, and roll back failed drafts', async () => {
  const nav = consoleNav(true);
  nav.run(`
    const winListeners = new Map();
    globalThis.window = {
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      },
      dispatch(type) {
        const event = { defaultPrevented: false, returnValue: undefined, preventDefault() { this.defaultPrevented = true; } };
        for (const fn of (winListeners.get(type) || [])) fn(event);
        return event;
      }
    };
  `);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/plugin-form.js', 'app/config-form.js');
  nav.run(`
    let renders = 0;
    const errors = [];
    render = () => { renders++; };
    markDirty = () => {};
    hlFail = (err) => { errors.push(err && err.message || String(err)); };
    const pending = [];
    hlFetch = (method, path, body) => new Promise((resolve, reject) => {
      pending.push({ method, path, body, resolve, reject });
    });
    const browserGroup = {
      scope: 'plugin:console',
      stateKey: 'plugin:console:browser',
      fields: [{
        key: 'browser',
        kind: 'select',
        label: '外部链接浏览器',
        value: 'firefox',
        default: 'system',
        managedBy: 'console.browser_set',
        managedCall: { method: 'POST', path: '/api/console/browser', key: 'browser' },
        options: [
          { value: 'system', label: '跟随系统' },
          { value: 'firefox', label: 'Firefox' },
          { value: 'chrome', label: 'Google Chrome' },
        ],
      }],
    };
    hlConfigRefresh = async () => {};
    cfModel(browserGroup);
    CHANGES.cfSel({ target: { value: 'chrome', dataset: { p: browserGroup.stateKey, k: 'browser' }, removeAttribute() {} } });
    // Concurrent edit to the same saving field must be ignored while saving is in flight.
    INPUTS.cfIn({ target: { value: 'system', dataset: { p: browserGroup.stateKey, k: 'browser' }, removeAttribute() {} } });
    const midModel = cfModel(browserGroup);
    const midHtml = configForm(midModel);
    const unloadDuring = window.dispatch('beforeunload');
    // Leaving a batch form must not drop an active instant save state.
    DIRTY.find((d) => d.form === 'cf').drop();
    const stillSavingAfterDrop = pcfAnySaving();
    globalThis.__mid = {
      renders,
      rowSaving: midModel.rows[0].saving,
      rowValue: midModel.rows[0].value,
      midHtml,
      unloadDuring,
      stillSavingAfterDrop,
      pendingCount: pending.length,
    };
  `);
  const mid = JSON.parse(nav.run('JSON.stringify(globalThis.__mid)')) as any;
  assert.ok(mid.renders >= 1);
  assert.equal(mid.rowSaving, true);
  assert.equal(mid.rowValue, 'chrome');
  assert.match(mid.midHtml, /class="status" data-tone="info"><span class="status-t">正在保存…<\/span><\/span>/);
  assert.match(mid.midHtml, /<button type="button" class="select"[^>]*disabled/);
  assert.equal(mid.unloadDuring.defaultPrevented, true);
  assert.equal(mid.unloadDuring.returnValue, '');
  assert.equal(mid.stillSavingAfterDrop, true);
  assert.equal(mid.pendingCount, 1);

  // Rejecting the managed save clears saving, rolls back draft to persisted value, notifies error, and releases beforeunload.
  nav.run(`pending.shift().reject(new Error('browser unavailable'));`);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  const afterFail = JSON.parse(nav.run(`JSON.stringify({
    model: cfModel(browserGroup),
    html: configForm(cfModel(browserGroup)),
    draft: CF_STATES.get(browserGroup.stateKey).draft,
    errors,
    unloadAfter: window.dispatch('beforeunload'),
  })`)) as any;
  assert.equal(afterFail.model.rows[0].saving, false);
  assert.equal(afterFail.model.rows[0].value, 'firefox');
  assert.deepEqual(afterFail.draft, {});
  assert.deepEqual(afterFail.errors, ['browser unavailable']);
  assert.doesNotMatch(afterFail.html, /正在保存…/);
  assert.doesNotMatch(afterFail.html, /<button type="button" class="select"[^>]*disabled/);
  assert.equal(afterFail.unloadAfter.defaultPrevented, false);

  // Multi-field instant group saves each field independently without dropping concurrent sibling edits.
  nav.run(`
    const multi = {
      scope: 'settings',
      fields: [
        { key: 'autoFold', kind: 'boolean', label: '自动折叠', value: false },
        { key: 'mode', kind: 'select', label: '模式', value: 'a', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
      ],
    };
    cfModel(multi);
    A.cfOp({ op: 'bool', p: 'settings', k: 'autoFold' });
    CHANGES.cfSel({ target: { value: 'b', dataset: { p: 'settings', k: 'mode' }, removeAttribute() {} } });
    globalThis.__multiMid = {
      calls: pending.map((p) => [p.method, p.path, p.body]),
      saving: cfModel(multi).rows.map((r) => [r.key, r.saving]),
      html: configForm(cfModel(multi)),
    };
  `);
  const multiMid = JSON.parse(nav.run('JSON.stringify(globalThis.__multiMid)')) as any;
  assert.deepEqual(multiMid.calls, [
    ['PUT', '/api/config', { scope: 'settings', updates: { autoFold: 'true' } }],
    ['PUT', '/api/config', { scope: 'settings', updates: { mode: 'b' } }],
  ]);
  assert.deepEqual(multiMid.saving, [['autoFold', true], ['mode', true]]);
  assert.match(multiMid.html, /<button disabled type="button" class="switch"/);

  // First settles (still 1 in-flight -> beforeunload remains active), second fails -> rolls back only second field.
  nav.run(`
    hlConfigRefresh = async () => { multi.fields[0].value = true; };
    pending.shift().resolve({ saved: true });
  `);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  const between = JSON.parse(nav.run(`JSON.stringify({
    saving: cfModel(multi).rows.map((r) => [r.key, r.saving]),
    unloadBetween: window.dispatch('beforeunload'),
  })`)) as any;
  assert.deepEqual(between.saving, [['autoFold', false], ['mode', true]]);
  assert.equal(between.unloadBetween.defaultPrevented, true);

  nav.run(`pending.shift().reject(new Error('network error'));`);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  const multiAfter = JSON.parse(nav.run(`JSON.stringify({
    rows: cfModel(multi).rows.map((r) => [r.key, r.value, r.saving]),
    unloadDone: window.dispatch('beforeunload'),
  })`)) as any;
  assert.deepEqual(multiAfter.rows, [['autoFold', true, false], ['mode', 'a', false]]);
  assert.equal(multiAfter.unloadDone.defaultPrevented, false);

  // Batch save keeps draft on failure and shows busy savebar while in flight.
  nav.run(`
    const batch = {
      scope: 'plugin:batch-demo',
      fields: [{ key: 'endpoint', kind: 'string', label: '地址', value: 'https://old.example' }],
    };
    cfModel(batch);
    INPUTS.cfIn({ target: { value: 'https://new.example', dataset: { p: batch.scope, k: 'endpoint' }, removeAttribute() {} } });
    globalThis.__batchPromise = pcfSave(batch.scope).catch(hlFail);
    globalThis.__batchMid = {
      html: configForm(cfModel(batch)),
      unload: window.dispatch('beforeunload'),
    };
  `);
  const batchMid = JSON.parse(nav.run('JSON.stringify(globalThis.__batchMid)')) as any;
  assert.match(batchMid.html, /class="pcf-savebar"[\s\S]*?aria-busy="true"[\s\S]*?正在保存…/);
  assert.equal(batchMid.unload.defaultPrevented, true);

  nav.run(`pending.shift().reject(new Error('save failed'));`);
  await nav.run('globalThis.__batchPromise');
  const batchAfter = JSON.parse(nav.run(`JSON.stringify({
    value: cfModel(batch).rows[0].value,
    dirty: cfModel(batch).dirty,
    saving: cfModel(batch).saving,
    unload: window.dispatch('beforeunload'),
  })`)) as any;
  assert.equal(batchAfter.value, 'https://new.example');
  assert.equal(batchAfter.dirty, true);
  assert.equal(batchAfter.saving, false);
  assert.equal(batchAfter.unload.defaultPrevented, false);
});

test('patchEl syncs controlled select value including newly added selected options moved during patchKids', () => {
  const nav = consoleNav(true);
  const res = JSON.parse(nav.run(`
    function makeOption(value, selected) {
      const attrs = [{ name: 'value', value }];
      if (selected) attrs.push({ name: 'selected', value: '' });
      return {
        nodeType: 1, tagName: 'OPTION', value, selected: !!selected,
        style: { cursor: '' }, dataset: {},
        get attributes() { return attrs; },
        childNodes: [],
        getAttribute(name) { const a = attrs.find((x) => x.name === name); return a ? a.value : null; },
        setAttribute(name, val) { const a = attrs.find((x) => x.name === name); if (a) a.value = String(val); else attrs.push({ name, value: String(val) }); },
        removeAttribute(name) { const i = attrs.findIndex((x) => x.name === name); if (i >= 0) attrs.splice(i, 1); },
        hasAttribute(name) { return attrs.some((x) => x.name === name); },
        matches() { return false; },
        isEqualNode() { return false; },
      };
    }
    function makeSelect(options, initialValue) {
      let currentValue = initialValue;
      const children = options.slice();
      const sel = {
        nodeType: 1, tagName: 'SELECT', multiple: false,
        style: { cursor: '' }, dataset: {}, attributes: [],
        childNodes: children,
        get value() {
          if (currentValue !== undefined) return currentValue;
          const picked = children.find((o) => o.hasAttribute('selected')) || children[0];
          return picked ? picked.value : '';
        },
        set value(v) {
          currentValue = String(v);
          children.forEach((o) => { o.selected = o.value === currentValue; });
        },
        getAttribute() { return null; }, setAttribute() {}, removeAttribute() {},
        hasAttribute() { return false; },
        appendChild(node) {
          if (node.parentNode) {
            const idx = node.parentNode.childNodes.indexOf(node);
            if (idx >= 0) node.parentNode.childNodes.splice(idx, 1);
          }
          node.parentNode = sel;
          children.push(node);
          return node;
        },
        insertBefore(node, ref) {
          if (node.parentNode) {
            const idx = node.parentNode.childNodes.indexOf(node);
            if (idx >= 0) node.parentNode.childNodes.splice(idx, 1);
          }
          node.parentNode = sel;
          const at = ref ? children.indexOf(ref) : -1;
          if (at >= 0) children.splice(at, 0, node);
          else children.push(node);
          return node;
        },
        removeChild(node) {
          const idx = children.indexOf(node);
          if (idx >= 0) children.splice(idx, 1);
          node.parentNode = null;
          return node;
        },
      };
      children.forEach((c) => { c.parentNode = sel; });
      return sel;
    }

    // Case 1: programmatic value mutation reverted on re-render
    const live1 = makeSelect([makeOption('firefox', false), makeOption('chrome', true)], 'chrome');
    const next1 = makeSelect([makeOption('firefox', true), makeOption('chrome', false)], undefined);
    const ok1 = patchEl(live1, next1);

    // Case 2: re-render keeps existing option and appends a newly selected option (moved out of next during patchKids)
    const live2 = makeSelect([makeOption('current', true)], 'current');
    const next2 = makeSelect([makeOption('current', false), makeOption('added', true)], undefined);
    const ok2 = patchEl(live2, next2);

    JSON.stringify({
      ok1,
      value1: live1.value,
      ok2,
      value2: live2.value,
      next2ValueAfterMove: next2.value,
      live2Options: live2.childNodes.map((o) => ({ value: o.value, selected: o.selected })),
    });
  `)) as any;
  assert.equal(res.ok1, true);
  assert.equal(res.value1, 'firefox');
  assert.equal(res.ok2, true);
  assert.equal(res.value2, 'added');
  assert.equal(res.next2ValueAfterMove, 'current');
  assert.deepEqual(res.live2Options, [
    { value: 'current', selected: false },
    { value: 'added', selected: true },
  ]);
});

test('out-of-order /api/config reads never overwrite newer parallel instant config saves', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/plugin-form.js', 'app/config-form.js');
  nav.run(`
    render = () => {};
    markDirty = () => {};
    hlFail = (err) => { throw err; };
    function makeConfig(foldAt, tail) {
      return {
        groups: [{
          scope: 'settings',
          title: '系统配置',
          fields: [
            { key: 'chat.floorFoldAt', kind: 'select', label: '楼内回复折叠条数', value: foldAt,
              options: [{ value: '3', label: '3' }, { value: '6', label: '6' }, { value: '7', label: '7' }] },
            { key: 'chat.floorTail', kind: 'select', label: '折叠后保留最新回复', value: tail,
              options: [{ value: '2', label: '2' }, { value: '3', label: '3' }, { value: '4', label: '4' }] },
          ],
        }],
      };
    }
    hlConfigApply(makeConfig('3', '2'));
    const gets = [];
    const puts = [];
    hlFetch = (method, path, body) => new Promise((resolve, reject) => {
      if (method === 'GET' && path === '/api/config') gets.push({ resolve, reject });
      else if (method === 'PUT' && path === '/api/config') puts.push({ body, resolve, reject });
      else resolve({});
    });
    const readValues = () => {
      const m = cfModel(hlConfigGroup('settings'));
      return Object.fromEntries(m.rows.map((r) => [r.key, { value: r.value, saving: r.saving }]));
    };
    cfModel(hlConfigGroup('settings'));

    // Write 1: floorFoldAt 3 -> 6, then Write 2: floorTail 2 -> 3
    CHANGES.cfSel({ target: { value: '6', dataset: { p: 'settings', k: 'chat.floorFoldAt' }, removeAttribute() {} } });
    CHANGES.cfSel({ target: { value: '3', dataset: { p: 'settings', k: 'chat.floorTail' }, removeAttribute() {} } });
    puts.shift().resolve({ saved: true });
    puts.shift().resolve({ saved: true });
  `);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  // Both PUTs completed and issued GET /api/config (#0 for write 1, #1 for write 2).
  // Also simulate an earlier SSE config.changed read (#0b) vs newer read (#2).
  assert.equal(nav.run('gets.length'), 2);
  nav.run(`
    const staleSseRead = hlConfigRefresh();
    const freshSseRead = hlConfigRefresh();
    globalThis.__sseReads = [staleSseRead, freshSseRead];
    // Newest read (#3) resolves first with 6 / 3
    gets[3].resolve(makeConfig('6', '3'));
    gets[1].resolve(makeConfig('6', '3'));
  `);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  // Now resolve the earlier delayed reads (#0 and #2) with stale snapshot 6 / 2
  nav.run(`
    gets[0].resolve(makeConfig('6', '2'));
    gets[2].resolve(makeConfig('6', '2'));
  `);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  const afterLateReads = JSON.parse(nav.run(`JSON.stringify({
    rows: readValues(),
    configFoldAt: hlConfigField('settings', 'chat.floorFoldAt').value,
    configTail: hlConfigField('settings', 'chat.floorTail').value,
    draft: CF_STATES.get('settings').draft,
    anySaving: pcfAnySaving(),
  })`)) as any;
  assert.deepEqual(afterLateReads.rows, {
    'chat.floorFoldAt': { value: '6', saving: false },
    'chat.floorTail': { value: '3', saving: false },
  });
  assert.equal(afterLateReads.configFoldAt, '6');
  assert.equal(afterLateReads.configTail, '3');
  assert.deepEqual(afterLateReads.draft, {});
  assert.equal(afterLateReads.anySaving, false);

  // Reverse order: earlier read resolves while a newer read is still pending -> earlier caller waits for newer snapshot.
  nav.run(`
    gets.length = 0;
    let firstDone = null;
    const r1 = hlConfigRefresh().then((cfg) => { firstDone = cfg.groups[0].fields[1].value; });
    const r2 = hlConfigRefresh();
    globalThis.__rev = { r1, r2, getFirstDone: () => firstDone };
    gets[0].resolve(makeConfig('7', '3'));
  `);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(nav.run('globalThis.__rev.getFirstDone()'), null);
  assert.equal(nav.run("hlConfigField('settings', 'chat.floorFoldAt').value"), '6');
  nav.run(`gets[1].resolve(makeConfig('7', '4'));`);
  await nav.run('Promise.all([globalThis.__rev.r1, globalThis.__rev.r2])');
  assert.equal(nav.run('globalThis.__rev.getFirstDone()'), '4');
  assert.equal(nav.run("hlConfigField('settings', 'chat.floorFoldAt').value"), '7');
  assert.equal(nav.run("hlConfigField('settings', 'chat.floorTail').value"), '4');
});

test('failed later /api/config read still adopts an earlier successful snapshot in either completion order', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/plugin-form.js', 'app/config-form.js');
  nav.run(`
    render = () => {};
    markDirty = () => {};
    hlFail = (err) => { throw err; };
    function makeBrowserConfig(browser) {
      return {
        groups: [{
          scope: 'plugin:console',
          title: 'Console',
          fields: [{
            key: 'browser',
            kind: 'select',
            label: '外部链接浏览器',
            value: browser,
            default: 'system',
            managedBy: 'console.browser_set',
            managedCall: { method: 'PUT', path: '/api/console/browser', key: 'browser' },
            options: [
              { value: 'system', label: '跟随系统' },
              { value: 'com.google.Chrome', label: 'Google Chrome' },
              { value: 'org.mozilla.firefox', label: 'Firefox' },
            ],
          }],
        }],
      };
    }
    hlConfigApply(makeBrowserConfig('system'));
    const gets = [];
    const puts = [];
    hlFetch = (method, path, body) => new Promise((resolve, reject) => {
      if (method === 'GET' && path === '/api/config') gets.push({ resolve, reject });
      else if (method === 'PUT' && path === '/api/console/browser') puts.push({ body, resolve, reject });
      else resolve({});
    });
    const browserForm = () => cfModel({
      scope: 'plugin:console',
      stateKey: 'plugin:console:browser',
      fields: hlConfigGroup('plugin:console').fields,
    });
    browserForm();

    // Case A: managed write succeeds; later read (#2) rejects 503 BEFORE earlier read (#1) returns 200 Chrome.
    CHANGES.cfSel({ target: { value: 'com.google.Chrome', dataset: { p: 'plugin:console:browser', k: 'browser' }, removeAttribute() {} } });
    puts.shift().resolve({ ok: true });
  `);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(nav.run('gets.length'), 1);
  nav.run(`
    const failedLater = hlConfigRefresh().catch((e) => ({ err: e.message }));
    globalThis.__failedLater = failedLater;
    // Later read fails first with 503
    gets[1].reject(new Error('503 Service Unavailable'));
  `);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  // Now earlier read returns 200 Chrome -> must be applied instead of inheriting the 503 rejection
  nav.run(`gets[0].resolve(makeBrowserConfig('com.google.Chrome'));`);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  const afterCaseA = JSON.parse(nav.run(`JSON.stringify({
    config: hlConfigField('plugin:console', 'browser').value,
    row: browserForm().rows[0],
    anySaving: pcfAnySaving(),
  })`)) as any;
  assert.equal(afterCaseA.config, 'com.google.Chrome');
  assert.equal(afterCaseA.row.value, 'com.google.Chrome');
  assert.equal(afterCaseA.row.saving, false);
  assert.equal(afterCaseA.anySaving, false);

  // Case B: earlier read resolves 200 Firefox WHILE later read is still pending, then later read fails 503.
  nav.run(`
    gets.length = 0;
    const p1 = hlConfigRefresh();
    const p2 = hlConfigRefresh().catch((e) => ({ err: e.message }));
    globalThis.__caseB = { p1, p2 };
    gets[0].resolve(makeBrowserConfig('org.mozilla.firefox'));
  `);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(nav.run("hlConfigField('plugin:console', 'browser').value"), 'com.google.Chrome');
  nav.run(`gets[1].reject(new Error('503 Service Unavailable'));`);
  const caseBRes = await nav.run('globalThis.__caseB.p1.then((cfg) => cfg.groups[0].fields[0].value)');
  assert.equal(caseBRes, 'org.mozilla.firefox');
  assert.equal(nav.run("hlConfigField('plugin:console', 'browser').value"), 'org.mozilla.firefox');
});

test('formDraft drop during an in-flight batch save discards unsubmitted drafts while keeping active save tracking', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/plugin-form.js', 'app/config-form.js');
  nav.run(`
    render = () => {};
    markDirty = () => {};
    hlFail = (err) => { throw err; };
    const makeCfg = (threshold, text) => ({
      groups: [{
        scope: 'plugin:prompt',
        title: '提示词',
        fields: [
          { key: 'floorWarnAt', kind: 'number', label: '长楼提醒条数', value: threshold },
          { key: 'floorWarnText', kind: 'string', label: '长楼提醒自定义文案', value: text },
          { key: 'extra', kind: 'map', label: '附加项', value: {} },
        ],
      }],
    });
    hlConfigApply(makeCfg('25', ''));
    const puts = [];
    const gets = [];
    hlFetch = (method, path, body) => new Promise((resolve, reject) => {
      if (method === 'PUT' && path === '/api/config') puts.push({ body, resolve, reject });
      else if (method === 'GET' && path === '/api/config') gets.push({ resolve, reject });
      else resolve({});
    });
    const promptModel = () => cfModel(hlConfigGroup('plugin:prompt'));
    promptModel();

    // Edit threshold 25 -> 26 and submit batch save (held in flight).
    INPUTS.cfIn({ target: { value: '26', dataset: { p: 'plugin:prompt', k: 'floorWarnAt' }, removeAttribute() {} } });
    globalThis.__saveP = pcfSave('plugin:prompt');

    // While threshold save is in flight, edit the unsubmitted text and map fields.
    INPUTS.cfIn({ target: { value: '未提交的复核草稿', dataset: { p: 'plugin:prompt', k: 'floorWarnText' }, removeAttribute() {} } });
    A.cfOp({ l: 'plugin:prompt|extra', op: 'add' });

    // User navigates away and confirms "Discard".
    DIRTY.find((d) => d.form === 'cf').drop();
    const state = CF_STATES.get('plugin:prompt');
    globalThis.__afterDrop = {
      anySaving: pcfAnySaving(),
      savingKeys: Array.from(state.savingKeys),
      draft: Object.assign({}, state.draft),
      hasMapDraft: state.mapRows.has('extra'),
      sentBody: puts[0].body,
    };
  `);
  const afterDrop = JSON.parse(nav.run('JSON.stringify(globalThis.__afterDrop)')) as any;
  assert.equal(afterDrop.anySaving, true);
  assert.deepEqual(afterDrop.savingKeys, ['floorWarnAt']);
  assert.deepEqual(afterDrop.draft, { floorWarnAt: '26' });
  assert.equal(afterDrop.hasMapDraft, false);
  assert.deepEqual(afterDrop.sentBody, { scope: 'plugin:prompt', updates: { floorWarnAt: '26' } });

  // Complete the in-flight save and refresh config.
  nav.run(`puts.shift().resolve({ saved: true });`);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  nav.run(`gets.shift().resolve(makeCfg('26', ''));`);
  await nav.run('globalThis.__saveP');

  const reopened = JSON.parse(nav.run(`JSON.stringify({
    model: promptModel(),
    anySaving: pcfAnySaving(),
    draft: Object.assign({}, CF_STATES.get('plugin:prompt').draft),
  })`)) as any;
  assert.equal(reopened.anySaving, false);
  assert.equal(reopened.model.dirty, false);
  assert.equal(reopened.model.saving, false);
  assert.deepEqual(reopened.draft, {});
  assert.equal(reopened.model.rows.find((r: any) => r.key === 'floorWarnAt').value, '26');
  assert.equal(reopened.model.rows.find((r: any) => r.key === 'floorWarnAt').saving, false);
  assert.equal(reopened.model.rows.find((r: any) => r.key === 'floorWarnText').value, '');
});

test('successful instant save whose own refresh returns 503 keeps the saved value and allows immediate re-selection before held SSE read lands', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/plugin-form.js', 'app/config-form.js');
  nav.run(`
    render = () => {};
    markDirty = () => {};
    hlFail = (err) => { throw err; };
    function makeBrowserConfig(browser) {
      return {
        groups: [{
          scope: 'plugin:console',
          title: 'Console',
          fields: [{
            key: 'browser',
            kind: 'select',
            label: '外部链接浏览器',
            value: browser,
            default: 'system',
            managedBy: 'console.browser_set',
            managedCall: { method: 'PUT', path: '/api/console/browser', key: 'browser' },
            options: [
              { value: 'system', label: '跟随系统' },
              { value: 'com.google.Chrome', label: 'Google Chrome' },
            ],
          }],
        }],
      };
    }
    hlConfigApply(makeBrowserConfig('system'));
    const gets = [];
    const puts = [];
    hlFetch = (method, path, body) => new Promise((resolve, reject) => {
      if (method === 'GET' && path === '/api/config') gets.push({ resolve, reject });
      else if (method === 'PUT' && path === '/api/console/browser') puts.push({ body, resolve, reject });
      else resolve({});
    });
    const browserForm = () => cfModel({
      scope: 'plugin:console',
      stateKey: 'plugin:console:browser',
      fields: hlConfigGroup('plugin:console').fields,
    });
    browserForm();

    // User picks Chrome -> write succeeds (200); SSE starts read #1 (held), save starts read #2 (503).
    CHANGES.cfSel({ target: { value: 'com.google.Chrome', dataset: { p: 'plugin:console:browser', k: 'browser' }, removeAttribute() {} } });
    globalThis.__sseRead1 = hlConfigRefresh();
    puts[0].resolve({ ok: true });
  `);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(nav.run('gets.length'), 2);
  // Reject save's own read (#1, index 1) with 503 while SSE read (#0, index 0) is STILL HELD.
  nav.run(`gets[1].reject(new Error('503 Service Unavailable'));`);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));

  // Assert BEFORE releasing the held SSE read: UI must stay on Chrome, unlocked, with HLP.config committed locally.
  const windowBeforeRelease = JSON.parse(nav.run(`JSON.stringify({
    config: hlConfigField('plugin:console', 'browser').value,
    row: browserForm().rows[0],
    html: configForm(browserForm()),
    anySaving: pcfAnySaving(),
    writes: puts.length,
  })`)) as any;
  assert.equal(windowBeforeRelease.config, 'com.google.Chrome');
  assert.equal(windowBeforeRelease.row.value, 'com.google.Chrome');
  assert.equal(windowBeforeRelease.row.saving, false);
  assert.doesNotMatch(windowBeforeRelease.html, /<button type="button" class="select"[^>]*disabled/);
  assert.equal(windowBeforeRelease.anySaving, false);
  assert.equal(windowBeforeRelease.writes, 1);

  // Immediately re-selecting "跟随系统" during that window must issue a 2nd write back to system.
  nav.run(`
    CHANGES.cfSel({ target: { value: 'system', dataset: { p: 'plugin:console:browser', k: 'browser' }, removeAttribute() {} } });
  `);
  assert.equal(nav.run('puts.length'), 2);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(puts[1].body)')), { browser: 'system' });

  // Complete 2nd write + its refresh (#2), then finally release the held stale SSE read (#0 = Chrome).
  nav.run(`puts[1].resolve({ ok: true });`);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  nav.run(`
    gets[2].resolve(makeBrowserConfig('system'));
    gets[0].resolve(makeBrowserConfig('com.google.Chrome'));
  `);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));

  const finalState = JSON.parse(nav.run(`JSON.stringify({
    config: hlConfigField('plugin:console', 'browser').value,
    row: browserForm().rows[0],
    anySaving: pcfAnySaving(),
  })`)) as any;
  assert.equal(finalState.config, 'system');
  assert.equal(finalState.row.value, 'system');
  assert.equal(finalState.row.saving, false);
  assert.equal(finalState.anySaving, false);
});

test('per-field local commit on failed refresh protects only its field while allowing earlier full snapshots to update sibling parallel writes', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js', 'pdl/library/feedback.js',
    'pdl/library/page.js', 'pdl/library/plugin-form.js', 'app/config-form.js');
  nav.run(`
    render = () => {};
    markDirty = () => {};
    hlFail = (err) => { throw err; };
    function makeConfig(foldAt, tail) {
      return {
        groups: [{
          scope: 'settings',
          title: '系统配置',
          fields: [
            { key: 'chat.floorFoldAt', kind: 'select', label: '楼内回复折叠条数', value: foldAt,
              options: [{ value: '3', label: '3' }, { value: '6', label: '6' }] },
            { key: 'chat.floorTail', kind: 'select', label: '折叠后保留最新回复', value: tail,
              options: [{ value: '2', label: '2' }, { value: '3', label: '3' }] },
          ],
        }],
      };
    }
    hlConfigApply(makeConfig('3', '2'));
    const gets = [];
    const puts = [];
    hlFetch = (method, path, body) => new Promise((resolve, reject) => {
      if (method === 'GET' && path === '/api/config') gets.push({ resolve, reject });
      else if (method === 'PUT' && path === '/api/config') puts.push({ body, resolve, reject });
      else resolve({});
    });
    const readValues = () => {
      const m = cfModel(hlConfigGroup('settings'));
      return Object.fromEntries(m.rows.map((r) => [r.key, { value: r.value, saving: r.saving }]));
    };
    cfModel(hlConfigGroup('settings'));

    // Write 1: fold 3 -> 6 (200), SSE read #0 (6/2, held) & save read #1 (6/2, held)
    CHANGES.cfSel({ target: { value: '6', dataset: { p: 'settings', k: 'chat.floorFoldAt' }, removeAttribute() {} } });
    hlConfigRefresh();
    puts[0].resolve({ saved: true });
  `);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  nav.run(`
    // Write 2: tail 2 -> 3 (200), SSE read #2 (6/3, held) & save read #3 (503!)
    CHANGES.cfSel({ target: { value: '3', dataset: { p: 'settings', k: 'chat.floorTail' }, removeAttribute() {} } });
    hlConfigRefresh();
    puts[1].resolve({ saved: true });
  `);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(nav.run('gets.length'), 4);

  // Only the last save read (#3) returns 503; reads #0, #1 (6/2) and #2 (6/3) are still held.
  nav.run(`gets[3].reject(new Error('503 Service Unavailable'));`);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));

  const whileHeld = JSON.parse(nav.run(`JSON.stringify({
    rows: readValues(),
    config: [hlConfigField('settings', 'chat.floorFoldAt').value, hlConfigField('settings', 'chat.floorTail').value],
  })`)) as any;
  assert.deepEqual(whileHeld.rows, {
    'chat.floorFoldAt': { value: '6', saving: true },
    'chat.floorTail': { value: '3', saving: false },
  });
  assert.deepEqual(whileHeld.config, ['3', '3']);

  // Release the three earlier 200 reads (#0 = 6/2, #1 = 6/2, #2 = 6/3):
  // Global applied seq was NOT bumped by tail's local commit, so fold updates to 6 while tail stays 3.
  nav.run(`
    gets[0].resolve(makeConfig('6', '2'));
    gets[1].resolve(makeConfig('6', '2'));
    gets[2].resolve(makeConfig('6', '3'));
  `);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));

  const afterRelease = JSON.parse(nav.run(`JSON.stringify({
    rows: readValues(),
    config: [hlConfigField('settings', 'chat.floorFoldAt').value, hlConfigField('settings', 'chat.floorTail').value],
    anySaving: pcfAnySaving(),
  })`)) as any;
  assert.deepEqual(afterRelease.rows, {
    'chat.floorFoldAt': { value: '6', saving: false },
    'chat.floorTail': { value: '3', saving: false },
  });
  assert.deepEqual(afterRelease.config, ['6', '3']);
  assert.equal(afterRelease.anySaving, false);

  // Even if an earlier snapshot only had 6/2 (without a 6/3 snapshot), tail's per-field local override still keeps 3 while fold updates to 6.
  nav.run(`
    gets.length = 0;
    puts.length = 0;
    hlConfigApply(makeConfig('3', '2'));
    cfModel(hlConfigGroup('settings'));
    CHANGES.cfSel({ target: { value: '6', dataset: { p: 'settings', k: 'chat.floorFoldAt' }, removeAttribute() {} } });
    puts[0].resolve({ saved: true });
  `);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  nav.run(`
    CHANGES.cfSel({ target: { value: '3', dataset: { p: 'settings', k: 'chat.floorTail' }, removeAttribute() {} } });
    puts[1].resolve({ saved: true });
  `);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  nav.run(`gets[1].reject(new Error('503 Service Unavailable'));`);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  nav.run(`gets[0].resolve(makeConfig('6', '2'));`);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  const staleOverlay = JSON.parse(nav.run(`JSON.stringify({
    rows: readValues(),
    config: [hlConfigField('settings', 'chat.floorFoldAt').value, hlConfigField('settings', 'chat.floorTail').value],
    anySaving: pcfAnySaving(),
  })`)) as any;
  assert.deepEqual(staleOverlay.rows, {
    'chat.floorFoldAt': { value: '6', saving: false },
    'chat.floorTail': { value: '3', saving: false },
  });
  assert.deepEqual(staleOverlay.config, ['6', '3']);
  assert.equal(staleOverlay.anySaving, false);
});

test('disabling cards plugin leaves console shell error-free with readable historical cards and clean inbox teardown', () => {
  const nav = consoleNav(true);
  mountConsolePlugin(nav, 'inbox');
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/icons.js', 'pdl/library/identity.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js',
    'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/blocks.js', 'pdl/library/rows.js');
  nav.run(`
    PDL_SLOTS['chat.card'] = pdl.slots['chat.card'];
    render = () => {};
    hlFetch = async () => [];
    fixtureTopics([{ id: 'top_1', title: '测试', archivedAt: null }]);
    HL.members = [{ id: 'helper', name: '帮手', handle: 'helper', adapter: 'echo', enabled: true, canReceive: true, kind: 'agent' }];
    const choiceMsg = {
      id: 'msg_c1', topicId: 'top_1', seq: 1, createdAt: 1, from: { kind: 'member', id: 'helper' }, to: ['owner'],
      content: '［选项卡 · 单选 · 等答复］选哪一个\\n1. 甲',
      parts: [{ type: 'card', kind: 'choice', title: '选哪一个', state: 'pending', rev: 0, options: [{ id: 'a', label: '甲' }] }],
    };
    const permMsg = {
      id: 'msg_p1', topicId: 'top_1', seq: 2, createdAt: 2, from: { kind: 'member', id: 'helper' }, to: ['owner'],
      content: '已处理',
      parts: [
        { type: 'text', text: '已处理' },
        { type: 'card', kind: 'choice.ask', ask: 'req1', title: '运行 ls', state: 'answered', rev: 1,
          items: [{ id: 'req1', fields: [{ label: '目录', value: '/tmp/example' }], code: { label: '命令', text: 'ls -la' } }],
          options: [{ id: 'yes', label: '允许一次' }],
          answer: { by: 'owner', at: 2, picked: ['yes'] } },
      ],
    };
    HL.topic = { id: 'top_1', messages: [choiceMsg, permMsg], live: {}, unread: [], turns: {}, attach: [], text: '' };
  `);

  // Without cards plugin mounted: zero errors, choice keeps one say step (no bogus permission step), permission part keeps fields, command and chosen decision.
  assert.equal(nav.run('hlAttentionItems().length'), 0);
  assert.equal(nav.run("VM['plugin:inbox/badge']()"), 0);
  assert.equal(nav.run("VM['plugin:inbox/drawer']().groups[0].items.length"), 0);
  assert.equal(nav.run("hlNewsItems(HL.topic, id => id).length"), 0);
  assert.equal(nav.run("hlMemberState('top_1', HL.members[0]).tone"), '');
  assert.equal(nav.run("VM.hlStream().items.find(x => x.mid === 'msg_c1').card"), null);
  assert.equal(nav.run("VM.hlStream().items.find(x => x.mid === 'msg_c1').permissions.length"), 0);
  assert.match(nav.run("VM.hlStream().items.find(x => x.mid === 'msg_c1').segs[0].html") as string, /选哪一个/);
  assert.equal(nav.run("VM.hlStream().items.find(x => x.mid === 'msg_p1').permissions[0].title"), '运行 ls');
  assert.match(nav.run("VM.hlStream().items.find(x => x.mid === 'msg_p1').permissions[0].said") as string, /允许一次/);
  assert.deepEqual(
    JSON.parse(nav.run("JSON.stringify(VM.hlTraj().traj.find(g => g.mid === 'msg_c1').items.map(i => ({ kind: i.kind, icon: i.icon })))") as string),
    [{ kind: 'say', icon: 'chat' }],
  );
  const disabledPermStep = JSON.parse(nav.run("JSON.stringify(VM.hlTraj().traj.find(g => g.mid === 'msg_p1').items.find(i => i.title.includes('运行 ls')))") as string);
  assert.equal(disabledPermStep.kind, 'part');
  assert.equal(disabledPermStep.icon, 'info');
  assert.match(disabledPermStep.text, /目录：\/tmp\/example/);
  assert.match(disabledPermStep.text, /ls -la/);
  assert.match(disabledPermStep.text, /允许一次/);
  nav.run("A.hlTrajPick({ k: 'msg_p1:p1' })");
  assert.match(nav.run("VM.hlTraj().trajDetail.pre") as string, /目录：\/tmp\/example[\s\S]*ls -la[\s\S]*允许一次/);
  assert.equal(nav.run("hlFloorNeedsOwner(HL.topic, { m: choiceMsg })"), false);

  // Mount cards plugin, feed pending card + permission ask, verify active projection & draft sync between channel and inbox.
  mountConsolePlugin(nav, 'cards');
  mountConsolePlugin(nav, 'inbox');
  nav.run(`
    const cardsEvents = PLUG_INDEX.get('cards').ui.events;
    cardsEvents['cards.changed']([choiceMsg]);
    A['plugin:cards/pick']({ card: 'msg_c1', v: 'a' });
    INPUTS['plugin:cards/type']({ target: { dataset: { card: 'msg_c1' }, value: '同步草稿' } });
  `);
  assert.equal(nav.run("VM['plugin:inbox/badge']()"), 1);
  assert.equal(nav.run("VM.hlStream().items.find(x => x.mid === 'msg_c1').card.cur"), 'a');
  assert.equal(nav.run("VM.hlStream().items.find(x => x.mid === 'msg_c1').card.text"), '同步草稿');
  assert.equal(nav.run("VM['plugin:inbox/drawer']().groups[0].items[0].card.cur"), 'a');
  assert.equal(nav.run("VM['plugin:inbox/drawer']().groups[0].items[0].card.text"), '同步草稿');
  assert.equal(nav.run("hlFloorNeedsOwner(HL.topic, { m: choiceMsg })"), true);

  // Disable cards plugin at runtime: registrations revoke cleanly and fallback resumes with zero errors.
  nav.run("hlPluginRemove('cards'); S.plugins.cards = { installed: true, on: false };");
  assert.equal(nav.run('hlAttentionItems().length'), 0);
  assert.equal(nav.run("VM['plugin:inbox/badge']()"), 0);
  assert.equal(nav.run("VM['plugin:inbox/drawer']().groups[0].items.length"), 0);
  assert.equal(nav.run("VM.hlStream().items.find(x => x.mid === 'msg_c1').card"), null);
  assert.match(nav.run("VM.hlStream().items.find(x => x.mid === 'msg_c1').segs[0].html") as string, /选哪一个/);
});

test('cards plugin hydrates via GET /api/cards only when mounted after SSE is already open, and console shell holds no cards hardcoding', async () => {
  // Static shell boundary guard.
  const consoleRoot = fileURLToPath(new URL('../console/', import.meta.url));
  assert.equal(existsSync(`${consoleRoot}app/cards.js`), false, 'console/app/cards.js must be deleted');
  assert.doesNotMatch(readFileSync(`${consoleRoot}index.html`, 'utf8'), /app\/cards\.js/);
  assert.doesNotMatch(readFileSync(`${consoleRoot}app/plugins.js`, 'utf8'), /\bcards\s*:\s*\{/);
  for (const file of readdirSync(`${consoleRoot}app`).filter((f) => f.endsWith('.js'))) {
    const src = readFileSync(`${consoleRoot}app/${file}`, 'utf8');
    assert.doesNotMatch(src, /\/api\/cards|plugin:cards|\bHLC\b|\bHL\.cards\b|\bhlCard\w*\b/, `console/app/${file} must not hardcode cards logic`);
  }

  // Hot-reload hydration after SSE open.
  const { run, json } = runPanel();
  run(`
    const card = {
      id: 'msg_hot', topicId: 'first', seq: 1, from: { kind: 'system', id: 'host-api' }, to: ['owner'],
      replyTo: null, thread: null, attachments: [], content: 'Hot', status: null, turnId: null, retryOf: null, note: null, read: [], createdAt: 1,
      parts: [{ type: 'card', kind: 'approval', title: '热重载审批', rev: 0, state: 'pending', items: [{ id: '1', fields: [{ label: '理由', value: '测试' }] }] }],
    };
    reply('/api/plugins', [{ name: 'cards', state: 'started' }]);
    reply('/api/console/pdl', { cards: Object.assign({ revision: 'test' }, cardsFrag) });
    reply('/api/cards', [card]);
    emit('open', {});
  `);
  await settlePanel();
  assert.equal(run("requested('/api/cards')"), 0, 'open alone does not fetch /api/cards');
  run(`
    hlPluginRemove('cards', true);
    const nextReg = { name: 'cards', revision: 'v2', icon: '', routes: [] };
    PLUG_INDEX.set('cards', nextReg);
    S.plugins.cards = { installed: true, on: true };
    hlPluginBind('cards', nextReg, { default: mountCards });
  `);
  await settlePanel();
  assert.equal(run("requested('/api/cards')"), 1, 're-mounting after SSE open hydrates pending cards once');
  assert.deepEqual(json('hlAttentionItems().map(c => c.messageId)'), ['msg_hot']);

  // Late hydration snapshot with rev 0 must not revive a card already answered to rev 1.
  run(`
    const delayed = Promise.withResolvers();
    const race = {
      id: 'msg_race', topicId: 'first', seq: 2, from: { kind: 'system', id: 'host-api' }, to: ['owner'],
      replyTo: null, thread: null, attachments: [], content: 'Race', status: null, turnId: null, retryOf: null, note: null, read: [], createdAt: 2,
      parts: [{ type: 'card', kind: 'choice', title: '晚到快照', rev: 0, state: 'pending', options: [{ id: 'a', label: '甲' }] }],
    };
    const answered = { ...race, parts: [{ ...race.parts[0], rev: 1, state: 'answered', answer: { by: 'owner', at: 3, picked: ['a'] } }] };
    HL.topic = { id: 'first', messages: [race], live: {}, unread: [], turns: {} };
    replies.set('/api/cards', () => delayed.promise);
    hlPluginRemove('cards', true);
    const reg3 = { name: 'cards', revision: 'v3', icon: '', routes: [] };
    PLUG_INDEX.set('cards', reg3);
    S.plugins.cards = { installed: true, on: true };
    hlPluginBind('cards', reg3, { default: mountCards });
    emit('message.changed', { message: answered });
    delayed.resolve([race]);
  `);
  await settlePanel();
  assert.deepEqual(json('hlAttentionItems().map(c => c.messageId)'), []);
  assert.equal(run("hlAttentionItems().some(x => x.messageId === 'msg_race')"), false);

  // Inbox free-text edit overrides stale channel textarea and mirrors across both textareas.
  run(`
    const posted = [];
    const freeMsg = {
      id: 'msg_free', topicId: 'first', seq: 3, from: { kind: 'member', id: 'helper' }, to: ['owner'],
      createdAt: 3, content: 'Free', parts: [{ type: 'card', kind: 'choice', title: '自由文本', rev: 0, state: 'pending', options: [{ id: 'a', label: '甲' }], other: true }],
    };
    HL.topic.messages.push(freeMsg);
    emit('cards.changed', [freeMsg]);
    const channelTa = { tagName: 'TEXTAREA', dataset: { card: 'msg_free' }, value: '频道初稿' };
    const inboxTa = { tagName: 'TEXTAREA', dataset: { card: 'msg_free' }, value: '' };
    const inboxBtn = { closest: () => ({ querySelector: () => inboxTa }) };
    document.getElementById = () => channelTa;
    document.querySelectorAll = () => [channelTa, inboxTa];
    INPUTS['plugin:cards/type']({ target: channelTa });
    inboxTa.value = '收件箱修订';
    INPUTS['plugin:cards/type']({ target: inboxTa });
    const prevFetch = hlFetch;
    hlFetch = (method, path, body) => { posted.push({ method, path, body }); return Promise.resolve({ ...freeMsg, parts: [{ ...freeMsg.parts[0], rev: 1, state: 'answered', answer: { by: 'owner', at: 4, picked: [], text: body.text } }] }); };
    A['plugin:cards/send']({ card: 'msg_free' }, inboxBtn);
    hlFetch = prevFetch;
    globalThis.__freeCheck = { channelVal: channelTa.value, inboxVal: inboxTa.value, postedText: posted[0]?.body?.text };
  `);
  await settlePanel();
  assert.deepEqual(json('__freeCheck'), { channelVal: '收件箱修订', inboxVal: '收件箱修订', postedText: '收件箱修订' });
});

test('form fields expand wrapped labels across full width and avoid orphaned help icons', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/identity.js',
    'pdl/library/page.js', 'pdl/library/rows.js', 'pdl/library/overlays.js');

  const tip = nav.run("helpTip('额度预测缺失时按百分比判定')") as string;
  assert.match(tip, /^<span class="help-q"[^>]*>\?<\/span>$/);
  assert.doesNotMatch(tip, /^ /);

  const fieldHtml = nav.run("field({ id: 'f-threshold', label: '额度预测缺失时的阈值（%）', help: '说明', control: '<input class=\"input\">' })") as string;
  assert.match(fieldHtml, /<label for="f-threshold">额度预测缺失时的阈值（%）<span class="help-q"/);
  assert.doesNotMatch(fieldHtml, /额度预测缺失时的阈值（%） <span class="help-q"/);

  const menuRowHtml = nav.run("menuHtml({ items: [{ label: '禁用项', why: '原因', help: '更多说明' }] })") as string;
  assert.match(menuRowHtml, /<div class="menu-row"><button[\s\S]*?<\/button><span class="help-q"/);

  const pageCss = read('pdl/library/css/page.css');
  assert.match(pageCss, /\.field > :last-child\s*\{[^}]*flex:\s*9999 1 16em;/);
  assert.match(pageCss, /\.field > label,\s*\.field > \.label\s*\{[^}]*flex:\s*1 0 var\(--span-3\);[^}]*min-width:\s*0;[^}]*text-wrap:\s*pretty;/);
});

test('console shell keeps zero hardcoded works routes or views and works/console/pdl.json passes plugin validation', () => {
  const nav = consoleNav(true);
  assert.equal(nav.run(`pdlPluginRejects(${readPlugin('works/console/pdl.json')}, 'works').length`), 0);
  assert.equal(pdl.views['ws.files'], undefined);
  assert.equal(pdl.views['ws.file'], undefined);
  assert.equal(pdl.views['ws.preview'], undefined);
  assert.equal(pdl.frags.fileTreeRow, undefined);

  const appDir = fileURLToPath(new URL('../console/app', import.meta.url));
  const forbidden = /\b(HLF|HL_FILES|HL_PREVIEW|hlFilesFor|hlFileOpen|hlFileModel|hlPreviewShow|hlLocalWorkViewer|hlRestoreFileMode)\b|\/works\/|\/api\/fs\/dirs|\/roots\b|\/preview-source\b/;
  for (const file of readdirSync(appDir).filter((name) => name.endsWith('.js'))) {
    const code = readFileSync(new URL('../console/app/' + file, import.meta.url), 'utf8');
    assert.doesNotMatch(code, forbidden, `console/app/${file} must not hardcode works plugin symbols or routes`);
  }
  assert.equal(existsSync(new URL('../console/app/preview-tools.js', import.meta.url)), false);
  assert.doesNotMatch(read('index.html'), /preview-tools\.js/);
});

test('disabling works hides files/preview/export-to-work with zero works requests and re-enabling restores them', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/tabs.js', 'pdl/library/rows.js');
  nav.run(`
    const calls = [];
    globalThis.__calls = calls;
    globalThis.__unavailable = [];
    globalThis.__dialogs = [];
    const topic = { id: 'top_decouple', title: '解耦主题', dir: '/topics/top_decouple', archivedAt: null, view: null };
    fixtureTopics([topic]);
    HL.owner = { id: 'owner', name: '机主', handle: 'me', kind: 'person' };
    HL.topic = { id: topic.id, text: '', messages: [
      { id: 'msg_1', seq: 1, createdAt: 1, from: { kind: 'member', id: 'owner' }, to: [], content: '一段导出文本', parts: [] }
    ], selection: { ids: new Set(['msg_1']) }, live: {}, turns: {}, unread: [], attach: [], openFloors: new Set(), expandedRetries: new Set() };
    S.route = 'chat';
    render = () => {};
    dialog = (d) => { S.dialog = d; globalThis.__dialogs.push(d); };
    A.hlTopic = ({ after }) => after?.();
    hlDocumentFor = () => null;
    hlDocumentFrameFor = () => null;
    hlFetch = async (method, path, body) => {
      calls.push([method, path]);
      if (path.endsWith('/about')) return { topic, refs: [], topicRefs: [], referencedBy: [], above: [], children: [] };
      if (path.endsWith('/caps')) return [];
      if (path.endsWith('/roots')) return [{ root: '0', name: '主题目录', dir: '/topics/top_decouple' }];
      if (path.includes('/file?')) return { kind: 'text', text: 'hello' };
      return {};
    };
  `);

  // 1. With works disabled (not mounted), topic about, selection observe, export, and resource jump fire zero works requests.
  await nav.run("hlAboutRead('top_decouple')");
  await nav.run("hlObserveSelection({ topicId: 'top_decouple', source: { surface: 'message', target: 'msg_1' } })");
  await nav.run("hlOpenSelectionSource('top_decouple', { resource: 'res:topic/top_decouple/artifacts/a.md', locator: { text: 'x' } }, { unavailable: r => __unavailable.push(r) })");
  nav.run('A.hlExport()');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(__calls)') as string), [
    ['GET', '/api/topics/top_decouple/about'],
    ['GET', '/api/topics/top_decouple/caps'],
  ]);
  assert.equal(nav.run("hlView('files', 'panel')"), null);
  assert.equal(nav.run("hlView('preview', 'panel')"), null);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(S.dialog.fields[1].options.map(o => o[0]))') as string), ['download']);
  assert.equal(nav.run('__unavailable.length'), 1);

  // Remote directory pick works without calling /api/fs/dirs when works is disabled.
  nav.run(`
    window.top = window;
    location.hostname = 'remote.example';
    globalThis.__pickedDir = null;
    hlDirPick('选择目录', p => { __pickedDir = p; });
    document.getElementById = () => ({ value: '/srv/direct' });
    S.dialog.on();
  `);
  assert.equal(nav.run('__pickedDir'), '/srv/direct');
  assert.equal(JSON.parse(nav.run('JSON.stringify(__calls)') as string).some(([, p]: [string, string]) => p.includes('/api/fs/dirs')), false);

  // 2. Enable works: files, preview, export-to-work, temp tabs, and selection observe become available.
  mountConsolePlugin(nav, 'works');
  await flushConsolePromises();
  assert.equal(nav.run("!!hlView('files', 'panel') && !!hlView('preview', 'panel')"), true);
  nav.run('A.hlExport()');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(S.dialog.fields[1].options.map(o => o[0]))') as string), ['download', 'work']);
  nav.run(`
    const fileTab = hlResourceProvider().panelContent('file', { p: '0:artifacts/a.md' });
    rtOpen('panel', fileTab);
    A['plugin:works/hlPreviewNew']();
  `);
  assert.equal(nav.run("rtHas('panel', 'file:0:artifacts/a.md') && rtHas('panel', 'preview:1')"), true);
  await nav.run("hlObserveSelection({ topicId: 'top_decouple', source: { surface: 'message', target: 'msg_1' } })");
  assert.equal(JSON.parse(nav.run('JSON.stringify(__calls)') as string).some(([m, p]: [string, string]) => m === 'POST' && p === '/api/topics/top_decouple/works/events'), true);

  // 3. Disable works at runtime: views, temp tabs, export destination, and resource provider are cleanly removed.
  nav.run('__calls.length = 0; hlPluginIndexApply([], {});');
  assert.equal(nav.run('hlResourceProvider()'), null);
  assert.equal(nav.run("hlView('files', 'panel')"), null);
  assert.equal(nav.run("hlView('preview', 'panel')"), null);
  assert.equal(nav.run("rtHas('panel', 'file:0:artifacts/a.md') || rtHas('panel', 'preview:1')"), false);
  nav.run('A.hlExport()');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(S.dialog.fields[1].options.map(o => o[0]))') as string), ['download']);
  await nav.run("hlObserveSelection({ topicId: 'top_decouple', source: { surface: 'message', target: 'msg_1' } })");
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(__calls)') as string), []);

  // 4. Re-enable works: everything comes back cleanly.
  mountConsolePlugin(nav, 'works');
  await flushConsolePromises();
  assert.equal(nav.run("!!hlResourceProvider() && !!hlView('files', 'panel') && !!hlView('preview', 'panel')"), true);
  nav.run('A.hlExport()');
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(S.dialog.fields[1].options.map(o => o[0]))') as string), ['download', 'work']);

  // 5. Plugin frame blocks with explicit key bindings preserve dynamic data-frame-key (for preview-tools & reload).
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/identity.js', 'pdl/library/blocks.js');
  nav.run('PDL_PLUGIN_FRAGS.works.loaded = true;');
  const previewHtml = nav.run("pdlViewOf('ws.preview', { inputId: 'hl-preview-url', input: 'http://localhost:5173', src: 'http://localhost:5173/', frameKey: 'preview:top_decouple:3', title: 'demo' })") as string;
  assert.match(previewHtml, /data-frame-key="preview:top_decouple:3"/);
  assert.match(previewHtml, /data-frame-on-message="pluginFrameMessage"/);
});

test('external message excerpts render safe Markdown without mentions, internal refs, raw HTML, or pre-wrap blockquote override', () => {
  const nav = consoleNav(false);
  nav.run(`
    globalThis.__docClicks = [];
    document.addEventListener = (type, fn) => { if (type === 'click') __docClicks.push(fn); };
  `);
  nav.load(
    'pdl/library/format.js',
    'pdl/library/identity.js',
    'pdl/library/markdown-text.js',
    'pdl/library/markdown.js',
    'pdl/library/charts.js',
    'app/store.js',
    'app/pages.js',
    'pdl/library/icons.js',
    'pdl/library/buttons.js',
    'pdl/library/message.js',
  );
  nav.run(`
    WHO_DATA.members = [
      { id: 'mem_pollux', name: 'Pollux', handle: 'pollux', color: '#4c7ef3' },
      { id: 'mem_mindfn', name: 'Mindfn', handle: 'mindfn', color: '#10b981' },
    ];
  `);

  const sampleText = [
    '@mindfn @zts212653 @pollux 感谢逐项查清边界，针对 `#issuecomment-7501990828` 的口径确认如下（已同步更新进 `#2286` 主正文与仓内路线图）：',
    '',
    '1. **`workflow-sop` 与 `Thread.backlogItemId` 耦合 → 选 A，随旧 Mission Hub / Backlog 栈一并退役**：',
    '   - 既然后续 `workflow-sop`（`routes/workflow-sop.ts`、`callbacks.ts`）强依赖旧 `BacklogStore`，全部纳入 **`S0-3`** 一并由 `@mindfn` 拆除…',
  ].join('\n');

  const sampleHtml = nav.run(`PDL_COMPONENTS.messageExcerpt(${JSON.stringify({
    title: 'whutzefengxie-ops 发表了新评论',
    author: 'whutzefengxie-ops',
    url: 'https://github.com/zts212653/clowder-ai/issues/2286#issuecomment-7537986050',
    text: sampleText,
  })})`) as string;

  assert.match(sampleHtml, /<figure class="msg-excerpt">/);
  assert.match(sampleHtml, /<blockquote dir="auto"><div class="md">/);
  assert.match(sampleHtml, /<code>#issuecomment-7501990828<\/code>/);
  assert.match(sampleHtml, /<ol><li><b><code>workflow-sop<\/code> 与 <code>Thread\.backlogItemId<\/code>/);
  assert.match(sampleHtml, /<ul><li>[\s\S]*<code>routes\/workflow-sop\.ts<\/code>[\s\S]*<b><code>S0-3<\/code><\/b>[\s\S]*<code>@mindfn<\/code>/);
  assert.doesNotMatch(sampleHtml, /\*\*|`/);
  assert.doesNotMatch(sampleHtml, /class="mention"/);
  assert.doesNotMatch(sampleHtml, /data-act="fileOpen"|ref-chip|data-act="msgJump"|data-act="thread"/);

  const securityText = [
    'Safe [GitHub Issue](https://github.com/mindfn/hostlet/issues/3?a=1&b=2) and [**bold** http](http://example.com/a) and [Preview](http://127.0.0.1:5173/demo).',
    'Blocked [js](javascript:alert(1)) [data](data:text/html,hi) [vb](vbscript:1) [file](file:///etc/passwd) [res](res:topic/top_1/a.md) [chat](#chat-top_1) [thread](/thread/top_1) [rel](src/main.ts).',
    'Raw <script>alert(1)</script> and <img src=x onerror=alert(1)> and $a+b$.',
    '> Nested quote with *italic* and `inline`.',
    '```ts',
    'const safe = "<tag>";',
    '```',
  ].join('\n');

  const secHtml = nav.run(`PDL_COMPONENTS.messageExcerpt(${JSON.stringify({
    title: 'Security test',
    author: 'ext',
    text: securityText,
  })})`) as string;

  assert.match(secHtml, /<a href="https:\/\/github\.com\/mindfn\/hostlet\/issues\/3\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">GitHub Issue<\/a>/);
  assert.match(secHtml, /<a href="http:\/\/example\.com\/a" target="_blank" rel="noopener noreferrer"><b>bold<\/b> http<\/a>/);
  assert.match(secHtml, /<a href="http:\/\/127\.0\.0\.1:5173\/demo" target="_blank" rel="noopener noreferrer">Preview<\/a>/);
  assert.doesNotMatch(secHtml, /\bmd-ext\b/);
  assert.doesNotMatch(secHtml, /<script|<img/i);
  assert.match(secHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(secHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(secHtml, /href="(?:javascript|data|vbscript|file|res|#chat-|\/thread\/|src\/)/i);
  assert.doesNotMatch(secHtml, /data-act="(?:fileOpen|msgJump|thread)"|md-rich/);
  assert.match(secHtml, /<blockquote>Nested quote with <i>italic<\/i> and <code>inline<\/code>\.<\/blockquote>/);
  assert.match(secHtml, /<pre><code>[\s\S]*&lt;tag&gt;[\s\S]*<\/code><\/pre>/);

  // Clicking a body link from an external excerpt (even a preview-eligible localhost URL) must NOT be intercepted
  // by the console's a.md-ext router, whereas a regular message link with class="md-ext" routes to the workbench preview.
  const regularMsgHtml = nav.run(`mdLite('[Preview](http://127.0.0.1:5173/demo)')`) as string;
  assert.match(regularMsgHtml, /<a class="md-ext" href="http:\/\/127\.0\.0\.1:5173\/demo" target="_blank" rel="noopener noreferrer">Preview<\/a>/);
  const clickOutcome = nav.run(`(() => {
    const routed = [];
    HL.topic = { id: 'top_x' };
    S.route = 'chat';
    hlResourceProvider = () => ({ openPreview: (url) => { routed.push(['preview', url]); return 'preview:0'; } });
    A.openUrl = (args) => { routed.push(['openUrl', args.url]); };
    const dispatch = (href, hasMdExt) => {
      const link = { href, closest: (sel) => (sel === 'a.md-ext' && hasMdExt ? link : null) };
      const ev = { target: link, button: 0, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      __docClicks.forEach((fn) => fn(ev));
      return ev.defaultPrevented;
    };
    const excerptPrevented = dispatch('http://127.0.0.1:5173/demo', /class="[^"]*\\bmd-ext\\b/.test(${JSON.stringify(secHtml)}));
    const regularPrevented = dispatch('http://127.0.0.1:5173/demo', /class="[^"]*\\bmd-ext\\b/.test(${JSON.stringify(regularMsgHtml)}));
    return { excerptPrevented, regularPrevented, routed };
  })()`) as { excerptPrevented: boolean; regularPrevented: boolean; routed: [string, string][] };
  assert.equal(clickOutcome.excerptPrevented, false);
  assert.equal(clickOutcome.regularPrevented, true);
  assert.deepEqual(Array.from(clickOutcome.routed, (r) => Array.from(r)), [['preview', 'http://127.0.0.1:5173/demo']]);

  const emptyHtml = nav.run(`PDL_COMPONENTS.messageExcerpt({ title: 'Empty', text: '   ' })`) as string;
  assert.doesNotMatch(emptyHtml, /<blockquote/);

  const css = readFileSync(new URL('../console/pdl/library/css/message.css', import.meta.url), 'utf8');
  assert.match(css, /\.msg-excerpt\s*>\s*blockquote\s*\{[^}]*\}/);
  assert.doesNotMatch(css, /\.msg-excerpt(?:\s*>\s*|\s+)blockquote\s*\{[^}]*white-space\s*:\s*pre-wrap/);
  assert.match(css, /\.msg-excerpt\s*>\s*blockquote\s*>\s*\.md\s*>\s*:last-child\s*\{\s*margin-bottom:\s*0;\s*\}/);
});

test('Markdown auto-links canonical bare references, resolves topic/work labels, trims punctuation, and keeps excerpts isolated', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/message.js');
  nav.run(`
    defineI18n('zh', { host: { reference: { open: '查看引用' } } });
    WHO_DATA.members = [{ id: 'mem_pollux', name: 'Pollux', handle: 'pollux', color: '#4c7ef3' }];
    HL.topic = { id: 'top_here' };
    PLUG_ROUTES.set('plans', { plugin: 'plans', space: 'workspace', item: true, panel: 'plans' });
    PLUG_ROUTES.set('riga', { plugin: 'riga', space: 'workspace', item: true, panel: '' });
  `);
  const show = (md: string) => nav.run('mdHtml(' + JSON.stringify(md) + ')') as string;

  const bare = show([
    '详见（#chat-top_1）、#chat-top_1/msg_2、#plans/plan_3、#riga/abc-9、#plugins/github，以及 res:topic/top_1/artifacts/rfc-%E6%8E%A7%E5%88%B6%E5%8F%B0.md#L10、res:ref/ref_docs/guide/索引.md、res:work/top_1/wrk_42。',
    '加粗 **#chat-top_1** 与外链 (https://example.com/_a_(b)/@pollux?x=1&y=2). 以及 <https://example.org/angle> 和 **https://example.net/bold**。',
    '自定义 [控制台](#chat-top_1) [RFC 文档](res:topic/top_1/artifacts/rfc.md) [含 #chat-top_1 和 https://example.com](#plans/plan_3)。',
    '字面量 `见 #chat-top_1` `#plans/<plan>` `res:topic/<id>/summary.md` `https://example.com/code`、普通 #标签、未注册 #unknown/x 与非法 res:topic/top_1/../secret.md、res:other/top_1/a.md。',
  ].join('\n'));

  assert.match(bare, /详见（<a class="pdl-inline-link" href="#chat-top_1" data-act="hlGo" data-a="chat-top_1"[^>]*><span data-own="reference-label" data-reference-label="chat-top_1">查看引用<\/span><\/a>）、/);
  assert.match(bare, /<a class="pdl-inline-link" href="#chat-top_1\/msg_2" data-act="hlGo" data-a="chat-top_1\/msg_2"[^>]*><span data-own="reference-label" data-reference-label="chat-top_1\/msg_2">查看引用<\/span><\/a>、/);
  assert.match(bare, /<a class="pdl-inline-link" href="#plans\/plan_3" data-act="hlGo" data-a="plans\/plan_3"[^>]*><span data-own="reference-label" data-reference-label="plans\/plan_3">查看引用<\/span><\/a>、/);
  assert.match(bare, /<a class="pdl-inline-link" href="#riga\/abc-9" data-act="hlGo" data-a="riga\/abc-9"[^>]*><span data-own="reference-label" data-reference-label="riga\/abc-9">查看引用<\/span><\/a>、/);
  assert.match(bare, /<a class="pdl-inline-link" href="#plugins\/github" data-act="hlGo" data-a="plugins\/github"[^>]*><span data-own="reference-label" data-reference-label="plugins\/github">查看引用<\/span><\/a>，/);
  assert.match(bare, /data-tip="artifacts\/rfc-控制台\.md">artifacts\/rfc-控制台\.md#L10<\/a>、/);
  assert.match(bare, /data-tip="guide\/索引\.md">guide\/索引\.md<\/a>、/);
  assert.match(bare, /<span data-own="reference-label" data-reference-label="res:work\/top_1\/wrk_42">查看引用<\/span><\/a>。/);
  assert.match(bare, /<b><a class="pdl-inline-link" href="#chat-top_1"[^>]*><span data-own="reference-label" data-reference-label="chat-top_1">查看引用<\/span><\/a><\/b>/);
  assert.match(bare, /\(<a class="md-ext" href="https:\/\/example\.com\/_a_\(b\)\/@pollux\?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">https:\/\/example\.com\/_a_\(b\)\/@pollux\?x=1&amp;y=2<\/a>\)\./);
  assert.doesNotMatch(bare, /<i>a<\/i>|class="mention"/, 'underscores and @mentions inside bare URLs must not be decorated');
  assert.match(bare, /&lt;<a class="md-ext" href="https:\/\/example\.org\/angle" target="_blank" rel="noopener noreferrer">https:\/\/example\.org\/angle<\/a>&gt;/);
  assert.match(bare, /<b><a class="md-ext" href="https:\/\/example\.net\/bold" target="_blank" rel="noopener noreferrer">https:\/\/example\.net\/bold<\/a><\/b>/);
  assert.match(bare, /<a class="pdl-inline-link" href="#chat-top_1" data-act="hlGo" data-a="chat-top_1"[^>]*>控制台<\/a>/);
  assert.match(bare, />RFC 文档<\/a>/);
  assert.match(bare, /<a class="pdl-inline-link" href="#plans\/plan_3" data-act="hlGo" data-a="plans\/plan_3"[^>]*>含 #chat-top_1 和 https:\/\/example\.com<\/a>/, 'must not create nested links inside explicit link labels');
  assert.match(bare, /<code>见 #chat-top_1<\/code> <code>#plans\/&lt;plan&gt;<\/code> <code>res:topic\/&lt;id&gt;\/summary\.md<\/code> <code>https:\/\/example\.com\/code<\/code>、普通 #标签、未注册 #unknown\/x 与非法 res:topic\/top_1\/\.\.\/secret\.md、res:other\/top_1\/a\.md。/);

  // Removing a plugin route stops bare auto-linking for that route; registering a real plugin resource kind connects
  // Markdown rendering -> hlSelectionFromAddress -> lazy plugin load -> hlOpenSelectionSource -> plugin open() and teardown.
  nav.run(`PLUG_ROUTES.delete('riga');`);
  assert.doesNotMatch(show('旧路由 #riga/abc-9。'), /href="#riga\/abc-9"/);
  const datasetFlow = await nav.run(`(async () => {
    const opened = [];
    const savedTopicAct = A.hlTopic, savedNeed = pdlPluginNeed;
    globalThis.hlDocumentFor = () => null;
    globalThis.hlDocumentFrameFor = () => null;
    A.hlTopic = ({ id, after }) => { HL.topic = { id }; S.route = 'chat'; after?.(); };
    pdlPluginNeed = async (pk) => {
      if (pk !== 'dataset') return;
      hlPluginBind('dataset', PLUG_INDEX.get('dataset'), {
        default(ui) {
          ui.registerResourceKind('dataset', {
            owner: 'topic', singleSegment: true, label: 'address',
            open(topicId, source, opts) { opened.push([topicId, source]); opts.after?.(); },
          });
          return {};
        },
      });
    };
    try {
      hlPluginIndexApply(
        [{ name: 'dataset', state: 'started' }],
        { dataset: { revision: 'r1', resources: { dataset: { owner: 'topic', singleSegment: true, label: 'address' } } } },
      );
      const html = mdHtml('新资源 res:dataset/top_1/ds_9。');
      const dataA = /data-a="([^"]+)"/.exec(html)?.[1] || '';
      const parsed = hlSelectionFromAddress(dataA.split('?source=')[1] || '');
      let afterDone = false;
      await hlOpen('#' + dataA, () => { afterDone = true; });
      await Promise.resolve();
      await Promise.resolve();
      hlPluginIndexApply([], {});
      const afterDisableHtml = mdHtml('停用后 res:dataset/top_1/ds_9。');
      const parsedAfterDisable = hlSelectionFromAddress(dataA.split('?source=')[1] || '');
      return JSON.stringify({ html, parsed, opened, afterDone, afterDisableHtml, parsedAfterDisable });
    } finally {
      A.hlTopic = savedTopicAct;
      pdlPluginNeed = savedNeed;
    }
  })()`) as string;
  const ds = JSON.parse(datasetFlow);
  assert.match(ds.html, /data-reference-label="res:dataset\/top_1\/ds_9"/);
  assert.deepEqual(ds.parsed, { resource: 'res:dataset/top_1/ds_9' });
  assert.deepEqual(ds.opened, [['top_1', { resource: 'res:dataset/top_1/ds_9' }]]);
  assert.equal(ds.afterDone, true);
  assert.doesNotMatch(ds.afterDisableHtml, /<a\b/);
  assert.equal(ds.parsedAfterDisable, null);

  // Multi-segment label:"address" paths honor singleSegment, and duplicate resource kind declarations keep owner spec + opener aligned through unload handover.
  const dupFlow = await nav.run(`(async () => {
    const opened = [];
    const savedTopicAct = A.hlTopic, savedNeed = pdlPluginNeed;
    globalThis.hlDocumentFor = () => null;
    globalThis.hlDocumentFrameFor = () => null;
    HL.topic = { id: 'top_active' };
    A.hlTopic = ({ id, after }) => { HL.topic = { id }; S.route = 'chat'; after?.(); };
    pdlPluginNeed = async (pk) => {
      if (pk === 'alpha') {
        hlPluginBind('alpha', PLUG_INDEX.get('alpha'), {
          default(ui) {
            ui.registerResourceKind('dataset', {
              owner: 'topic', label: 'address',
              open(topicId, source, opts) { opened.push(['alpha', topicId, source]); opts.after?.(); },
            });
            return {};
          },
        });
      }
      if (pk === 'beta') {
        hlPluginBind('beta', PLUG_INDEX.get('beta'), {
          default(ui) {
            ui.registerResourceKind('dataset', {
              owner: 'active', label: 'path',
              open(topicId, source, opts) { opened.push(['beta', topicId, source]); opts.after?.(); },
            });
            return {};
          },
        });
      }
    };
    try {
      const alphaFrag = { revision: 'a1', resources: { dataset: { owner: 'topic', label: 'address' } } };
      const betaFrag = { revision: 'b1', resources: { dataset: { owner: 'active', label: 'path' } } };
      hlPluginIndexApply(
        [{ name: 'alpha', state: 'started' }, { name: 'beta', state: 'started' }],
        { alpha: alphaFrag, beta: betaFrag },
      );
      // Load beta BEFORE alpha: beta must not hijack alpha's declaration or opener slot.
      await pdlPluginNeed('beta');
      const specBeforeAlpha = HL_RESOURCE_KINDS.get('dataset');
      const msg = { id: 'msg_dup', from: 'owner', content: '多段 res:dataset/top_1/reports/run-9.json。' };
      const multiHtml = hlMdMsg(msg);
      const dataA = /data-a="([^"]+)"/.exec(multiHtml)?.[1] || '';
      await hlOpen('#' + dataA);
      await Promise.resolve();
      await Promise.resolve();
      // Unload alpha while keeping beta: dataset cleanly hands over both spec and opener to beta, and invalidates cached message HTML.
      hlPluginIndexApply([{ name: 'beta', state: 'started' }], { beta: betaFrag });
      HL.topic = { id: 'top_active' };
      const specAfterUnloadAlpha = HL_RESOURCE_KINDS.get('dataset');
      const cachedMsgAfterUnloadAlpha = hlMdMsg(msg);
      const betaHtml = mdHtml('交接 res:dataset/bucket/reports/run-9.json。');
      const betaDataA = /data-a="([^"]+)"/.exec(betaHtml)?.[1] || '';
      await hlOpen('#' + betaDataA);
      await Promise.resolve();
      await Promise.resolve();
      // Unload beta too: resource kind disappears completely.
      hlPluginIndexApply([], {});
      const goneHtml = hlMdMsg(msg);
      return JSON.stringify({
        ownerBeforeAlpha: specBeforeAlpha?.plugin,
        hasOpenBeforeAlpha: !!specBeforeAlpha?.open,
        multiHtml,
        ownerAfterUnloadAlpha: specAfterUnloadAlpha?.plugin,
        cachedMsgAfterUnloadAlpha,
        betaHtml,
        goneHtml,
        opened,
      });
    } finally {
      A.hlTopic = savedTopicAct;
      pdlPluginNeed = savedNeed;
    }
  })()`) as string;
  const dup = JSON.parse(dupFlow);
  assert.equal(dup.ownerBeforeAlpha, 'alpha');
  assert.equal(dup.hasOpenBeforeAlpha, false, 'second plugin loading first must not bind its opener onto first plugin declaration');
  assert.match(dup.multiHtml, /data-reference-label="res:dataset\/top_1\/reports\/run-9\.json"/, 'multi-segment address-labeled resource must mount reference-label span');
  assert.equal(dup.ownerAfterUnloadAlpha, 'beta');
  assert.match(dup.cachedMsgAfterUnloadAlpha, /href="#chat-top_active\?source=[^"]+"[^>]*>reports\/run-9\.json<\/a>/, 'cached message HTML must re-render under beta spec after unloading alpha');
  assert.match(dup.betaHtml, /href="#chat-top_active\?source=[^"]+"[^>]*>reports\/run-9\.json<\/a>/, 'after unloading alpha, beta active-owner path-label spec takes over');
  assert.doesNotMatch(dup.goneHtml, /<a\b/);
  assert.deepEqual(dup.opened, [
    ['alpha', 'top_1', { resource: 'res:dataset/top_1/reports/run-9.json' }],
    ['beta', 'top_active', { resource: 'res:dataset/bucket/reports/run-9.json' }],
  ]);

  // Underscore and asterisk emphasis wrapping bare URLs, internal routes, and resource URIs must auto-link identically to view.html.
  const emphSelObj = { resource: 'res:topic/top_1/artifacts/report_.md', locator: { text: '目标原句', view: 'rendered' } };
  const emphSelAddr = nav.run(`hlSelectionAddress('top_1', ${JSON.stringify(emphSelObj)})`) as string;
  const emphHtml = show([
    '强调 _https://example.test/italic_、__https://example.test/strong__、*https://example.test/star*、_https://example.test/a_b_c_、_https://example.test/Foo_(bar)_、(_https://example.test/a_(b)_c_)。',
    '普通 _提示_(待确认)、_one_(aside) and _two_、中文_斜体_文字；中文多下划线 _https://example.test/报告_内审_终稿.md_ 与 _res:topic/top_1/artifacts/报告.md_内审_终稿.md_。',
    '相邻强调 *https://example.test/guide*的*发布说明*、**https://example.test/guide**的*发布说明*、*https://example.test/guide*的链接、_https://example.test/guide_ 的 _发布说明_、__https://example.test/guide__ 的 _发布说明_；无闭合保持字面 _https://example.test/guide_的链接 与 __https://example.test/guide__的_发布说明_。',
    `强调选区 _${emphSelAddr}_。`,
    '站内 _#chat-top_1_、__#system__、_res:topic/top_1/artifacts/rfc.md_；不误伤 foo_https://example.test/word 与 [_https://example.test/inner_](https://example.test/outer)。',
  ].join('\n'));
  assert.match(emphHtml, /<i><a class="md-ext" href="https:\/\/example\.test\/italic" target="_blank" rel="noopener noreferrer">https:\/\/example\.test\/italic<\/a><\/i>/);
  assert.match(emphHtml, /<b><a class="md-ext" href="https:\/\/example\.test\/strong" target="_blank" rel="noopener noreferrer">https:\/\/example\.test\/strong<\/a><\/b>/);
  assert.match(emphHtml, /<i><a class="md-ext" href="https:\/\/example\.test\/star" target="_blank" rel="noopener noreferrer">https:\/\/example\.test\/star<\/a><\/i>/);
  assert.match(emphHtml, /<i><a class="md-ext" href="https:\/\/example\.test\/a_b_c" target="_blank" rel="noopener noreferrer">https:\/\/example\.test\/a_b_c<\/a><\/i>/);
  assert.match(emphHtml, /<i><a class="md-ext" href="https:\/\/example\.test\/Foo_\(bar\)" target="_blank" rel="noopener noreferrer">https:\/\/example\.test\/Foo_\(bar\)<\/a><\/i>/);
  assert.match(emphHtml, /\(<i><a class="md-ext" href="https:\/\/example\.test\/a_\(b\)_c" target="_blank" rel="noopener noreferrer">https:\/\/example\.test\/a_\(b\)_c<\/a><\/i>\)/);
  assert.match(emphHtml, /普通 <i>提示<\/i>\(待确认\)、<i>one<\/i>\(aside\) and <i>two<\/i>、中文<i>斜体<\/i>文字；中文多下划线 <i><a class="md-ext" href="https:\/\/example\.test\/报告_内审_终稿\.md" target="_blank" rel="noopener noreferrer">https:\/\/example\.test\/报告_内审_终稿\.md<\/a><\/i> 与 <i><a class="pdl-inline-link" href="#chat-top_active\?source=[^"]+"[^>]*>artifacts\/报告\.md_内审_终稿\.md<\/a><\/i>。/);
  assert.match(emphHtml, /相邻强调 <i><a class="md-ext" href="https:\/\/example\.test\/guide" target="_blank" rel="noopener noreferrer">https:\/\/example\.test\/guide<\/a><\/i>的<i>发布说明<\/i>、<b><a class="md-ext" href="https:\/\/example\.test\/guide" target="_blank" rel="noopener noreferrer">https:\/\/example\.test\/guide<\/a><\/b>的<i>发布说明<\/i>、<i><a class="md-ext" href="https:\/\/example\.test\/guide" target="_blank" rel="noopener noreferrer">https:\/\/example\.test\/guide<\/a><\/i>的链接、<i><a class="md-ext" href="https:\/\/example\.test\/guide" target="_blank" rel="noopener noreferrer">https:\/\/example\.test\/guide<\/a><\/i> 的 <i>发布说明<\/i>、<b><a class="md-ext" href="https:\/\/example\.test\/guide" target="_blank" rel="noopener noreferrer">https:\/\/example\.test\/guide<\/a><\/b> 的 <i>发布说明<\/i>；无闭合保持字面 _https:\/\/example\.test\/guide_的链接 与 __https:\/\/example\.test\/guide__的<i>发布说明<\/i>。/);
  assert.match(emphHtml, new RegExp(`强调选区 <i><a class="pdl-inline-link" href="${emphSelAddr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*><span data-own="reference-label" data-reference-label="chat-top_1">查看引用<\\/span><\\/a><\\/i>。`));
  assert.match(emphHtml, /<i><a class="pdl-inline-link" href="#chat-top_1"[^>]*><span data-own="reference-label" data-reference-label="chat-top_1">查看引用<\/span><\/a><\/i>/);
  assert.match(emphHtml, /<b><a class="pdl-inline-link" href="#system"[^>]*>#system<\/a><\/b>/);
  assert.match(emphHtml, /<i><a class="pdl-inline-link" href="#chat-top_active\?source=[^"]+"[^>]*>artifacts\/rfc\.md<\/a><\/i>/);
  assert.match(emphHtml, /不误伤 foo_https:\/\/example\.test\/word 与 <a class="md-ext" href="https:\/\/example\.test\/outer" target="_blank" rel="noopener noreferrer"><i>https:\/\/example\.test\/inner<\/i><\/a>/);

  // Registered page routes (#system, #trash), member routes (#member/owner, #member-owner), and bare pasted ?source= selection URLs work end-to-end.
  const selObj = { surface: 'message', target: 'msg_2', locator: { text: 'selected text' } };
  const docSelObj = { resource: 'res:topic/top_1/artifacts/guide.md', locator: { text: 'heading' } };
  const bareMsgSel = nav.run(`hlSelectionAddress('top_1', ${JSON.stringify(selObj)})`) as string;
  const bareDocSel = nav.run(`hlSelectionAddress('top_1', ${JSON.stringify(docSelObj)})`) as string;
  const routeHtml = show(`页面 #system、#trash，成员 #member/owner 与 #member-owner，选区 ${bareMsgSel}、${bareDocSel}。普通 #todo #chat #home 保持纯文本。`);
  assert.match(routeHtml, /<a class="pdl-inline-link" href="#system" data-act="hlGo" data-a="system"[^>]*>#system<\/a>/);
  assert.match(routeHtml, /<a class="pdl-inline-link" href="#trash" data-act="hlGo" data-a="trash"[^>]*>#trash<\/a>/);
  assert.match(routeHtml, /<a class="pdl-inline-link" href="#member\/owner" data-act="hlGo" data-a="member\/owner"[^>]*><span data-own="reference-label" data-reference-label="member\/owner">查看引用<\/span><\/a>/);
  assert.match(routeHtml, /<a class="pdl-inline-link" href="#member-owner" data-act="hlGo" data-a="member-owner"[^>]*><span data-own="reference-label" data-reference-label="member-owner">查看引用<\/span><\/a>/);
  assert.match(routeHtml, new RegExp(`href="${bareMsgSel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*><span data-own="reference-label" data-reference-label="chat-top_1\\/msg_2">查看引用<\\/span><\\/a>`));
  assert.match(routeHtml, new RegExp(`href="${bareDocSel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*><span data-own="reference-label" data-reference-label="chat-top_1">查看引用<\\/span><\\/a>`));
  assert.doesNotMatch(routeHtml.replace(/<a\b[^>]*>[\s\S]*?<\/a>/g, ''), /\?source=/, 'selection query must not leak as plain text');
  assert.match(routeHtml, /普通 #todo #chat #home 保持纯文本。/);

  // Clicking the bare pasted selection address dispatches hlOpenSelectionSource with the exact decoded locator, and #member/owner routes to member-owner.
  const navActions = nav.run(`(() => {
    const opened = [];
    const prevSel = hlOpenSelectionSource, prevGo = go;
    hlOpenSelectionSource = (tid, src) => { opened.push(['selection', tid, src]); };
    go = (to) => { opened.push(['go', to]); };
    try {
      A.hlGo({ a: ${JSON.stringify(bareMsgSel.slice(1))} });
      A.hlGo({ a: ${JSON.stringify(bareDocSel.slice(1))} });
      A.hlGo({ a: 'member/owner' });
      A.hlGo({ a: 'system' });
    } finally {
      hlOpenSelectionSource = prevSel;
      go = prevGo;
    }
    return JSON.stringify(opened);
  })()`) as string;
  assert.deepEqual(JSON.parse(navActions), [
    ['selection', 'top_1', selObj],
    ['selection', 'top_1', docSelObj],
    ['go', 'member-owner'],
    ['go', 'system'],
  ]);

  // External excerpts auto-link bare http(s) URLs with plain mdWebLink (no md-ext) and keep internal refs inert.
  const excerptHtml = nav.run(`PDL_COMPONENTS.messageExcerpt({
    title: 'External',
    text: 'Visit https://example.com/issue/3. Ignore #chat-top_1 #plans/plan_3 res:topic/top_1/a.md.'
  })`) as string;
  assert.match(excerptHtml, /<a href="https:\/\/example\.com\/issue\/3" target="_blank" rel="noopener noreferrer">https:\/\/example\.com\/issue\/3<\/a>\./);
  assert.doesNotMatch(excerptHtml, /\bmd-ext\b|data-reference-label|data-act="hlGo"/);

  // referenceLabelTarget supports pure topics and res:work (with encoding normalization), and trash/address.changed refresh them.
  assert.equal(nav.run("referenceLabelTarget('#chat-top_1', '#chat-top_1')"), 'chat-top_1');
  assert.equal(nav.run("referenceLabelTarget('#chat-top_1', 'top_1')"), 'chat-top_1');
  assert.equal(nav.run("referenceLabelTarget('#chat-top_1', 'chat-top_1')"), 'chat-top_1');
  assert.equal(nav.run("referenceLabelTarget('#chat-top_1', '控制台')"), '');
  assert.equal(nav.run("referenceLabelTarget('#trash', '#trash')"), '');
  assert.equal(nav.run("referenceLabelTarget('res:work/top_1/commit:abc', 'res:work/top_1/commit:abc')"), 'res:work/top_1/commit%3Aabc');
  assert.equal(nav.run("referenceLabelTarget('res:work/top_1/wrk_42', '自定义')"), '');

  const refreshResult = await nav.run(`
    (async () => {
      const topicAddr = 'chat-top_live', workAddr = 'res:work/top_live/wrk_42', otherAddr = 'chat-top_other';
      const store = { [topicAddr]: '旧主题名', [workAddr]: '旧产物名', [otherAddr]: '别的主题' };
      const nodes = [topicAddr, workAddr, otherAddr].map((address) => ({ dataset: { referenceLabel: address }, textContent: '' }));
      const requests = [], handlers = new Map();
      referenceLabelsListen({ addEventListener(name, fn) { handlers.set(name, fn); } });
      referenceLabelFallback = () => '查看引用';
      document.querySelectorAll = () => nodes;
      globalThis.fetch = async (_path, { body }) => {
        const { addresses } = JSON.parse(body);
        requests.push(addresses);
        return { ok: true, json: async () => Object.fromEntries(addresses.filter((a) => a in store).map((a) => [a, store[a]])) };
      };
      await referenceLabelsIn(document);
      store[topicAddr] = '新主题名';
      handlers.get('address.changed')({ data: JSON.stringify({ addresses: [topicAddr] }) });
      await referenceLabelsIn(document);
      const afterRename = nodes.map((n) => n.textContent);
      delete store[topicAddr];
      delete store[workAddr];
      handlers.get('topic.updated')({ data: JSON.stringify({ topic: { id: 'top_live', deletedAt: 1 }, trashChanged: ['top_live'] }) });
      await referenceLabelsIn(document);
      const afterTrash = nodes.map((n) => n.textContent);
      return JSON.stringify({ requests, afterRename, afterTrash });
    })()
  `);
  assert.deepEqual(JSON.parse(refreshResult as string), {
    requests: [
      ['chat-top_live', 'res:work/top_live/wrk_42', 'chat-top_other'],
      ['chat-top_live'],
      ['chat-top_live', 'res:work/top_live/wrk_42'],
    ],
    afterRename: ['新主题名', '旧产物名', '别的主题'],
    afterTrash: ['查看引用', '查看引用', '别的主题'],
  });
});


test('Historical Markdown links only whole internal addresses in inline code', () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/message.js');
  mountConsolePlugin(nav, 'plans');
  nav.run(`
    defineI18n('zh', { host: { reference: { open: '查看引用' } } });
    HL.topic = { id: 'top_here' };
  `);
  let serial = 0;
  const render = (content: string) => nav.run('hlMdMsg({ id: ' + JSON.stringify('msg_inline_' + ++serial) + ', from: { kind: \'member\', id: \'owner\' }, content: ' + JSON.stringify(content) + ' })') as string;
  const anchors = (html: string) => html.match(/<a\b/g)?.length || 0;

  const positive = [
    '#chat-top_alpha',
    '#chat-top_alpha/msg_beta',
    '#plans/plan_gamma',
    '#member-owner',
    'res:work/top_alpha/wrk_42',
    'res:topic/top_alpha/artifacts/guide%20notes.md',
  ];
  for (const address of positive) {
    assert.equal(render('`' + address + '`'), render(address), address + ' must render exactly like the bare canonical address');
  }

  const topicHtml = render('`#chat-top_alpha`');
  assert.match(topicHtml, /href="#chat-top_alpha" data-act="hlGo" data-a="chat-top_alpha"/);
  assert.match(topicHtml, /data-reference-label="chat-top_alpha"/);
  const messageHtml = render('`#chat-top_alpha/msg_beta`');
  assert.match(messageHtml, /href="#chat-top_alpha\/msg_beta" data-act="hlGo" data-a="chat-top_alpha\/msg_beta"/);
  assert.match(messageHtml, /data-reference-label="chat-top_alpha\/msg_beta"/);
  const planHtml = render('`#plans/plan_gamma`');
  assert.match(planHtml, /href="#plans\/plan_gamma" data-act="hlGo" data-a="plans\/plan_gamma"/);
  assert.match(planHtml, /data-reference-label="plans\/plan_gamma"/);
  const memberHtml = render('`#member-owner`');
  assert.match(memberHtml, /href="#member-owner" data-act="hlGo" data-a="member-owner"/);
  assert.match(memberHtml, /data-reference-label="member-owner"/);
  const workHtml = render('`res:work/top_alpha/wrk_42`');
  assert.match(workHtml, /href="#chat-top_here\?source=[^"]+" data-act="hlGo"/);
  assert.match(workHtml, /data-reference-label="res:work\/top_alpha\/wrk_42"/);
  const topicDocHtml = render('`res:topic/top_alpha/artifacts/guide%20notes.md`');
  assert.match(topicDocHtml, /href="#chat-top_here\?source=[^"]+" data-act="hlGo"/);
  assert.match(topicDocHtml, />artifacts\/guide notes\.md<\/a>/);

  const literalHtml = render([
    '`#chat-<topic>/<message>`',
    '`#plans/<plan>`',
    '`#unknown/item`',
    '`res:other/top_alpha/a.md`',
    '`res:topic/top_alpha/artifacts/%2e%2e/secret.md`',
    '`#chat-top_alpha/msg_beta extra`',
    '`#chat-top_alpha/msg_beta.`',
    '`https://example.test/a`',
    '`prefix #chat-top_alpha/msg_beta`',
    '``x`#chat-top_alpha/msg_beta`y``',
  ].join('\n'));
  assert.equal(anchors(literalHtml), 0);
  assert.deepEqual([...literalHtml.matchAll(/<code>([\s\S]*?)<\/code>/g)].map((match) => match[1]), [
    '#chat-&lt;topic&gt;/&lt;message&gt;',
    '#plans/&lt;plan&gt;',
    '#unknown/item',
    'res:other/top_alpha/a.md',
    'res:topic/top_alpha/artifacts/%2e%2e/secret.md',
    '#chat-top_alpha/msg_beta extra',
    '#chat-top_alpha/msg_beta.',
    'https://example.test/a',
    'prefix #chat-top_alpha/msg_beta',
    'x`#chat-top_alpha/msg_beta`y',
  ]);

  const customHtml = render('[自拟](#chat-top_alpha/msg_beta)');
  assert.equal(anchors(customHtml), 1);
  assert.match(customHtml, /href="#chat-top_alpha\/msg_beta"[^>]*>自拟<\/a>/);
  assert.doesNotMatch(customHtml, /data-reference-label/);
  const outerHtml = render('[`#chat-top_alpha/msg_beta`](#chat-top_other/msg_other)');
  assert.equal(anchors(outerHtml), 1);
  assert.match(outerHtml, /<a class="pdl-inline-link" href="#chat-top_other\/msg_other"[^>]*><code>#chat-top_alpha\/msg_beta<\/code><\/a>/);
  assert.doesNotMatch(outerHtml, /data-reference-label/);

  const fencedHtml = render('```text\n`#chat-top_alpha/msg_beta`\n```');
  assert.equal(anchors(fencedHtml), 0);
  assert.match(fencedHtml, /<pre><code>`#chat-top_alpha\/msg_beta`<\/code><\/pre>/);
});

test('plans workbench paginates rows, lazy-loads detail on expand/edit, auto-expands on deep jump, and avoids spurious refetches', async () => {
  const nav = consoleNav(true);
  nav.load('pdl/engine/pdl-doc.js', 'pdl/library/icons.js', 'pdl/library/identity.js', 'pdl/library/buttons.js', 'pdl/library/inputs.js',
    'pdl/library/feedback.js', 'pdl/library/page.js', 'pdl/library/blocks.js', 'pdl/library/rows.js', 'pdl/library/overlays.js', 'pdl/library/tabs.js');
  nav.run(`
    Object.assign(PDL_VIEWS, pdl.views);
    Object.assign(PDL_ROWS, pdl.rows);
    HL.owner = { id: 'owner', name: 'lang' };
    HL.members = [{ id: 'mem_ann', name: 'Ann', handle: 'ann', enabled: true, canReceive: true, adapter: 'echo' }];
    fixtureTopics([
      { id: 'top_a', title: '主题甲', tags: [], archivedAt: null, createdAt: 1 },
      { id: 'top_b', title: '主题乙', tags: [], archivedAt: null, createdAt: 2 },
    ]);
    const summaries = [];
    const details = Object.create(null);
    for (let i = 1; i <= 45; i++) {
      const id = 'plan_' + String(i).padStart(2, '0');
      const topicId = i <= 25 ? 'top_a' : 'top_b';
      const topic = i <= 25 ? '主题甲' : '主题乙';
      const base = {
        id, title: '规划 #' + i, state: 'done', topicId, topic,
        from: { message: 'chat-' + topicId + '/msg_' + i }, source: '原话 ' + i,
        jump: { kind: 'source', url: 'chat-' + topicId + '/msg_' + i }, prerequisites: [],
      };
      summaries.push({
        ...base, summary: true,
        trail: [{ at: 1000 + i, by: 'mem_ann', what: 'noted' }, { at: 5000 - i, by: 'mem_ann', what: 'done' }],
      });
      details[id] = {
        ...base,
        description: '详细正文 #' + i,
        trail: [
          { at: 1000 + i, by: 'mem_ann', what: 'noted' },
          { at: 2000 + i, by: 'mem_ann', what: 'mentioned', where: 'chat-' + topicId + '/msg_m' + i },
          { at: 5000 - i, by: 'mem_ann', what: 'done', why: '结项说明 #' + i },
        ],
      };
    }
    globalThis.__fetches = [];
    globalThis.__renders = 0;
    hlFetch = (method, path) => {
      globalThis.__fetches.push(method + ' ' + path);
      if (method === 'GET' && path === '/api/plans?closed=true&summary=true') return Promise.resolve(summaries);
      if (method === 'GET' && path.startsWith('/api/plans/')) {
        const id = decodeURIComponent(path.slice('/api/plans/'.length));
        return details[id] ? Promise.resolve(details[id]) : Promise.reject(new Error('missing ' + id));
      }
      return Promise.reject(new Error('unexpected ' + method + ' ' + path));
    };
    val = (id) => S.dialog?.fields?.find((f) => f.id === id)?.value ?? '';
    dlgSync = () => {};
    render = () => { globalThis.__renders++; };
    hlFail = (err) => { throw err; };
  `);
  mountConsolePlugin(nav, 'plans');
  // Open plans in chat workbench panel so topic switches & SSE events exercise ws.plans directly.
  nav.run("go('chat-top_a'); HL.topic = HL.topics.get('top_a'); S.panel = 'plans'; VM['plugin:plans/hlPlans']();");
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(__fetches)')), ['GET /api/plans?closed=true&summary=true']);
  nav.run("A['plugin:plans/hlPlansState']({ v: 'closed' });");

  const readState = () => JSON.parse(nav.run(`JSON.stringify((() => {
    const vm = VM['plugin:plans/hlPlans']();
    return {
      filterKey: vm.filterKey,
      shownIds: vm.groups.flatMap((g) => g.items.map((r) => r.id)),
      counts: vm.groups.map((g) => [g.key, g.count, g.items.length]),
      closedFilterCount: vm.filters.find((f) => f.v === 'closed')?.count,
    };
  })())`));

  // The model hands the whole grouped list to the shared list component, which pages it (20 rows, load-more tail, reset on filterKey).
  const page1 = readState();
  assert.equal(page1.shownIds.length, 45);
  assert.equal(page1.closedFilterCount, 45);
  assert.deepEqual(page1.counts, [['top_a', 25, 25], ['top_b', 20, 20]]);
  const plansPdl = JSON.parse(readFileSync(new URL('../src/plugins/plans/console/pdl.json', import.meta.url), 'utf8'));
  const plansList = JSON.stringify(plansPdl);
  assert.match(plansList, /"id":"hl-plans"[^}]*"pagination":\{"resetOn":"\$\.filterKey"\}/);
  assert.doesNotMatch(plansList, /hlPlansMore|showMore|hasMore/);

  // Switching filter changes the reset key.
  nav.run("A['plugin:plans/hlPlansState']({ v: 'all' });");
  assert.notEqual(readState().filterKey, page1.filterKey);

  // Switching chat topic while fresh triggers ZERO extra GET /api/plans requests.
  nav.run("__fetches.length = 0; go('chat-top_b'); HL.topic = HL.topics.get('top_b'); S.panel = 'plans'; VM['plugin:plans/hlPlans']();");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(__fetches)')), [], 'topic switch on fresh snapshot must not refetch /api/plans');

  // Plain topic.updated (topics.touch) with unchanged title triggers ZERO refetches.
  nav.run("PLUG_INDEX.get('plans').ui.events['topic.updated']({ topic: { id: 'top_b', title: '主题乙' } });");
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(__fetches)')), [], 'topics.touch must not refetch /api/plans');

  // Deep-jumping to plan #43 opens its row (the shared list always draws its open row) and lazy-loads only its detail.
  nav.run("PLUG_INDEX.get('plans').ui.select('plans', { item: 'plan_43' });");
  const afterJump = readState();
  assert.equal(afterJump.shownIds.includes('plan_43'), true);
  assert.equal(nav.run("S.folds['row:hl-plans']"), 'plan_43', 'deep jump opens the row the list reveals');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(__fetches)')), ['GET /api/plans/plan_43']);
  const expandedRow = JSON.parse(nav.run(`JSON.stringify(VM['plugin:plans/hlPlans']().groups.flatMap((g) => g.items).find((r) => r.id === 'plan_43'))`));
  assert.equal(expandedRow.hasMentions, true, 'lazy-loaded full detail populates mentions on expanded row');
  nav.run("__fetches.length = 0; go('chat-top_a'); HL.topic = HL.topics.get('top_a'); S.panel = 'plans';");
  readState();
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(__fetches)')), []);

  // Opening edit on an unexpanded summary row lazy-loads GET /api/plans/:id and populates full description.
  nav.run("__fetches.length = 0;");
  await nav.run("A['plugin:plans/hlPlanEdit']({ id: 'plan_02' })");
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(__fetches)')), ['GET /api/plans/plan_02']);
  assert.equal(nav.run("S.dialog.fields.find((f) => f.id === 'plan-description')?.value"), '详细正文 #2');

  // Renaming a topic DOES refresh the board.
  nav.run("__fetches.length = 0; PLUG_INDEX.get('plans').ui.events['topic.updated']({ topic: { id: 'top_b', title: '主题乙（改名）' } });");
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(__fetches)')), ['GET /api/plans?closed=true&summary=true']);
});

test('empty replies keep ordinary message actions, their address and a zero-step link in both views', () => {
  const { run } = messageNavigation();
  run(`
    const notice = { id: 'notice', seq: 1, topicId: 'top_here', from: { kind: 'member', id: 'plugin:notify' },
      content: 'PR #330 更新\\n第二行详情', to: ['helper'], parts: [], thread: null, threadable: false, createdAt: 10 };
    const reply = { id: 'ack', topicId: 'top_here', seq: 2, status: 'completed', from: { kind: 'member', id: 'helper' },
      content: '', parts: [], to: [], read: ['notice'], createdAt: 33, turnId: 'turn-ack' };
    HL.topic = channel('top_here', [notice, reply]);
    const rows = () => VM.hlStream().items;
  `);
  for (const mode of ['floors', 'timeline']) {
    run(`HL.topic.chatView = '${mode}'; hlStreamMarkDirty();`);
    assert.equal(run('rows().map(x => x.mid).join()'), 'notice,ack');
    assert.match(run('rows()[0].segs[0].html'), /第二行详情/);
    assert.equal(run('rows()[1].kind'), 'peer');
    assert.equal(run('rows()[1].actx.mid'), 'ack');
    assert.equal(run('rows()[1].segs[0].status.text'), '(No Text Content)');
    assert.equal(run('rows()[1].steps'), '0 步');
    assert.equal(run('rows()[1].turnId'), 'turn-ack');
    assert.equal(run("hlRunTurn(HL.topic, { id: 'turn-ack', replyId: 'ack', status: 'completed' }, reply).go"), 'chat-top_here/ack');
  }
});

test('chat stream and composer widen to 13 grid columns while preserving non-chat grid and ruler clearance', () => {
  const tokens = JSON.parse(read('theme/tokens.json'));
  const theme = JSON.parse(read('theme/theme.json'));
  const pageCss = read('pdl/library/css/page.css');
  const chatCss = read('pdl/library/css/chat.css');
  const messageCss = read('pdl/library/css/message.css');
  const streamCss = read('pdl/library/css/stream.css');

  assert.equal(tokens.tokens.base['--chat-g-n'], '13');
  const findNode = (node: any, key: string): any => {
    if (!node || typeof node !== 'object') return null;
    if (node.key === key) return node;
    for (const kid of node.kids ?? []) {
      const hit = findNode(kid, key);
      if (hit) return hit;
    }
    return null;
  };
  assert.equal(findNode(theme.pdl.layout.tree, 'main')?.grid?.cols, 11, 'non-chat main grid remains 11 columns');

  assert.match(
    chatCss,
    /\.chat > \.stream,\s*\.chat > \.composer-wrap,\s*\.vw-view\[data-view="page\.topic"\]:has\(> \[data-key="hl-stage-chat"\]\) > \.vw-view\[data-view="view\.composer"\]\s*\{\s*--g-n:\s*var\(--chat-g-n,\s*13\);\s*\}/,
  );
  assert.match(
    pageCss,
    /body,\s*\[data-grid\] > \*,\s*\.chat > \.stream,\s*\.chat > \.composer-wrap,\s*\.vw-view\[data-view="page\.topic"\]:has\(> \[data-key="hl-stage-chat"\]\) > \.vw-view\[data-view="view\.composer"\]\s*\{/,
  );
  assert.match(
    pageCss,
    /--g-back:\s*clamp\(0,\s*sign\(\(100cqi - var\(--g-w\)\) \/ 2 - max\(var\(--g-pad\),\s*var\(--g-edge,\s*0px\)\) - var\(--ctl-s\) - var\(--sp-s\)\),\s*1\);/,
  );

  assert.match(messageCss, /\.msg\.peer-msg\s*\{[^}]*max-width:\s*100%;/);
  assert.match(messageCss, /\.msg\.peer-msg:not\(\[data-surface="none"\]\)\s*\{\s*width:\s*100%;\s*\}/);
  assert.doesNotMatch(messageCss, /--span-10/);

  assert.match(streamCss, /\.vw-card\s*\{[^}]*max-width:\s*min\(var\(--g-w\),\s*100%\);/);
  assert.match(streamCss, /\.panel\.ws \[data-view="view\.stream"\] \.stream-inner\s*\{[^}]*--g-back:\s*0;/);
  // Without side room the middle-fold toggle stays inside the body, clear of the ruler beside it.
  assert.match(streamCss, /\[data-fold="middle"\] > \.fold-tg\s*\{\s*position:\s*absolute;\s*right:\s*0;/);
  assert.match(streamCss, /@container style\(--g-back: 1\)\s*\{\s*\[data-fold="middle"\] > \.fold-tg\s*\{\s*right:\s*calc\(-1 \* var\(--sp-xl\) - var\(--sp-s\)\);/);
});

test('a card asked on a member\'s behalf offers Reply even though its sender does not receive messages', () => {
  const nav = consoleNav(true);
  nav.run(`
    HL.owner = { id: 'owner', name: '我', handle: 'me', kind: 'person' };
    HL.members = [
      { id: 'agy', name: 'Gemini', handle: 'agy', enabled: true, kind: 'agent', canReceive: true },
      { id: 'host-api', name: '审批', handle: 'approval', enabled: true, kind: 'plugin', canReceive: false },
    ];
    fixtureTopics([{ id: 'top_a', title: '归属', archivedAt: null }]);
    HL.topic = { id: 'top_a', text: '', attach: [], live: {}, turns: {}, unread: [], openFloors: new Set(), expandedRetries: new Set(),
      draft: { revision: 1, text: '', replyTo: null, quote: null, refs: [] },
      messages: [
        { id: 'c1', createdAt: 1, from: { kind: 'member', id: 'host-api' }, content: '审批卡', parts: [{ type: 'card', kind: 'approval', title: '改设置', by: 'agy', answerTo: 'agy', rev: 0, state: 'pending' }] },
        { id: 'n1', createdAt: 2, from: { kind: 'member', id: 'host-api' }, content: '通知', parts: [] }
      ] };
    HL.drafts = [];
    hlDraftSchedule = () => {};
  `);
  assert.equal(nav.run("VM.hlStream().items.find(i => i.mid === 'c1').actx.canReply"), true);
  assert.equal(nav.run("VM.hlStream().items.find(i => i.mid === 'n1').actx.canReply"), false, 'a plain notice still cannot be replied to');
  nav.run("A.hlReply({ mid: 'c1' })");
  assert.equal(nav.run('HU.floor.mid'), 'c1');
});

test('narrow drawers close on reverse swipe, respecting horizontal scroll and open popups', () => {
  const nav = consoleNav(true);
  nav.run('const shellBoot = START.boot.length');
  nav.load('pdl/library/shell.js');
  const { run } = nav;
  run(`
    const listeners = {};
    document.addEventListener = (type, fn) => { listeners[type] = fn; };
    START.boot.slice(shellBoot).forEach(fn => fn());
    window.innerWidth = 390;
    window.getSelection = () => ({ isCollapsed: true });
    DRAWER_MEDIA.matches = true;
    S.popOrder = [];
    let panelOpen = true, closeClicks = 0, navRenders = 0;
    CT_DRAW.panel.open = () => panelOpen;
    render = () => { navRenders++; };
    rtCfg = () => ({ actions: [{ icon: 'close', act: 'hlPanel' }] });
    const closeBtn = { isConnected: true, click() { closeClicks++; } };
    let otherClicks = 0;
    const otherBtn = { isConnected: true, click() { otherClicks++; } };
    const panel = {
      querySelector: sel => sel.includes('hlPanel') ? closeBtn : sel.includes('last-child') ? otherBtn : null,
      parentElement: null,
    };
    const scroller = { scrollWidth: 600, clientWidth: 300, scrollLeft: 40, parentElement: panel };
    const panelBody = {
      scrollWidth: 300, clientWidth: 300, scrollLeft: 0, parentElement: panel,
      closest: sel => sel === '.panel' ? panel : null,
    };
    const scrolledChild = {
      scrollWidth: 300, clientWidth: 300, scrollLeft: 0, parentElement: scroller,
      closest: sel => sel === '.panel' ? panel : null,
    };
    const navEl = { parentElement: null };
    const navChild = {
      scrollWidth: 260, clientWidth: 260, scrollLeft: 0, parentElement: navEl,
      closest: sel => sel === '.nav' ? navEl : null,
    };
    getComputedStyle = el => ({ overflowX: el === scroller ? 'auto' : 'visible' });
    function swipe(target, x, dx, dy = 0) {
      listeners.touchstart({ target, touches: [{ clientX: x, clientY: 250 }] });
      listeners.touchend({ touches: [], changedTouches: [{ clientX: x + dx, clientY: 250 + dy }] });
    }
    // Swiping right inside a scrolled child does not steal horizontal scroll.
    swipe(scrolledChild, 60, 120);
    // Swiping left inside .panel does not close it (wrong direction).
    swipe(panelBody, 300, -120);
    // Open popup suppresses drawer close swipe.
    S.popOrder = ['dlg'];
    swipe(panelBody, 60, 120);
    S.popOrder = [];
  `);
  assert.equal(run('closeClicks'), 0);
  // Once scrolled back to left edge (scrollLeft = 0) or on plain panel body, right swipe closes the workbench drawer.
  assert.equal(run('swipe(panelBody, 60, 120); closeClicks'), 1);
  assert.equal(run('scroller.scrollLeft = 0; swipe(scrolledChild, 60, 120); closeClicks'), 2);
  // Without a declared close action, right swipe does not fall back to clicking another header button.
  assert.equal(run("rtCfg = () => ({ actions: [{ icon: 'maximize', act: 'toggle' }] }); swipe(panelBody, 60, 120); closeClicks"), 2);
  assert.equal(run('otherClicks'), 0);
  // Left swipe inside open .nav closes the navigation drawer.
  assert.equal(run('S.navOpen = true; swipe(navChild, 220, -100); S.navOpen'), false);
  assert.equal(run('navRenders'), 1);
});

test('mobile composer textarea disables contact autofill and lightbox supports touch tap-to-close and pinch-zoom', () => {
  const nav = consoleNav(true);
  nav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/blocks.js');
  const html = nav.run(`pvControl({ type: 'input', rows: true, grow: true, id: 'hl-input', value: '', placeholder: '' }, {}, {})`);
  assert.match(html, /<textarea[^>]*\bautocomplete="off"/);

  const mnav = consoleNav(true);
  mnav.run(`
    const _listeners = {};
    document.addEventListener = (type, fn) => { (_listeners[type] ||= []).push(fn); };
    let _closedPop = null, _eaten = 0, _timers = [];
    setTimeout = (fn, ms) => { const entry = { fn, ms, cleared: false }; _timers.push(entry); return entry; };
    clearTimeout = entry => { if (entry) entry.cleared = true; };
    popClose = k => { _closedPop = k; };
    clickEat = () => { _eaten++; };
    treeMatch = () => {};
    onRender = () => {};
  `);
  mnav.load('pdl/library/icons.js', 'pdl/library/buttons.js', 'pdl/library/feedback.js', 'pdl/library/blocks.js', 'pdl/library/media-viewer.js');
  mnav.run(`
    const stage = { style: {} };
    const img = { naturalWidth: 1000, naturalHeight: 2000 };
    const port = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 844 }) };
    const pop = { dataset: { pop: 'hlMedia' }, isConnected: true };
    const host = {
      dataset: {},
      isConnected: true,
      classList: { add() {}, remove() {} },
      toggleAttribute() {},
      querySelector: sel => sel === 'img' ? img : sel === '.media-zoom-view' ? port : sel === '.media-zoom-stage' ? stage : null,
      closest: sel => sel === '.pop-host[data-pop]' ? pop : sel === '.dialog-lightbox' ? {} : sel === '.media-content[data-zoom]' ? host : null,
    };
    const target = {
      closest: sel => sel === '.media-content[data-zoom]' ? host : sel === '.media-zoom-view' ? port : null,
    };
    const fire = (type, ev) => _listeners[type].forEach(fn => fn(ev));
    const flushTimers = () => { const list = _timers.splice(0); list.forEach(t => { if (!t.cleared) t.fn(); }); };
    // Two-finger pinch zooms in and does NOT close lightbox on release.
    fire('pointerdown', { pointerType: 'touch', pointerId: 1, clientX: 150, clientY: 400, target });
    fire('pointerdown', { pointerType: 'touch', pointerId: 2, clientX: 250, clientY: 400, target });
    fire('pointermove', { pointerType: 'touch', pointerId: 2, clientX: 350, clientY: 400, target });
    fire('pointerup', { type: 'pointerup', pointerType: 'touch', pointerId: 2, clientX: 350, clientY: 400, target });
    fire('pointerup', { type: 'pointerup', pointerType: 'touch', pointerId: 1, clientX: 150, clientY: 400, target });
    var _pinchedScale = img._zoom.scale;
    var _afterPinchClosed = _closedPop;
    // Reset to fit, then double-tap within 250ms: zooms in to 100% and cancels close.
    mediaZoomFit(host);
    fire('pointerdown', { pointerType: 'touch', pointerId: 3, clientX: 195, clientY: 422, target });
    fire('pointerup', { type: 'pointerup', pointerType: 'touch', pointerId: 3, clientX: 195, clientY: 422, target });
    var _immediateAfterFirstTap = _closedPop;
    fire('pointerdown', { pointerType: 'touch', pointerId: 4, clientX: 198, clientY: 420, target });
    fire('pointerup', { type: 'pointerup', pointerType: 'touch', pointerId: 4, clientX: 198, clientY: 420, target });
    flushTimers();
    var _afterDoubleTapScale = img._zoom.scale;
    var _afterDoubleTapClosed = _closedPop;
    // Single tap closes lightbox once the ~250ms double-tap window expires.
    fire('pointerdown', { pointerType: 'touch', pointerId: 5, clientX: 195, clientY: 422, target });
    fire('pointerup', { type: 'pointerup', pointerType: 'touch', pointerId: 5, clientX: 195, clientY: 422, target });
    var _beforeDelayClosed = _closedPop;
    flushTimers();
  `);
  assert.ok(mnav.run('_pinchedScale') > 0.7, 'two-finger pinch increased scale from ~0.39 fit');
  assert.equal(mnav.run('_afterPinchClosed'), null, 'pinch release does not close lightbox');
  assert.equal(mnav.run('_immediateAfterFirstTap'), null, 'first tap waits for potential double-tap');
  assert.equal(mnav.run('_afterDoubleTapScale'), 1, 'touch double-tap toggles zoom to 100%');
  assert.equal(mnav.run('_afterDoubleTapClosed'), null, 'double-tap cancels pending close');
  assert.equal(mnav.run('_beforeDelayClosed'), null, 'single tap waits before closing');
  assert.equal(mnav.run('_closedPop'), 'hlMedia', 'single touch tap closes lightbox after delay');
  assert.ok(mnav.run('_eaten') >= 3);

  const dragCss = read('pdl/library/css/drag.css');
  const widgetsCss = read('pdl/library/css/widgets.css');
  const streamCss = read('pdl/library/css/stream.css');
  assert.match(dragCss, /@media \(pointer: coarse\)[\s\S]*#scrim\[data-lightbox\]\s*\{[^}]*var\(--shade\)/);
  assert.match(widgetsCss, /\.media-zoom-view\s*\{[^}]*touch-action:\s*none;/);
  assert.match(widgetsCss, /@media \(pointer: coarse\)[\s\S]*\.media-zoom-bar\s*\{\s*display:\s*none;\s*\}/);
  assert.doesNotMatch(streamCss, /@media \(max-width: 640px\)[\s\S]*display:\s*contents/);
  assert.match(streamCss, /@media \(max-width: 640px\)[\s\S]*border-radius:\s*var\(--r-xl\)\s+var\(--r-xl\)\s+0\s+0;/);
  assert.match(streamCss, /@media \(max-width: 640px\)[\s\S]*\.main-col:has\(\.composer\)/);
  assert.match(streamCss, /@media \(max-width: 640px\)[\s\S]*padding:\s*var\(--sp-xs\)\s+var\(--sp-m\)\s+max\(var\(--sp-s\),\s*var\(--safe-bottom,\s*env\(safe-area-inset-bottom,\s*0px\)\)\);/);
  assert.doesNotMatch(streamCss, /calc\(var\(--sp-s\)\s*\+\s*var\(--safe-bottom/);
});

test('mobile safe-area keeps #app full-bleed, stream-latest follows scrollTop, tap blurs composer, and placeholder avoids iOS contact autofill words', () => {
  const responsiveCss = read('pdl/library/css/responsive.css');
  const partsCss = read('pdl/library/css/parts.css');
  const webJs = read('pdl/platform/web.js');
  const theme = JSON.parse(read('theme/theme.json'));

  // 1. #app no longer clips .app with safe-area padding; inner chrome owns safe-area and web.js clears --safe-bottom while keyboard is open.
  const coarseBlock = responsiveCss.slice(responsiveCss.indexOf('@media (pointer: coarse)'));
  assert.doesNotMatch(coarseBlock.slice(0, coarseBlock.indexOf('}')), /padding:/, '#app stays full-bleed on coarse pointer');
  assert.match(coarseBlock, /\.main-col,\s*\.main:not\(\.split-host\)\s*\{[^}]*var\(--safe-bottom,\s*env\(safe-area-inset-bottom,\s*0px\)\)/);
  assert.match(webJs, /--safe-bottom/);

  // 2. .stream-latest is driven by [data-stream-far] (scrollTop), avoiding WebKit column-reverse scroll-timeline mismatch.
  assert.doesNotMatch(partsCss, /\.stream-latest[^}]*animation-timeline:/);
  assert.match(partsCss, /\[data-stream-far\]\s+\.stream-latest\s*\{\s*--jump-scale:\s*1;\s*\}/);

  // 4. Composer placeholder avoids iOS AutoFill Contact trigger words ("名字" / "name").
  assert.doesNotMatch(theme.i18n.zh.hl.composer.placeholder, /名字|姓名/);
  assert.doesNotMatch(theme.i18n.en.hl.composer.placeholder, /\bname\b/i);

  // 2 & 3 behavioral checks on stream.js: scrollTop toggles data-stream-far and tapping stream blurs active composer input.
  const snav = consoleNav(true);
  snav.run(`
    const _docListeners = {};
    document.addEventListener = (type, fn) => { (_docListeners[type] ||= []).push(fn); };
    const _bootStart = START.boot.length;
    globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
    globalThis.ResizeObserver = undefined;
    treeMatch = () => {};
    treeDispose = () => {};
    pdlUnitsOwn = () => () => {};
    PV.units = {};
    window.getSelection = () => ({ isCollapsed: true });
    var _docL = _docListeners;
    var _bs = _bootStart;
  `);
  snav.load('pdl/library/stream.js');
  snav.run(`
    START.boot.slice(_bs).forEach(fn => fn());
    let far = false, chatFar = false;
    const host = { toggleAttribute(k, v) { if (k === 'data-stream-far') far = !!v; } };
    const innerChat = { toggleAttribute(k, v) { if (k === 'data-stream-far') chatFar = !!v; } };
    const sListeners = {};
    const stream = {
      isConnected: true,
      scrollTop: 700,
      scrollHeight: 1200,
      clientHeight: 500,
      classList: { contains: c => c === 'stick-end' },
      closest: sel => sel === '[data-view="page.topic"]' ? host : sel === '.chat' ? innerChat : null,
      addEventListener: (t, fn) => { sListeners[t] = fn; },
      removeEventListener: (t) => { delete sListeners[t]; },
    };
    tickVisRoot(stream);
    var _farAtBottom = far;
    stream.scrollTop = 400;
    sListeners.scroll();
    var _farScrolledUp = far;
    stream.scrollTop = 580;
    sListeners.scroll();
    var _farBackNearBottom = far;

    let blurs = 0;
    const composerInput = { closest: sel => sel === '.composer' ? {} : null, blur() { blurs++; } };
    document.activeElement = composerInput;
    const blankMsg = { closest: sel => sel.includes('.stream') ? stream : null };
    const linkInMsg = { closest: sel => sel.includes('.stream') ? stream : sel.includes('a,') ? {} : null };
    const tap = (target, dx = 0, dy = 0) => {
      _docL.touchstart.forEach(fn => fn({ target, touches: [{ clientX: 120, clientY: 200 }] }));
      _docL.touchend.forEach(fn => fn({ target, touches: [], changedTouches: [{ clientX: 120 + dx, clientY: 200 + dy }] }));
    };
    // Tapping a link or scrolling > 10px does not blur; tapping blank stream blurs the composer input.
    tap(linkInMsg, 0, 0);
    tap(blankMsg, 0, 40);
    var _blursBeforeTap = blurs;
    tap(blankMsg, 2, 3);
    var _blursAfterTap = blurs;
  `);
  assert.equal(snav.run('_farAtBottom'), false, 'hidden at bottom (scrollTop=0)');
  assert.equal(snav.run('_farScrolledUp'), true, 'shown once scrolled >= 240px away from bottom');
  assert.equal(snav.run('_farBackNearBottom'), false, 'hidden again near bottom');
  assert.equal(snav.run('_blursBeforeTap'), 0, 'link tap and scroll drag do not blur');
  assert.equal(snav.run('_blursAfterTap'), 1, 'clean tap on stream blurs active composer');

  // Behavioral check on web.js: tracks baseline height for iOS standalone PWA keyboards, clears --safe-bottom for focused accessory bars without false-triggering on Safari address bar resizes, reserves 68px clearance when iOS shows an external-keyboard accessory bar without shrinking visualViewport, skips redundant root style writes, and resets on orientation change.
  const wnav = consoleNav(true);
  wnav.run(`
    const _vpListeners = {}, _winListeners = {}, _docListeners = {};
    const _props = new Map();
    const _timers = new Map();
    let _writes = 0, _tid = 1;
    document.activeElement = null;
    document.addEventListener = (t, fn) => { (_docListeners[t] ||= []).push(fn); };
    document.documentElement = {
      style: {
        setProperty(k, v) { _writes++; _props.set(k, v); },
        removeProperty(k) { _writes++; _props.delete(k); },
      },
    };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15', maxTouchPoints: 5 },
    });
    globalThis.setTimeout = (fn) => { const id = _tid++; _timers.set(id, fn); return id; };
    globalThis.clearTimeout = (id) => { _timers.delete(id); };
    window.matchMedia = q => ({ matches: q === '(pointer: coarse)' });
    window.innerHeight = 852;
    window.addEventListener = (t, fn) => { (_winListeners[t] ||= []).push(fn); };
    window.visualViewport = {
      width: 393, height: 852, offsetTop: 0, scale: 1,
      addEventListener(t, fn) { (_vpListeners[t] ||= []).push(fn); },
    };
    globalThis.PLATFORM = {};
    platformProvide = () => {};
    var _vp = window.visualViewport, _vpL = _vpListeners, _winL = _winListeners, _docL = _docListeners, _cssProps = _props;
    var _getWrites = () => _writes;
    var _flushTimers = () => { const list = Array.from(_timers.entries()); _timers.clear(); list.forEach(([, fn]) => fn()); };
    var _pendingTimers = () => _timers.size;
  `);
  wnav.load('pdl/platform/web.js');
  assert.equal(wnav.run("_cssProps.get('--visual-height')"), '852px');
  assert.equal(wnav.run("_cssProps.has('--safe-bottom')"), false);
  const writesAfterInit = wnav.run('_getWrites()');
  // Identical geometry events do not rewrite :root inline styles.
  wnav.run("_vpL.resize.forEach(fn => fn()); _winL.resize.forEach(fn => fn());");
  assert.equal(wnav.run('_getWrites()'), writesAfterInit, 'skips redundant style writes');
  // Safari address bar expanding (~80px) without an editable focus does not drop safe-bottom.
  wnav.run("window.innerHeight = 772; _vp.height = 772; _vpL.resize.forEach(fn => fn());");
  assert.equal(wnav.run("_cssProps.has('--safe-bottom')"), false, 'address bar shrink without input focus preserves safe-bottom');
  // Restore full height before focus scenarios.
  wnav.run("window.innerHeight = 852; _vp.height = 852; _vpL.resize.forEach(fn => fn());");
  // External Bluetooth keyboard on iOS standalone PWA: focusin without viewport shrink reserves 68px after debounce, then clears on focusout.
  wnav.run("var _ta = { tagName: 'TEXTAREA' }; document.activeElement = _ta; _docL.focusin.forEach(fn => fn({ target: _ta }));");
  assert.equal(wnav.run("_cssProps.has('--safe-bottom')"), false, 'waits past software keyboard animation window before reserving 68px');
  wnav.run("_flushTimers();");
  assert.equal(wnav.run("_cssProps.get('--safe-bottom')"), '68px', 'reserves 68px clearance for floating iOS accessory bar when viewport stays unshrunk');
  wnav.run("document.activeElement = null; _docL.focusout.forEach(fn => fn({}));");
  assert.equal(wnav.run("_cssProps.has('--safe-bottom')"), false, 'restores env(safe-area-inset-bottom) immediately on focusout');
  // Focused textarea where iOS WKWebView DOES shrink visualViewport by 68px: cancels pending 68px fallback and sets 0px (no double-padding).
  wnav.run("document.activeElement = _ta; _docL.focusin.forEach(fn => fn({ target: _ta }));");
  wnav.run("window.innerHeight = 784; _vp.height = 784; _vpL.resize.forEach(fn => fn());");
  assert.equal(wnav.run('_pendingTimers()'), 0, 'viewport shrink cancels pending accessory fallback timer');
  assert.equal(wnav.run("_cssProps.get('--safe-bottom')"), '0px', 'focused editable clears safe-bottom when system shrinks viewport by 68px');
  // If keyboard collapses back to unshrunk while textarea stays focused, re-schedules 68px accessory clearance.
  wnav.run("window.innerHeight = 852; _vp.height = 852; _vpL.resize.forEach(fn => fn()); _flushTimers();");
  assert.equal(wnav.run("_cssProps.get('--safe-bottom')"), '68px', 're-reserves 68px if keyboard collapses while editable remains focused');
  wnav.run("document.activeElement = null; _docL.focusout.forEach(fn => fn({}));");
  // Standalone PWA full software keyboard: both innerHeight and visualViewport.height shrink together (>120px).
  wnav.run("document.activeElement = null; window.innerHeight = 460; _vp.height = 460; _vpL.resize.forEach(fn => fn());");
  assert.equal(wnav.run("_cssProps.get('--visual-height')"), '460px');
  assert.equal(wnav.run("_cssProps.get('--safe-bottom')"), '0px');
  // Keyboard closes: restores env(safe-area-inset-bottom).
  wnav.run("window.innerHeight = 852; _vp.height = 852; _vpL.resize.forEach(fn => fn());");
  assert.equal(wnav.run("_cssProps.has('--safe-bottom')"), false);
  // Non-Apple touch device (Android): focus without viewport shrink does not reserve iOS 68px accessory bar.
  wnav.run("Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Mozilla/5.0 (Linux; Android 15) Chrome/134.0', maxTouchPoints: 5 } });");
  wnav.run("document.activeElement = _ta; _docL.focusin.forEach(fn => fn({ target: _ta })); _flushTimers();");
  assert.equal(wnav.run("_cssProps.has('--safe-bottom')"), false, 'non-iOS touch device does not add iOS accessory clearance');
  wnav.run("document.activeElement = null; _docL.focusout.forEach(fn => fn({}));");
  // Rotate to landscape: width changes >20px, resets baseline so landscape height is not misread as an open keyboard.
  wnav.run("_vp.width = 852; window.innerHeight = 393; _vp.height = 393; _vpL.resize.forEach(fn => fn());");
  assert.equal(wnav.run("_cssProps.has('--safe-bottom')"), false);
});

test('hlPluginToggle confirms 409 capability group conflict/fallback and restores switch on cancel or 400', async () => {
  const nav = consoleNav(true);
  nav.run(`
    HLP.plugins = [
      { name: 'fake-mem-a', title: 'Fake Mem A', state: 'started', enabled: true, core: false, foundation: false },
      { name: 'fake-mem-b', title: 'Fake Mem B', state: 'stopped', enabled: false, core: false, foundation: false },
    ];
    globalThis._calls = [];
    globalThis._toasts = [];
    toast = (msg) => { globalThis._toasts.push(msg); };
    hlFetch = (method, path, body) => {
      globalThis._calls.push({ method, path, body });
      if (path === '/api/plugins/fake-mem-b/switch' && !body.confirm) {
        return Promise.reject(Object.assign(new Error('启用「Fake Mem B」将同时停用「记忆引擎」当前的「Fake Mem A」，确认后继续。'), { status: 409 }));
      }
      if (path === '/api/plugins/fake-mem-a/switch' && !body.confirm) {
        return Promise.reject(Object.assign(new Error('「Fake Mem A」是能力组「记忆引擎」当前唯一可用的实现，不能停用'), { status: 400 }));
      }
      return Promise.resolve([]);
    };
  `);

  // 1. Enable B hits 409 -> switch reverts to false, dialog opens with server text and Continue button.
  nav.run(`
    globalThis._el = { checked: 'true', setAttribute(k, v) { if (k === 'aria-checked') this.checked = v; } };
    A.hlPluginToggle({ name: 'fake-mem-b' }, globalThis._el);
  `);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(nav.run('globalThis._el.checked'), 'false');
  assert.equal(nav.run('S.dialog?.title'), '启用「Fake Mem B」？');
  assert.match(String(nav.run('S.dialog?.text')), /Fake Mem A/);
  assert.equal(nav.run('S.dialog?.ok'), '继续');
  assert.equal(nav.run('globalThis._calls.length'), 1);

  // Confirming sends confirm: true.
  nav.run('S.dialog.on();');
  await new Promise((r) => setTimeout(r, 10));
  const calls = JSON.parse(nav.run('JSON.stringify(globalThis._calls)') as string) as { path: string; body: { action: string; confirm?: boolean } }[];
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1]?.body, { action: 'enable', confirm: true });

  // 2. Disabling sole unique implementation hits 400 -> switch reverts to true and shows error toast (no confirm dialog).
  nav.run(`
    S.dialog = null;
    globalThis._el2 = { checked: 'false', setAttribute(k, v) { if (k === 'aria-checked') this.checked = v; } };
    A.hlPluginToggle({ name: 'fake-mem-a' }, globalThis._el2);
  `);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(nav.run('globalThis._el2.checked'), 'true');
  assert.equal(nav.run('S.dialog'), null);
  assert.match(String(nav.run('globalThis._toasts[0]')), /唯一可用的实现/);

  // 3. Caution dialog hands off to 409 replacement dialog via dialogSubmit(), and stale plan retry replaces dialog on 409.
  nav.run(`
    HLP.plugins = [
      { name: 'fake-mem-caution', title: 'Fake Caution', state: 'started', enabled: true, core: false, foundation: false, caution: '停用前请确认' },
    ];
    globalThis._calls2 = [];
    let attempt = 0;
    hlFetch = (method, path, body) => {
      globalThis._calls2.push({ method, path, body });
      if (!body.confirm) {
        return Promise.reject(Object.assign(new Error('停用「Fake Caution」后，会改为启用「Fake B」，确认后继续。'), { status: 409, data: { plan: 'sp_plan_b' } }));
      }
      attempt += 1;
      if (attempt === 1) {
        return Promise.reject(Object.assign(new Error('Fake B 启动失败'), { status: 400 }));
      }
      if (body.plan === 'sp_plan_b') {
        return Promise.reject(Object.assign(new Error('停用「Fake Caution」后，会改为启用「Fake C」，确认后继续。'), { status: 409, data: { plan: 'sp_plan_c' } }));
      }
      return Promise.resolve([]);
    };
    A.hlPluginToggle({ name: 'fake-mem-caution' }, { setAttribute() {} });
  `);
  assert.match(String(nav.run('S.dialog?.text')), /停用前请确认/);
  await nav.run('dialogSubmit()');
  // Caution dialog handed off cleanly to the 409 dialog naming Fake B (not cleared!).
  assert.match(String(nav.run('S.dialog?.text')), /Fake B/);
  assert.equal(nav.run('S.dialog?.ok'), '继续');

  // First continue fails (400) -> keeps dialog open with error.
  await nav.run('dialogSubmit()');
  assert.match(String(nav.run('S.dialog?.text')), /Fake B/);
  assert.match(String(nav.run('S.dialog?.error')), /Fake B 启动失败/);

  // Clicking continue again sends stale sp_plan_b -> 409 replaces dialog with Fake C.
  await nav.run('dialogSubmit()');
  assert.match(String(nav.run('S.dialog?.text')), /Fake C/);
  assert.ok(!nav.run('S.dialog?.error'));

  // Confirming Fake C sends sp_plan_c -> succeeds and closes dialog.
  await nav.run('dialogSubmit()');
  assert.equal(nav.run('S.dialog'), null);
  const calls2 = JSON.parse(nav.run('JSON.stringify(globalThis._calls2)') as string) as { body: { action: string; confirm?: boolean; plan?: string } }[];
  assert.deepEqual(calls2.map((c) => c.body), [
    { action: 'disable' },
    { action: 'disable', confirm: true, plan: 'sp_plan_b' },
    { action: 'disable', confirm: true, plan: 'sp_plan_b' },
    { action: 'disable', confirm: true, plan: 'sp_plan_c' },
  ]);

  // 4. Failed plugins project saved enabled switch state independently of runtime error display.
  nav.run(`
    HLP.plugins = [
      { name: 'failed-off', title: 'Failed Off', state: 'failed', enabled: false, error: 'boom off', core: false, foundation: false, provides: [], needs: [] },
      { name: 'failed-on', title: 'Failed On', state: 'failed', enabled: true, error: 'boom on', core: false, foundation: false, provides: [], needs: [] },
    ];
    globalThis._sentToggle = [];
    hlFetch = (method, path, body) => { globalThis._sentToggle.push({ method, path, body }); return Promise.resolve([]); };
  `);
  const items = JSON.parse(nav.run('JSON.stringify(hlExtItems().map(i => ({ name: i.name, on: i.on, state: i.state, error: i.error })))') as string) as { name: string; on: boolean; state: string; error: string }[];
  assert.deepEqual(items, [
    { name: 'failed-off', on: false, state: '启动失败', error: 'boom off' },
    { name: 'failed-on', on: true, state: '启动失败', error: 'boom on' },
  ]);
  nav.run(`
    A.hlExtToggle({ k: 'p:failed-off' }, { setAttribute() {} });
    A.hlExtToggle({ k: 'p:failed-on' }, { setAttribute() {} });
  `);
  const sentToggle = JSON.parse(nav.run('JSON.stringify(globalThis._sentToggle)') as string) as { path: string; body: { action: string } }[];
  assert.deepEqual(sentToggle.map((s) => [s.path, s.body.action]), [
    ['/api/plugins/failed-off/switch', 'enable'],
    ['/api/plugins/failed-on/switch', 'disable'],
  ]);
});

test('anchor-name falls back to --u-aname when typed attr() is unsupported (WebKit/iOS) and mobile @ picker handles fullwidth ＠, empty compositionend, and touch focusout', () => {
  const controlsCss = read('pdl/library/css/controls.css');
  const pageCss = read('pdl/library/css/page.css');
  const streamCss = read('pdl/library/css/stream.css');
  const partsCss = read('pdl/library/css/parts.css');

  // 1. All 4 anchor-name rules provide @supports not fallback using var(--u-aname) for WebKit/Safari.
  assert.match(controlsCss, /@supports not \(anchor-name: attr\(data-aname type\(<custom-ident>\)\)\)[\s\S]*\[data-aname\]:not\(\[data-grid\]\)\s*\{\s*anchor-name:\s*var\(--u-aname\);\s*\}/);
  assert.match(pageCss, /@supports not \(anchor-name: attr\(data-aname type\(<custom-ident>\)\)\)[\s\S]*\[data-grid\]\s*\{\s*anchor-name:\s*--ct-box,\s*var\(--u-aname,\s*--ct-box\);\s*\}/);
  assert.match(streamCss, /@supports not \(anchor-name: attr\(data-aname type\(<custom-ident>\)\)\)[\s\S]*\.scroll-x \.cap\s*\{\s*anchor-name:\s*--cap,\s*var\(--u-aname,\s*--cap\);\s*\}/);
  assert.match(partsCss, /@supports not \(anchor-name: attr\(data-aname type\(<custom-ident>\)\)\)[\s\S]*\.panel\.ws\s*\{\s*anchor-name:\s*--ws-panel,\s*var\(--u-aname,\s*--ws-panel\);\s*\}/);

  // 2. Behavioral check on anchor.js + core.js + units.js when CSS.supports rejects typed attr().
  const anav = consoleNav(true);
  anav.run(`
    globalThis.CSS = { escape: s => s, supports: () => false };
    var _keptFns = [];
    attrKeep = fn => { _keptFns.push(fn); };
    treeIn = () => {};
    treeFlush = () => {};
    onRender = () => {};
    nodeId = () => '';
    const _makeEl = (tag, attrs = {}) => {
      const a = new Map(Object.entries(attrs));
      const st = new Map();
      return {
        nodeType: 1, tagName: tag.toUpperCase(), isConnected: true, parentElement: document.body,
        firstElementChild: null, nextElementSibling: null, classList: [], dataset: {},
        matches: () => false, querySelectorAll: () => [],
        hasAttribute: k => a.has(k),
        getAttribute: k => a.has(k) ? a.get(k) : null,
        setAttribute: (k, v) => a.set(k, String(v)),
        removeAttribute: k => a.delete(k),
        style: {
          getPropertyValue: k => st.get(k) || '',
          setProperty: (k, v) => st.set(k, String(v)),
          removeProperty: k => st.delete(k),
        },
        _style: st,
      };
    };
    var _mk = _makeEl;
  `);
  anav.load('pdl/engine/anchor.js');
  anav.run(`
    const spot = _mk('span', { 'data-spot': 'caret' });
    spot.matches = sel => sel.includes('[data-spot]');
    document.body.isConnected = true;
    document.body.firstElementChild = spot;
    document.querySelector = sel => sel === '[data-aname="' + CSS.escape(spot.getAttribute('data-aname') || '') + '"]' ? spot : null;
    var _aname = anchorOf(spot);
    var _idleAname = spot._style.get('--u-aname') || '';
    anchorTo('hl.pop', spot);
    var _activeAname = spot._style.get('--u-aname') || '';
    const nextSpot = _mk('span', { 'data-spot': 'caret' });
    _keptFns.forEach(fn => fn(spot, nextSpot));
    var _keptAname = nextSpot._style.get('--u-aname') || '';
    anchorTo('hl.pop', null);
    var _clearedAname = spot._style.get('--u-aname') || '';
    var _ver1 = stripAnchorAttr('<span data-aname="--a" style="--u-aname: --a;">hi</span>');
    var _ver2 = stripAnchorAttr('<span data-aname="--a" style="color: red; --u-aname: --a">hi</span>');
  `);
  assert.ok(String(anav.run('_aname')).startsWith('--a_2f_'));
  assert.equal(anav.run('_idleAname'), '', 'idle nodes do not register inline --u-aname on WebKit');
  assert.equal(anav.run('_activeAname'), anav.run('_aname'), 'writes --u-aname inline only while actively anchored via anchorTo');
  assert.equal(anav.run('_keptAname'), anav.run('_aname'), 'attrKeep preserves active --u-aname across repaints');
  assert.equal(anav.run('_clearedAname'), '', 'clears --u-aname immediately when the popup unanchors');
  assert.equal(anav.run('_ver1'), '<span>hi</span>');
  assert.equal(anav.run('_ver2'), '<span style="color: red">hi</span>');

  // 3. Behavioral check on pages.js: full-width ＠, empty-data compositionend, and iOS pointerdown->focusout(null)->click.
  const nav = consoleNav(false);
  nav.run(`
    var _docL = {};
    const _origAdd = document.addEventListener;
    document.addEventListener = (type, fn, cap) => {
      (_docL[type] ||= []).push(fn);
      if (_origAdd) return _origAdd.call(document, type, fn, cap);
    };
  `);
  nav.load('pdl/library/format.js', 'pdl/library/identity.js', 'pdl/library/markdown-text.js', 'pdl/library/markdown.js', 'pdl/library/charts.js', 'app/store.js', 'app/pages.js');
  nav.run(`
    HL.members = [
      { id: 'm1', name: 'Pollux', handle: 'pollux', enabled: true, canReceive: true, kind: 'agent' },
      { id: 'm2', name: 'Clay', handle: 'claude', enabled: true, canReceive: true, kind: 'agent' },
    ];
    HL.topic = { id: 't1', title: 'Test', draft: { text: '' }, participants: ['m1', 'm2'], messages: [] };
    spotOpen = (_name, _host, _rect, cb) => cb({ id: 'spot' });
    caretRect = () => ({ left: 10, top: 10, width: 1, height: 18 });
    popAnchor = () => {};
    popRefresh = () => {};
    hlPaintDraftMarks = () => {};
    hlDraftSchedule = () => {};
    render = () => {};
    focusField = () => {};
    const ta = { id: HL_COMPOSE_INPUT, value: '＠', selectionStart: 1, selectionEnd: 1, parentElement: {}, setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; }, focus() {} };
    document.getElementById = id => id === HL_COMPOSE_INPUT ? ta : null;

    // Full-width ＠ opens mention picker and records trigger='＠'.
    hlCheckComposerPicker(ta, { isComposing: false, inputType: 'insertText' });
    var _fwKind = HU.pop && HU.pop.kind;
    var _fwTrigger = HU.pop && HU.pop.trigger;

    // iOS tap inside [data-pop="hl.pop"] fires focusout(relatedTarget: null) before click; popup must stay open until click picks.
    _docL.pointerdown.forEach(fn => fn({ target: { closest: sel => sel === '[data-pop="hl.pop"]' ? {} : null } }));
    _docL.focusout.forEach(fn => fn({ target: ta, relatedTarget: null }));
    var _openAfterTouchFocusout = !!HU.pop;
    A.hlComposerPick({ id: 'm1' });
    var _textAfterFullwidthPick = ta.value;
    var _closedAfterPick = HU.pop === null;

    // compositionend with empty e.data still checks textarea value and opens picker.
    ta.value = '@'; ta.selectionStart = ta.selectionEnd = 1;
    _docL.compositionend.forEach(fn => fn({ target: ta, data: '' }));
    var _openAfterEmptyCompEnd = HU.pop && HU.pop.kind;

    // focusout outside hl.pop (without recent pointerdown inside hl.pop) closes picker.
    hlPopPress = 0;
    _docL.focusout.forEach(fn => fn({ target: ta, relatedTarget: null }));
    var _closedOnOutsideFocusout = HU.pop === null;
  `);
  assert.equal(nav.run('_fwKind'), 'mention');
  assert.equal(nav.run('_fwTrigger'), '＠');
  assert.equal(nav.run('_openAfterTouchFocusout'), true, 'touch focusout with null relatedTarget after pointerdown inside hl.pop keeps picker open');
  assert.equal(nav.run('_textAfterFullwidthPick'), '@pollux\u2063 ', 'picking from full-width ＠ replaces it with standard ASCII @handle');
  assert.equal(nav.run('_closedAfterPick'), true);
  assert.equal(nav.run('_openAfterEmptyCompEnd'), 'mention', 'compositionend with empty data still checks composer value');
  assert.equal(nav.run('_closedOnOutsideFocusout'), true);
});

test('stick-end uses top-down flow with single-writer bottom anchor and stream pagination observes only .hl-earlier', () => {
  const streamCss = read('pdl/library/css/stream.css');
  const rowsJs = read('pdl/library/rows.js');
  assert.doesNotMatch(streamCss, /\.scroll\.stick-end\s*\{[^}]*column-reverse/, '.scroll.stick-end avoids column-reverse compositor scroll_origin bug');
  assert.match(streamCss, /\.scroll\.stick-end\s*>\s*\*\s*\{[^}]*margin-top:\s*auto;/, 'short stick-end content still pins to bottom via margin-top: auto');
  assert.doesNotMatch(rowsJs, /\[data-own="stream"\]\s*>\s*:first-child/, 'legacy :first-child stream observer is removed');

  // 1. Engine stickEndSync + anchorKeepAll: initial mount pins to bottom, content growth and viewport shrink stay at bottom,
  //    scrolling up (including all the way to scrollTop = 0) locks onto the visible message unit and compensates top prepend.
  const { run } = consoleNav();
  const engineRes = JSON.parse(run(`(() => {
    globalThis.CSS = { escape: String };
    let scrollHeight = 2000, clientHeight = 500, scrollTop = 0, prepended = 0;
    const sc = {
      id: 'stream', isConnected: true,
      get scrollHeight() { return scrollHeight + prepended; },
      get clientHeight() { return clientHeight; },
      get scrollTop() { return scrollTop; },
      set scrollTop(v) { scrollTop = Math.min(Math.max(0, this.scrollHeight - this.clientHeight), Math.max(0, Math.round(v))); },
      classList: { contains: k => k === 'stick-end' || k === 'scroll' },
      getBoundingClientRect: () => ({ top: 0, bottom: clientHeight }),
      contains: n => n === msgTop,
      querySelectorAll: () => [msgTop],
    };
    const msgTop = {
      dataset: { mid: 'msg_1' }, isConnected: true,
      parentElement: { dataset: { stream: 'chat' }, hasAttribute: k => k === 'data-stream', parentElement: sc },
      matches: () => true,
      getBoundingClientRect() { const top = 20 + prepended - sc.scrollTop; return { top, bottom: top + 120, height: 120 }; },
    };
    sc.firstElementChild = msgTop;

    // Initial mount pins to bottom (1500)
    stickEndSync([sc]);
    const afterMount = { st: sc.scrollTop, bottom: !!ANCHOR.get(sc)?.bottom };

    // Content grows (+400) while at bottom -> stays at bottom (1900)
    scrollHeight += 400;
    anchorKeep(sc);
    const afterGrow = { st: sc.scrollTop, bottom: !!ANCHOR.get(sc)?.bottom };

    // Composer grows (clientHeight shrinks 500 -> 380) -> stickEndSync ResizeObserver keeps at bottom (2020)
    clientHeight = 380;
    stickEndSync([sc]);
    const afterShrink = { st: sc.scrollTop, bottom: !!ANCHOR.get(sc)?.bottom };

    // User scrolls all the way to top (scrollTop = 0): must anchor on msg_1, NOT { top: true }!
    scrollTop = 0;
    ANCHOR.set(sc, anchorTake(sc));
    const atTopAnchor = { bottom: !!ANCHOR.get(sc)?.bottom, top: !!ANCHOR.get(sc)?.top, mid: ANCHOR.get(sc)?.refs?.[0]?.el?.dataset?.mid };

    // Prepend +3000px above msg_1 -> scrollTop advances 0 -> 3000 so msg_1 stays at top=20
    prepended = 3000;
    anchorKeep(sc);
    const afterPrepend = { st: sc.scrollTop, msgTopY: msgTop.getBoundingClientRect().top };

    return JSON.stringify({ afterMount, afterGrow, afterShrink, atTopAnchor, afterPrepend });
  })()`));
  assert.deepEqual(engineRes, {
    afterMount: { st: 1500, bottom: true },
    afterGrow: { st: 1900, bottom: true },
    afterShrink: { st: 2020, bottom: true },
    atTopAnchor: { bottom: false, top: false, mid: 'msg_1' },
    afterPrepend: { st: 3000, msgTopY: 20 },
  });

  // 2. .hl-earlier pagination observer: watches stable .hl-earlier, blocks while [data-units-held] exists,
  //    fires once per entry into near zone, does not loop on settle, and re-arms on leaving near or upward wheel.
  const nav = consoleNav(false);
  nav.run(`
    const _nearHandlers = [];
    const _wheelHandlers = [];
    nearView = (sel, fn) => { _nearHandlers.push({ sel, fn }); };
    const origAdd = document.addEventListener;
    document.addEventListener = (type, fn, opts) => {
      if (type === 'wheel') _wheelHandlers.push(fn);
      if (origAdd) origAdd.call(document, type, fn, opts);
    };
    var _nh = _nearHandlers, _wh = _wheelHandlers;
  `);
  nav.load('pdl/library/format.js', 'pdl/library/identity.js', 'pdl/library/markdown-text.js', 'pdl/library/markdown.js', 'pdl/library/charts.js', 'app/store.js', 'app/pages.js');
  const pageRes = JSON.parse(nav.run(`(() => {
    let calls = 0, held = true, auto = true, finish = null;
    HL.topic = { id: 't1', more: true, earlierPromise: null, messages: [] };
    hlEarlierLoad = (done) => { calls++; finish = done; return true; };
    const earlierEl = {
      isConnected: true,
      __near: true,
      hasAttribute: k => k === 'data-auto' && auto,
      checkVisibility: () => true,
      closest: sel => sel === '.scroll' || sel === '#stream' ? sc : null,
    };
    const sc = {
      querySelector: sel => sel === '[data-units-held]' ? (held ? {} : null) : sel === '.hl-earlier' ? earlierEl : null,
    };
    const reg = _nh.find(x => x.sel === '.hl-earlier');
    // Blocked while progressive units are still held
    reg.fn(earlierEl, true);
    const whileHeld = calls;
    // Once progressive units finish painting, entering near triggers exactly once
    held = false;
    reg.fn(earlierEl, true);
    const firstTrigger = calls;
    finish();
    // Staying near after load completes does NOT re-trigger automatically
    reg.fn(earlierEl, true);
    const whileStillNear = calls;
    // Leaving near and re-entering triggers once more
    reg.fn(earlierEl, false);
    reg.fn(earlierEl, true);
    const afterReenter = calls;
    finish();
    // Upward wheel while near (e.g. short page) triggers once more when ready, downward wheel does not
    _wh.forEach(fn => fn({ deltaY: 120, target: earlierEl }));
    const afterWheelDown = calls;
    _wh.forEach(fn => fn({ deltaY: -120, target: earlierEl }));
    const afterWheelUp = calls;
    finish();
    return JSON.stringify({ selector: reg?.sel, whileHeld, firstTrigger, whileStillNear, afterReenter, afterWheelDown, afterWheelUp });
  })()`));
  assert.deepEqual(pageRes, {
    selector: '.hl-earlier',
    whileHeld: 0,
    firstTrigger: 1,
    whileStillNear: 1,
    afterReenter: 2,
    afterWheelDown: 2,
    afterWheelUp: 3,
  });
});

test('touch devices do not expose hover-reveal rules that cause iOS Safari double-tap on topic rows', () => {
  const hoverCss = read('pdl/library/css/hover.css');
  const rowsCss = read('pdl/library/css/rows.css');
  const capsulesCss = read('pdl/library/css/capsules.css');

  // Helper: extract blocks inside @media (hover: hover) { ... } (supports nested @starting-style).
  const stripHoverOnly = (css: string) => {
    let out = '';
    for (let i = 0; i < css.length; ) {
      const idx = css.indexOf('@media (hover: hover)', i);
      if (idx < 0) { out += css.slice(i); break; }
      out += css.slice(i, idx);
      let brace = css.indexOf('{', idx), depth = 0, j = brace;
      for (; j < css.length; j++) {
        if (css[j] === '{') depth++;
        else if (css[j] === '}' && --depth === 0) { j++; break; }
      }
      i = j;
    }
    return out;
  };

  assert.match(hoverCss, /@media \(hover: hover\)\s*\{[\s\S]*\.lr-head:hover > \.lr-end > \.lr-acts/);
  assert.match(hoverCss, /@media \(hover: hover\)\s*\{[\s\S]*\.nav-row:hover \.nav-pin/);
  const hoverUnconditional = stripHoverOnly(hoverCss);
  assert.doesNotMatch(hoverUnconditional, /\.lr-head:hover/, 'lr-head:hover reveal must stay inside @media (hover: hover)');
  assert.doesNotMatch(hoverUnconditional, /\.nav-row:hover/, 'nav-row:hover reveal must stay inside @media (hover: hover)');
  assert.doesNotMatch(hoverUnconditional, /\.stream-message:hover/, 'stream-message:hover reveal must stay inside @media (hover: hover)');

  assert.match(rowsCss, /@media \(hover: hover\)\s*\{[\s\S]*\.lr-head:hover > \.lr-main/);
  assert.match(rowsCss, /@media \(hover: hover\)\s*\{[\s\S]*\.lr:hover \.lr-pin/);
  const rowsUnconditional = stripHoverOnly(rowsCss);
  assert.doesNotMatch(rowsUnconditional, /\.lr-head:hover > \.lr-main/);
  assert.doesNotMatch(rowsUnconditional, /\.lr:hover \.lr-pin/);

  assert.match(capsulesCss, /@media \(hover: hover\)\s*\{[\s\S]*\[data-swap\]:hover \.swap-d/);
  const capsulesUnconditional = stripHoverOnly(capsulesCss);
  assert.doesNotMatch(capsulesUnconditional, /\[data-swap\]:hover \.swap-d/);
});
