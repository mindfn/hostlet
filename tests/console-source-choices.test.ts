import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createContext, Script } from 'node:vm';
import * as mentionSyntax from '../console/sdk-browser/mentions.mjs';
import { apiPath } from '../console/sdk-browser/api-path.mjs';

const read = (path: string) => readFileSync(new URL('../console/' + path, import.meta.url), 'utf8');
const readPlugin = (path: string) => readFileSync(new URL('../src/plugins/' + path, import.meta.url), 'utf8');
/** The page scripts (console/app/pages/*.js), in the order console/index.html loads them. */
const pageScripts = [...read('index.html').matchAll(/<script src="\/(app\/pages\/[^"]+\.js)"><\/script>/g)].map((m) => m[1]);
const { pdl, i18n: themeI18n } = JSON.parse(read('theme/theme.json'));
const skillPdl = JSON.parse(readPlugin('skills/console/pdl.json'));
const mcpPdl = JSON.parse(readPlugin('mcp/console/pdl.json'));

const rowScripts = [
  'engine/i18n', 'engine/core', 'engine/proj', 'engine/frame', 'engine/units',
  'engine/pdl-view', 'engine/pdl', 'engine/tree', 'library/registry', 'library/fold',
  'library/format', 'library/icons', 'library/identity', 'library/buttons', 'library/inputs', 'library/feedback',
  'library/page', 'library/markdown-text', 'library/markdown', 'library/blocks', 'library/rows', 'library/stream',
].map((path) => new Script(read('pdl/' + path + '.js'), { filename: path + '.js' }));

function consoleRows() {
  const context = createContext({
    console: { error() {} }, window: { addEventListener() {} }, CSS: { escape: String }, themeI18n,
    viewState() {},
    MutationObserver: class { observe() {} },
    ResizeObserver: class { observe() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    document: {
      addEventListener() {}, getElementById() { return null; }, querySelector() { return null; }, querySelectorAll() { return []; },
      createElement() {
        return { content: { firstElementChild: '' }, set innerHTML(html: string) { this.content.firstElementChild = html; } };
      },
    },
  });
  for (const script of rowScripts) script.runInContext(context);
  const run = (source: string) => new Script(source).runInContext(context);
  run('Object.keys(themeI18n).forEach((l) => defineI18n(l, themeI18n[l]));');
  return { run };
}

const appScriptPaths = ['pdl/engine/i18n.js', 'pdl/engine/core.js', 'pdl/engine/proj.js', 'pdl/engine/frame.js', 'pdl/engine/units.js', 'pdl/engine/pdl-view.js', 'pdl/engine/pdl.js', 'pdl/engine/tree.js', 'pdl/platform/web-links.js', 'app/views.js', 'app/api.js', 'app/topic-status.js', 'app/topic-nav.js', 'app/plugins.js', 'app/topic-local.js', 'app/text-anchor.js', 'app/selection.js', 'app/compose-quote.js', 'app/reference-labels.js', 'app/boot.js'];
const appScripts = appScriptPaths.map((path) => new Script(read(path), { filename: path }));

function consoleNav() {
  const layers = new Map<string, object>();
  const location = { hash: '', origin: 'http://localhost:4170' };
  const context = createContext({
    mentionSyntax,
    sharedApiPath: apiPath,
    pdl, themeI18n, location, navigator: { platform: 'MacIntel' }, AbortController, URL, URLSearchParams, Headers, setTimeout, clearTimeout, queueMicrotask, requestAnimationFrame() {},
    fetch() { return new Promise(function () {}); },
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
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
  const loaded = new Set<string>(appScriptPaths);
  const run = (source: string) => new Script(source).runInContext(context);
  const load = (...paths: string[]) => paths.forEach((path) => { if (loaded.has(path)) return; loaded.add(path); new Script(read(path), { filename: path }).runInContext(context); });
  for (const script of appScripts) script.runInContext(context);
  run('hlMentionSyntax = mentionSyntax;');
  run('webSetApiPath(sharedApiPath);');
  run('Object.keys(themeI18n).forEach((l) => defineI18n(l, themeI18n[l]));');
  load('pdl/library/registry.js', 'pdl/library/fold.js');
  load('pdl/library/icons.js', 'pdl/library/format.js', 'pdl/library/identity.js', 'pdl/library/buttons.js', 'pdl/library/markdown-text.js', 'pdl/library/markdown.js', 'pdl/library/charts.js', 'app/store.js', ...pageScripts);
  run('ENGINE_PARTS.md = mdLite');
  run('ENGINE_PARTS.openTab = () => {};');
  load('pdl/library/label-search.js');
  run(`
    function fixtureTopicAt(index) { return [...HL.topics.values()][index]; }
    function fixtureTopicPages() {
      const topics = [...HL.topics.values()];
      HL_TOPIC_CATALOG = new Set(topics.map(t => t.id));
      HL_NAV.pages.clear(); HL_NAV_DEPTH.length = 0; HL_NAV.children.clear(); HL_NAV.total = topics.length;
      HL_NAV.archiveCount = topics.filter(t => t.archivedAt != null).length;
      hlNavPageAt('', 0).loaded = true;
      for (const topic of topics) {
        const path = typeof hlTopicPath === 'function' ? hlTopicPath(topic.id) : [topic];
        const archive = topic.archivedAt != null;
        const page = hlNavPageAt(archive ? HL_ARCHIVE_NODE : topic.parentId || '', archive ? 1 : Math.max(path.length - 1, 0));
        page.loaded = true; page.ids.push(topic.id);
        if (topic.parentId && !archive) HL_NAV.children.set(topic.parentId, true);
      }
    }
    function fixtureTopics(topics) {
      HL.topics.clear();
      for (const topic of topics) hlRememberTopic(topic);
      fixtureTopicPages();
      HL_NAV.state = hlTopicStatusIndex();
    }
    Object.assign(PDL_LAYOUT, pdl.layout);
    Object.assign(PDL_SPACES, pdl.spaces);
    Object.assign(PDL_PAGES, pdl.pages);
    Object.assign(PDL_SLOTS, { 'nav.workspace': pdl.slots['nav.workspace'], 'nav.settings': pdl.slots['nav.settings'] });
    ['chat', 'system', 'plans', 'plugins', 'member'].forEach((route) => PAGES[route] = () => {});
    PLUG_ROUTES.set('plans', { space: 'workspace', item: true });
    const main = ctPages();
    CT_SHOWN[main] = true;
    go('chat');
  `);
  return { run, load };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function sourceConsole() {
  const nav = consoleNav();
  const skillFactorySource = readPlugin('skills/console/view.mjs').replace('export default function', 'skillFactory = function');
  const mcpFactorySource = readPlugin('mcp/console/view.mjs').replace('export default function', 'mcpFactory = function');
  nav.run(`
    var skillFactory, mcpFactory;
    ${skillFactorySource}
    ${mcpFactorySource}
    defineI18nPack('wsSkills', ${JSON.stringify(skillPdl.i18n)});
    defineI18nPack('wsMcp', ${JSON.stringify(mcpPdl.i18n)});
    renderCount = 0;
    render = function () { renderCount++; };
    sent = []; getQueue = []; failures = []; dialogs = [];
    function makeUi(pk, ns) {
      const api = {
        key: function (name) { return 'plugin:' + pk + '/' + name; },
        apiPath: webApiPath,
        request: function (method, path, body) {
          const rec = { method: method, path: path, body: body };
          sent.push(rec);
          if (method === 'GET') {
            rec.promise = new Promise(function (resolve) { rec.resolve = resolve; });
            getQueue.push(rec);
            return rec.promise;
          }
          return Promise.resolve(null);
        },
        fail: function (error) { failures.push(String(error && error.message || error)); },
        t: function (key) { return tc(ns + '.' + key); },
        tc: tc,
        render: function () { render(true); },
        toast: toast,
        val: val,
        save: function (p) { return p && typeof p.then === 'function' ? p : false; },
        topic: function () { return HL.topic ? { id: HL.topic.id } : null; },
        topicPath: hlTopicPath,
        refreshTopicAbout: hlAboutRead,
        dialog: function (spec) { dialogs.push(spec); dialog(spec); },
        dialogState: function () { return S.dialog; },
        syncDialog: dlgSync,
        dialogField: dlgFieldById,
        escapeHtml: h,
        resource: function (name, spec) { return hlResource(name, spec, pk); },
      };
      globalThis.pushed = function (name, change) { HL_EVENTS.dispatch(name, { data: JSON.stringify(change) }); };
      api.sourceChoices = function (spec) { return hlSourceChoiceView(api, spec); };
      return api;
    }
    skillCtl = skillFactory(makeUi('skills', 'wsSkills'));
    mcpCtl = mcpFactory(makeUi('mcp', 'wsMcp'));
    topicOne = { id: 'top_one', title: 'One', tags: [], members: [], archivedAt: null };
    topicTwo = { id: 'top_two', title: 'Two', tags: [], members: [], archivedAt: null };
    fixtureTopics([topicOne, topicTwo]);
    function capsFixture() {
      return [
        { id: 'skill:demo-skill', title: 'demo-skill', group: 'Skill', on: true, own: null },
        { id: 'mcp:demo-mcp', title: 'demo-mcp', group: '外部 MCP 服务', on: true, own: null },
        { id: 'tools:demo-tool', title: 'demo-tool', group: 'Tools', on: true, own: null },
      ];
    }
    async function openTopic(id, tab, caps) {
      const topic = id === 'top_one' ? topicOne : topicTwo;
      HL.topic = { id: id };
      const prevFetch = hlFetch;
      const aboutRow = { topic: topic, summary: '', above: [], refs: [], topicRefs: [], referencedBy: [] };
      const capsList = caps === undefined ? capsFixture() : caps;
      hlFetch = async function (method, path) {
        if (method === 'GET' && path === '/api/topics/' + id + '/about') return aboutRow;
        if (method === 'GET' && path === '/api/topics/' + id + '/caps') return capsList;
        return prevFetch.apply(this, arguments);
      };
      try {
        await Promise.all([HL_TOPIC_ABOUT.refresh(id), HL_TOPIC_CAPS.refresh(id)]);
      } finally {
        hlFetch = prevFetch;
      }
      HU.topicSet = { id: id, tab: 'caps', members: [] };
      HU.capTab = tab;
      S.dialog = { kind: 'hlTopicSet', ok: 'save' };
    }
    function resolveGet(index, value) {
      const rec = getQueue.splice(index, 1)[0];
      if (!rec) throw new Error('missing GET');
      rec.resolve(value);
    }
    skillConflict = ${JSON.stringify(skillConflict)};
    mcpSource = ${JSON.stringify(mcpSource)};
  `);
  await nav.run("openTopic('top_one', 'g:Skill')");
  return nav;
}

const skillConflict = {
  place: 'skills', name: 'demo-skill', text: 'Skill text\nsecond line', choice: null,
  upstreamVersion: 'skill-v1', availableChoices: ['keep-local', 'use-upstream'],
};
const mcpSource = {
  name: 'demo-mcp', text: 'MCP text\nsecond line', choice: null, state: 'local',
  local: true, upstream: true, upstreamVersion: 'mcp-v1',
};
const panel = (nav: Awaited<ReturnType<typeof sourceConsole>>, expression: string) => JSON.parse(nav.run('JSON.stringify(' + expression + ')'));
const sent = (nav: Awaited<ReturnType<typeof sourceConsole>>) => JSON.parse(nav.run('JSON.stringify(sent.map(function (r) { return [r.method, r.path, r.body]; }))'));

test('sourceChoices renders warning markdown, escaped rows, aligned state and action columns', () => {
  const { run } = consoleRows();
  const input = {
    id: 'choices', title: 'Sources', warning: '**careful** with sources',
    rows: [
      { id: 'a<b', title: 'Alpha <b>&', sub: 'sub <i>&', state: 'local <ok>', open: { act: 'openA', args: { id: 'a<b' } }, actions: [] },
      { id: 'b', title: 'Beta', open: { act: 'openB', args: { id: 'b' } }, actions: [{ label: 'Keep <local>', act: 'pick', args: { id: 'b', i: 0 } }] },
      { id: 'c', title: 'Gamma', state: '', actions: [
        { label: 'Use', act: 'pick', args: { id: 'c', i: 0 } },
        { label: 'Clear', act: 'pick', args: { id: 'c', i: 1 } },
      ] },
    ],
  };
  const html = run('PDL_COMPONENTS.sourceChoices(' + JSON.stringify(input) + ')') as string;
  assert.match(html, /<section class="section"/);
  assert.match(html, /<h2 class="section-title">Sources<\/h2>/);
  assert.match(html, /<div class="prose vw-md">[\s\S]*<b>careful<\/b>/);
  assert.match(html, /data-cols style="--lr-cols:[^"]*;--lr-ctls:[^"]*"/);
  assert.match(html, /Alpha &lt;b&gt;&amp;/);
  assert.match(html, /sub &lt;i&gt;&amp;/);
  assert.match(html, /local &lt;ok&gt;/);
  assert.match(html, /Keep &lt;local&gt;/);
  assert.match(html, /data-act="openA"/);
  assert.match(html, /data-id="a&lt;b"/);
  assert.equal((html.match(/data-w="state"/g) || []).length, 3);
  assert.equal((html.match(/<span class="lr-col lr-ctl/g) || []).length, 6);
  assert.equal((html.match(/data-act="pick"/g) || []).length, 3);

  const warningOnly = run('PDL_COMPONENTS.sourceChoices({ title: "Sources", warning: "warn", rows: [] })') as string;
  assert.match(warningOnly, /<section class="section"/);
  assert.match(warningOnly, /prose vw-md/);
  assert.doesNotMatch(warningOnly, /lr-list/);
  assert.equal(run('PDL_COMPONENTS.sourceChoices({ title: "Sources", rows: [] })'), '');
  assert.equal(run('PDL_COMPONENTS.sourceChoices(null)'), '');
});

test('source panels stay on their own capability group tabs and warning-only MCP stays visible without an MCP cap', async () => {
  const nav = await sourceConsole();
  nav.run('skillCtl.models.hlSkillSources(); mcpCtl.models.hlMcpSources();');
  assert.equal(nav.run('sent.length'), 2, 'both models load on first use');
  nav.run('resolveGet(0, [skillConflict]); resolveGet(0, { warning: "", sources: [mcpSource] });');
  await flush();

  nav.run('HU.capTab = "g:Skill"');
  assert.ok(panel(nav, 'skillCtl.models.hlSkillSources().panel'));
  assert.equal(panel(nav, 'mcpCtl.models.hlMcpSources().panel'), null);

  nav.run('HU.capTab = "g:外部 MCP 服务"');
  assert.equal(panel(nav, 'skillCtl.models.hlSkillSources().panel'), null);
  assert.ok(panel(nav, 'mcpCtl.models.hlMcpSources().panel'));

  nav.run('HU.capTab = "g:Tools"');
  assert.equal(panel(nav, 'skillCtl.models.hlSkillSources().panel'), null);
  assert.equal(panel(nav, 'mcpCtl.models.hlMcpSources().panel'), null);

  await nav.run('openTopic("top_one", "", [])');
  nav.run('pushed("mcp.sources", { op: "replace", scope: "top_one", items: [{ warning: "upstream unavailable", sources: [] }] })');
  await flush();
  assert.equal(nav.run('getQueue.length'), 0, 'the pushed sources are shown without a read');
  const warningPanel = panel(nav, 'mcpCtl.models.hlMcpSources().panel');
  assert.equal(warningPanel.warning, 'upstream unavailable');
  assert.deepEqual(warningPanel.rows, []);
});

test('loads on demand, keeps each topic apart, and takes what is pushed for the topic shown', async () => {
  const nav = await sourceConsole();
  assert.equal(nav.run('sent.length'), 0);
  nav.run('skillCtl.models.hlSkillSources()');
  assert.equal(nav.run('sent.length'), 1);
  assert.match(nav.run('sent[0].path'), /^\/api\/topics\/top_one\/skills\/conflicts$/);
  nav.run('skillCtl.models.hlSkillSources()');
  assert.equal(nav.run('sent.length'), 1, 'a read on its way is not asked again');
  nav.run('pushed("skills.conflicts", { op: "replace", scope: "top_one", items: [[skillConflict]] })');
  nav.run('resolveGet(0, [])');
  await flush();
  assert.ok(panel(nav, 'skillCtl.models.hlSkillSources().panel'), 'a push during the read is kept over the older read');

  await nav.run('openTopic("top_two", "g:Skill")');
  assert.equal(panel(nav, 'skillCtl.models.hlSkillSources().panel'), null);
  assert.equal(nav.run('sent.length'), 2);
  assert.match(nav.run('sent[1].path'), /^\/api\/topics\/top_two\/skills\/conflicts$/);
  nav.run('resolveGet(0, [{ ...skillConflict, name: "two-skill" }])');
  await flush();
  assert.equal(panel(nav, 'skillCtl.models.hlSkillSources().panel').rows[0].title, 'two-skill');

  nav.run('pushed("skills.conflicts", { op: "replace", scope: "top_one", items: [[]] })');
  assert.equal(panel(nav, 'skillCtl.models.hlSkillSources().panel').rows[0].title, 'two-skill', 'another topic\'s push leaves this one');
  nav.run('pushed("skills.conflicts", { op: "replace", scope: "top_two", items: [[{ ...skillConflict, name: "pushed-skill" }]] })');
  assert.equal(panel(nav, 'skillCtl.models.hlSkillSources().panel').rows[0].title, 'pushed-skill');
  assert.equal(nav.run('sent.length'), 2, 'pushes are never followed by a read');
  assert.deepEqual(nav.run('JSON.stringify(failures)'), '[]');
});

test('skill and MCP picks post exact bodies and show the choice pushed back', async () => {
  const nav = await sourceConsole();
  nav.run('skillCtl.models.hlSkillSources(); mcpCtl.models.hlMcpSources();');
  nav.run('resolveGet(0, [skillConflict]); resolveGet(0, { warning: "", sources: [mcpSource] });');
  await flush();

  const initialSkill = panel(nav, 'skillCtl.models.hlSkillSources().panel');
  assert.deepEqual(initialSkill.rows[0].actions.map((x: any) => x.label), ['忽略，保留本地', '改用上游']);
  await nav.run('skillCtl.actions.hlSkillPick({ id: "skills:demo-skill", i: 0 })');
  await flush();
  assert.deepEqual(sent(nav).at(-1), ['POST', '/api/topics/top_one/skills/conflict', { place: 'skills', name: 'demo-skill', choice: 'keep-local', upstreamVersion: 'skill-v1' }]);

  nav.run('pushed("skills.conflicts", { op: "replace", scope: "top_one", items: [[{ ...skillConflict, choice: "keep-local" }]] })');
  await flush();
  const kept = panel(nav, 'skillCtl.models.hlSkillSources().panel');
  assert.equal(kept.rows[0].state, '已保留本地');
  assert.deepEqual(kept.rows[0].actions.map((x: any) => x.label), ['改用上游', '清除选择']);

  await nav.run('skillCtl.actions.hlSkillPick({ id: "skills:demo-skill", i: 0 })');
  await flush();
  assert.deepEqual(sent(nav).at(-1), ['POST', '/api/topics/top_one/skills/conflict', { place: 'skills', name: 'demo-skill', choice: 'use-upstream' }]);
  nav.run('pushed("skills.conflicts", { op: "replace", scope: "top_one", items: [[{ ...skillConflict, choice: "use-upstream" }]] })');
  await flush();
  await nav.run('skillCtl.actions.hlSkillPick({ id: "skills:demo-skill", i: 1 })');
  await flush();
  assert.deepEqual(sent(nav).at(-1), ['POST', '/api/topics/top_one/skills/conflict', { place: 'skills', name: 'demo-skill', choice: null }]);

  nav.run('getQueue.length = 0; HU.capTab = "g:外部 MCP 服务"');
  const initialMcp = panel(nav, 'mcpCtl.models.hlMcpSources().panel');
  assert.deepEqual(initialMcp.rows[0].actions.map((x: any) => x.label), ['忽略，保留本地', '改用上游']);
  await nav.run('mcpCtl.actions.hlMcpPick({ id: "demo-mcp", i: 0 })');
  await flush();
  assert.deepEqual(sent(nav).at(-1), ['POST', '/api/topics/top_one/mcp/conflict', { name: 'demo-mcp', choice: 'keep-local', upstreamVersion: 'mcp-v1' }]);
  nav.run('pushed("mcp.sources", { op: "replace", scope: "top_one", items: [{ warning: "", sources: [{ ...mcpSource, choice: "keep-local", state: "kept" }] }] })');
  await flush();
  const mcpKept = panel(nav, 'mcpCtl.models.hlMcpSources().panel');
  assert.equal(mcpKept.rows[0].state, 'kept');
  assert.deepEqual(mcpKept.rows[0].actions.map((x: any) => x.label), ['改用上游', '清除选择']);
});

test('detail dialogs use gotIt acknowledgement and dialogSubmit closes them without reopening', async () => {
  const nav = await sourceConsole();
  nav.run('skillCtl.models.hlSkillSources()');
  nav.run('resolveGet(0, [skillConflict])');
  await flush();
  nav.run('skillCtl.actions.hlSkillOpen({ id: "skills:demo-skill" })');
  assert.equal(nav.run('dialogs.length'), 1);
  assert.equal(nav.run('dialogs[0].ok'), '知道了');
  assert.equal(nav.run('dialogs[0].ack'), true);
  assert.equal(nav.run('Object.hasOwn(dialogs[0], "on")'), false);
  assert.equal(nav.run('S.dialog && S.dialog.title'), 'demo-skill');
  nav.run('dialogSubmit()');
  assert.equal(nav.run('S.dialog'), null);
  assert.equal(nav.run('renderCount > 0'), true);
});

test('a pending dialog retries only while its contributing fragment is still mounted', async () => {
  const nav = await sourceConsole();
  nav.run(`
    const owner = { aborted: false };
    let failSave;
    dialog({ ok: 'Save', signal: owner, on() { return new Promise((resolve, reject) => { failSave = reject; }); } });
  `);
  const pending = nav.run('dialogSubmit()');
  nav.run('failSave(new Error("conflict"))');
  await pending;
  assert.equal(nav.run('S.dialog.error'), 'conflict');
  const retry = nav.run('dialogSubmit()');
  nav.run('owner.aborted = true; failSave(new Error("gone"));');
  await retry;
  assert.equal(nav.run('S.dialog'), null);
});

test('archived topics keep rows and detail actions but offer no source picks', async () => {
  const nav = await sourceConsole();
  await nav.run('topicOne.archivedAt = 123; fixtureTopics([topicOne, topicTwo]); openTopic("top_one", "g:Skill");');
  nav.run('skillCtl.models.hlSkillSources()');
  nav.run('resolveGet(0, [skillConflict])');
  await flush();
  const archivedPanel = panel(nav, 'skillCtl.models.hlSkillSources().panel');
  assert.equal(archivedPanel.rows.length, 1);
  assert.deepEqual(archivedPanel.rows[0].actions, []);
  assert.ok(archivedPanel.rows[0].open.act);
  const before = sent(nav).length;
  nav.run('skillCtl.actions.hlSkillPick({ id: "skills:demo-skill", i: 0 })');
  assert.equal(sent(nav).length, before, 'there is no option index to post in the archived state');
  nav.run('skillCtl.actions.hlSkillOpen({ id: "skills:demo-skill" })');
  assert.equal(nav.run('S.dialog && S.dialog.title'), 'demo-skill');
});

test('skills and MCP PDL fragments pass plugin public-boundary validation', () => {
  const nav = consoleNav();
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(pdlPluginRejects(' + JSON.stringify(skillPdl) + ', "skills"))')), []);
  assert.deepEqual(JSON.parse(nav.run('JSON.stringify(pdlPluginRejects(' + JSON.stringify(mcpPdl) + ', "mcp"))')), []);
});
