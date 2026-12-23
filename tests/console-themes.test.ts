import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createContext, Script } from 'node:vm';
import JSZip from 'jszip';
import { testDirectory, testHost } from './helpers.ts';

async function api(baseUrl: string, path: string, method = 'GET', body?: unknown) {
  const headers: Record<string, string> = { origin: baseUrl };
  let payload: string | undefined;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const response = await fetch(baseUrl + path, { method, headers, body: payload });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

test('console theme persistence, inspect, copy-on-write edit, entryOps, activate and SSE events work end-to-end', async () => {
  const t = await testHost();
  const baseUrl = t.host.url;
  const pushed: Array<{ op: string; items: Array<{ themes: { active: string } | null }> }> = [];
  t.watchPush('console.themes', (change) => pushed.push(change as typeof pushed[number]));

  // Initial read is null (default built-in theme).
  const initial = await api(baseUrl, '/api/console/themes');
  assert.equal(initial.status, 200);
  assert.equal(initial.body.themes, null);

  // Inspect summary & slots (including registered plugins like ops / schedule / inbox).
  const summary = await api(baseUrl, '/api/console/themes/inspect');
  assert.equal(summary.status, 200);
  assert.equal(summary.body.active, 'sys:1');
  assert.equal(summary.body.isCustom, false);
  assert.ok(summary.body.packs.some((p: { id: string; builtin: boolean }) => p.id === 'default' && p.builtin));

  const slots = await api(baseUrl, '/api/console/themes/inspect?section=slots');
  assert.equal(slots.status, 200);
  assert.ok(slots.body.slots['panel.tools'], 'panel.tools slot exists');
  assert.ok(slots.body.slots['nav.workspace'], 'nav.workspace slot exists');
  const opsEntry = slots.body.slots['panel.tools'].kids.find((k: { id: string }) => k.id === 'plugin:ops/panel.ops.topic');
  assert.ok(opsEntry, 'ops workbench entry is registered in panel.tools');
  assert.equal(opsEntry.open?.page, 'ops', 'ops entry links to standalone ops page');
  assert.notEqual(opsEntry.title, 't:ops.workbench', 'ops title is localized');

  // Copy-on-write edit on read-only system theme: style + tokens + entryOps (move ops to nav.workspace, rebind inbox).
  const edit = await api(baseUrl, '/api/console/themes/edit', 'POST', {
    name: '暖色测试',
    style: { readSize: '16', radius: 'round' },
    tokens: { light: { accent: '#b85038' } },
    entryOps: [
      { op: 'move', id: 'plugin:ops/panel.ops.topic', toSlot: 'nav.workspace' },
      { op: 'open', id: 'plugin:inbox/open', target: 'main' },
    ],
  });
  assert.equal(edit.status, 200);
  assert.equal(edit.body.created, true);
  assert.equal(edit.body.theme.name, '暖色测试');
  // Verify persisted state on host and base snapshot auto-filled; the page is pushed the same document it would read.
  const persisted = await api(baseUrl, '/api/console/themes');
  assert.deepEqual(pushed.at(-1), { op: 'upsert', items: [persisted.body] });
  assert.equal(persisted.status, 200);
  assert.equal(persisted.body.themes.active, edit.body.active);
  assert.equal(persisted.body.themes.customs.length, 1);
  const saved = persisted.body.themes.customs[0];
  assert.equal(saved.full.style.readSize, '16');
  assert.equal(saved.full.tokens.cream.light.accent, '#b85038');
  assert.ok(saved.base.slots['nav.workspace'], 'base snapshot captured nav.workspace');
  assert.ok(saved.base.slots['panel.tools'], 'base snapshot captured panel.tools');

  // Verify inspect now shows ops inside nav.workspace and inbox opening in main (cover, not float).
  const slotsAfter = await api(baseUrl, '/api/console/themes/inspect?section=slots&id=nav.workspace');
  assert.equal(slotsAfter.status, 200);
  const movedOps = slotsAfter.body.slot.kids.find((k: { id: string }) => k.id === 'plugin:ops/panel.ops.topic');
  assert.ok(movedOps, 'ops moved into nav.workspace');
  const inboxEntry = slotsAfter.body.slot.kids.find((k: { id: string }) => k.id === 'plugin:inbox/open');
  assert.equal(inboxEntry.open.anchor, 'main');
  assert.equal(inboxEntry.open.as, 'cover');

  // Reject LAYER_DERIVED token override.
  const badTok = await api(baseUrl, '/api/console/themes/edit', 'POST', {
    tokens: { light: { 'bg-hover': '#111111' } },
  });
  assert.equal(badTok.status, 400);

  // Reject invalid entryOps: action-only entry into accepts:'page' slot, and non-popup entry as float.
  const badMove = await api(baseUrl, '/api/console/themes/edit', 'POST', {
    entryOps: [{ op: 'move', id: 'new', toSlot: 'panel.tools' }],
  });
  assert.equal(badMove.status, 400);
  const badFloat = await api(baseUrl, '/api/console/themes/edit', 'POST', {
    entryOps: [{ op: 'open', id: 'plugin:ops/panel.ops.topic', target: 'float' }],
  });
  assert.equal(badFloat.status, 400);

  // Switch back to built-in system theme.
  const back = await api(baseUrl, '/api/console/themes/activate', 'POST', { id: 'sys:2' });
  assert.equal(back.status, 200);
  assert.equal(back.body.active, 'sys:2');

  // Reject invalid activate id.
  const badAct = await api(baseUrl, '/api/console/themes/activate', 'POST', { id: 'no-such-theme' });
  assert.equal(badAct.status, 404);

  // Verify approval policies for member callers.
  const member = t.members.save({ name: 'Tester', handle: 'tester', adapter: 'echo' });
  const topic = t.topics.create({ title: '外观测试' });
  const caller = { kind: 'member' as const, member, topicId: topic.id };
  const entry = t.host.runtime.get('entry');
  const editPrep = entry.prepare('console.theme_edit', { style: { readSize: '17' } }, caller);
  assert.equal(editPrep.needsApproval, true);
  assert.ok(editPrep.standing, 'console.theme_edit can be loosened to standing permission');

  const packPrep = entry.prepare('console.theme_pack_install', { path: '/tmp/nonexistent.zip' }, caller);
  assert.equal(packPrep.needsApproval, true);
  assert.equal(packPrep.standing, undefined, 'console.theme_pack_install is owner-only (loosen: owner)');
});

test('a workbench entry links to the page its view names, or to the one named like it, and to no other', async () => {
  const t = await testHost();
  const board = { 'share.page': { route: 'board', space: 'workspace', page: true, blocks: [] } };
  const view = (id: string, page?: string) => ({ id, title: id, places: ['panel' as const], ...(page && { page }) });
  const cases: Record<string, { topicViews: ReturnType<typeof view>[]; views: Record<string, Record<string, unknown>>; open: object }> = {
    /* One panel and one page of its own: two different things until the plugin says otherwise. */
    apart: { topicViews: [view('apart.share')], views: board, open: { node: 'apart.share' } },
    named: { topicViews: [view('named.share', 'board')], views: board, open: { page: 'board', node: 'named.share' } },
    /* A page nobody declares is no link. */
    missing: { topicViews: [view('missing.share', 'nowhere')], views: board, open: { node: 'missing.share' } },
    alike: { topicViews: [view('board')], views: board, open: { page: 'board', node: 'board' } },
  };
  for (const [name, { topicViews, views }] of Object.entries(cases)) {
    await t.host.runtime.load({
      name,
      start(ctx) {
        ctx.when('console', (console) => console.register(ctx.name, {
          topicViews, views: { ...views, ...Object.fromEntries(topicViews.map(({ id }) => [id, { blocks: [] }])) },
        }));
      },
    });
  }
  const { body } = await api(t.host.url, '/api/console/themes/inspect?section=slots&id=panel.tools');
  for (const [name, { topicViews, open }] of Object.entries(cases)) {
    const entry = body.slot.kids.find((kid: { id: string }) => kid.id === `plugin:${name}/panel.${topicViews[0]!.id}`);
    assert.deepEqual(entry.open, open, name);
  }
});

test('console theme packs support zip upload, asset serving, export, activation, and uninstall fallback', async () => {
  const t = await testHost();
  const baseUrl = t.host.url;
  const packEvents: Array<{ op: string; items?: Array<{ id: string }>; ids?: string[] }> = [];
  t.watchPush('console.theme_packs', (change) => packEvents.push(change as typeof packEvents[number]));

  // Build a valid full theme pack zip with manifest, component CSS/JS, and asset.
  const zip = new JSZip();
  zip.file('ocean-pack/theme.yaml', [
    'id: ocean-pack',
    'name: Ocean Pack',
    'version: "1.2.0"',
    'contractVersion: "0.4.0"',
    'assets:',
    '  brand.mark:',
    '    type: image',
    '    mime: image/svg+xml',
    '    src: assets/mark.svg',
    'pdl:',
    '  tokens:',
    '    base:',
    '      --accent: "#1b6ca8"',
  ].join('\n'));
  zip.file('ocean-pack/components/extra/badge.css', '.ocean-badge { color: #1b6ca8; }');
  zip.file('ocean-pack/components/extra/badge.js', '/* ocean custom component */');
  zip.file('ocean-pack/assets/mark.svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  const zipBytes = await zip.generateAsync({ type: 'nodebuffer' });

  // Upload zip via browser upload route.
  const uploadRes = await fetch(baseUrl + '/api/console/theme-packs/upload', {
    method: 'POST',
    headers: {
      origin: baseUrl,
      'content-type': 'application/octet-stream',
      'x-filename': encodeURIComponent('ocean-pack.zip'),
    },
    body: new Uint8Array(zipBytes),
  });
  assert.equal(uploadRes.status, 200);
  const uploaded = await uploadRes.json() as { id: string; pack: { name: string } };
  assert.equal(uploaded.id, 'ocean-pack');
  assert.equal(uploaded.pack.name, 'Ocean Pack');

  // List & read pack: the installed pack was pushed as the row the list returns.
  const list = await api(baseUrl, '/api/console/theme-packs');
  assert.equal(list.status, 200);
  assert.deepEqual(packEvents.at(-1), { op: 'upsert', items: [list.body.find((p: { id: string }) => p.id === 'ocean-pack')] });

  const read = await api(baseUrl, '/api/console/theme-packs/ocean-pack');
  assert.equal(read.status, 200);
  assert.equal(read.body.components.extra.css[0], '.ocean-badge { color: #1b6ca8; }');
  assert.equal(read.body.components.extra.js[0], '/* ocean custom component */');
  assert.equal(read.body.assets['brand.mark'].src, '/api/console/theme-packs/ocean-pack/asset/assets%2Fmark.svg');

  // Serve asset & reject traversal.
  const assetRes = await fetch(baseUrl + read.body.assets['brand.mark'].src);
  assert.equal(assetRes.status, 200);
  assert.match(await assetRes.text(), /<svg/);
  const badAsset = await fetch(baseUrl + '/api/console/theme-packs/ocean-pack/asset/' + encodeURIComponent('../themes.json'));
  assert.equal(badAsset.status, 400);

  // Export pack as zip.
  const exportRes = await fetch(baseUrl + '/api/console/theme-packs/ocean-pack/export');
  assert.equal(exportRes.status, 200);
  const exportedZip = await JSZip.loadAsync(Buffer.from(await exportRes.arrayBuffer()));
  assert.ok(exportedZip.file('theme.yaml'));

  // Activate pack, then remove it and verify active falls back to sys1.
  const act = await api(baseUrl, '/api/console/themes/activate', 'POST', { id: 'pkg:ocean-pack' });
  assert.equal(act.status, 200);
  assert.equal(act.body.active, 'pkg:ocean-pack');

  const del = await api(baseUrl, '/api/console/theme-packs/ocean-pack', 'DELETE');
  assert.equal(del.status, 200);
  assert.deepEqual(packEvents.at(-1), { op: 'remove', ids: ['ocean-pack'] });
  const afterDel = await api(baseUrl, '/api/console/themes');
  assert.equal(afterDel.body.themes.active, 'sys:1');

  // Install from a local directory via console.theme_pack_install.
  const dir = testDirectory('theme-pack-dir');
  fs.writeFileSync(join(dir, 'theme.json'), JSON.stringify({ id: 'dir-pack', name: 'Dir Pack', version: '1.0.0', pdl: {} }));
  const dirInstall = await api(baseUrl, '/api/console/theme-packs/install', 'POST', { path: dir, activate: true });
  assert.equal(dirInstall.status, 200);
  assert.equal(dirInstall.body.kind, 'pack');
  assert.equal(dirInstall.body.id, 'dir-pack');
  assert.equal(dirInstall.body.activated, true);
  assert.equal((await api(baseUrl, '/api/console/themes')).body.themes.active, 'pkg:dir-pack');
});

test('theme calculator structure tab localizes titles, deduplicates panel hosts, moves entries across containers, and preserves float open mode', () => {
  const consoleRoot = new URL('../console/', import.meta.url);
  const read = (rel: string) => fs.readFileSync(new URL(rel, consoleRoot), 'utf8');
  const theme = JSON.parse(read('theme/theme.json'));
  const tokens = JSON.parse(read('theme/tokens.json'));

  const prefs = new Map<string, string>();
  const ctx = createContext({
    console,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Map,
    Set,
    RegExp,
    Error,
    Promise,
    setTimeout,
    clearTimeout,
    CSS: { escape: (s: string) => s },
    localStorage: {
      getItem: (k: string) => prefs.get(k) ?? null,
      setItem: (k: string, v: string) => prefs.set(k, String(v)),
      removeItem: (k: string) => prefs.delete(k),
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => '#a9624a' }),
    document: {
      documentElement: {
        style: { setProperty() {}, removeProperty() {} },
        dataset: {},
        getAttribute: () => null,
        setAttribute() {},
        removeAttribute() {},
      },
      body: { classList: { toggle() {}, remove() {}, add() {} }, appendChild() {}, insertAdjacentHTML() {} },
      head: { appendChild() {} },
      addEventListener() {},
      createElement: () => ({ style: {}, setAttribute() {}, remove() {} }),
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    window: { addEventListener() {} },
    location: { reload() {}, hash: '' },
    render: () => {},
    popRefresh: () => {},
    undoShow: () => {},
    navStale: () => {},
    renderForget: () => {},
    ctPages: () => 'main',
    REGION_TABS: { panel: { visible: () => true, exists: () => true } },
    ENGINE_PARTS: {
      panelEntries: () => [{ id: 'ws.files', title: 't:hl.pdl.s082', icon: 'file', open: { page: 'ws.files', node: 'files' } }],
    },
    VIEW_ENTRIES: new Map(),
    PAGES: { ops: () => 'ops-page', schedule: () => 'schedule-page' },
    pagesOpen: (page: string) => { ctx.__openedPage = page; },
    navOpen: (spec: unknown) => { ctx.__openedNav = spec; },
    navFrameAt: () => null,
    navReset: () => {},
    ctNode: (k: string) => k === 'main' || k === 'panel' || k === 'nav',
    ctParent: () => null,
    ctAnc: () => ['main'],
    plugOn: () => true,
    pdlPluginNeed: () => {},
    pdlViewTree: () => ({}),
    navSnapshot: () => ({}),
    space: () => 'workspace',
    treeMatch: () => {},
    FOLD_TREE: 'tree:',
    EDGE_DRAG: [],
    POPUPS: {},
    MENU_FNS: {},
    CHANGES: {},
    INPUTS: {},
    SET_AFTER: {},
    RESETS: {},
    ENT: {},
    DIALOGS: {},
    A: { themeFlip() {} },
    onStart: () => {},
    onRender: () => {},
    beforeRender: () => {},
    srow: (label: string, trail: string) => `<div class="srow" data-label="${label}">${trail}</div>`,
    pick: (id: string, opts: Array<{ v: string; label: string }>, val: string, _lbl: string, act: string, data: string, extra?: { prefix?: string; disabled?: boolean; tip?: string }) =>
      `<select id="${id}" data-change="${act}" data-val="${val}"${extra?.prefix ? ` data-prefix="${extra.prefix}"` : ''}${extra?.disabled ? ' disabled' : ''}${extra?.tip ? ` data-tip="${extra.tip}"` : ''}${data}>${opts.map((o) => `<option value="${o.v}">${o.label}</option>`).join('')}</select>`,
    sw: (_on: boolean, act: string, data: string, _label: string, off?: boolean) => `<input type="checkbox" data-act="${act}"${data}${off ? ' disabled' : ''}>`,
    muted: (t: string) => `<span>${t}</span>`,
    helpTip: () => '',
    btn: (l: string, o?: { iconOnly?: boolean; data?: string }) => (o?.iconOnly ? `<button aria-label="${l}"${o.data ?? ''}></button>` : `<button>${l}</button>`),
    MENU_DECL: ' data-menu-decl',
    moreBtn: () => '',
    seg: () => '<div></div>',
    ltree: () => '<div></div>',
    icon: () => '',
    twisty: () => '',
    dialogHtml: (o: { body: string }) => o.body,
    argAttrs: () => '',
    h: (s: unknown) => String(s ?? ''),
    __openedPage: null as string | null,
    __openedNav: null as unknown,
  });

  const load = (rel: string) => new Script(read(rel), { filename: rel }).runInContext(ctx);
  load('pdl/engine/i18n.js');
  load('pdl/engine/core.js');
  load('pdl/engine/theme.js');
  load('pdl/engine/pdl-view.js');
  load('pdl/engine/pdl.js');
  load('pdl/engine/tree.js');
  load('pdl/engine/pdl-doc.js');
  load('pdl/library/theme-calculator.js');

  new Script(`
    ENGINE_PARTS.panelEntries = () => [{ id: 'ws.files', title: 't:hl.pdl.s082', icon: 'file', open: { page: 'ws.files', node: 'files' } }];
    PAGES.ops = () => 'ops-page';
    pagesOpen = (page) => { __openedPage = page; };
    S.plugins.demo = { installed: true, on: true };
    defineI18n('zh', ${JSON.stringify(theme.i18n.zh)});
    defineI18n('zh', { ops: { workbench: '运维' }, inbox: { title: '收件箱' } });
    pdlThemeLoad(${JSON.stringify(Object.assign({}, tokens, theme.pdl))}, { id: 'default', name: 'hostlet', version: '1', contractVersion: '0.4.0' });
    pdlBaseTake();
    pdlRegister({
      inserts: [
        { id: 'panel.ops.topic', anchor: 'panel.tools', at: 'inside', node: { title: 't:ops.workbench', icon: 'pulse', open: { page: 'ops', node: 'ops.topic' } } },
        { id: 'open', anchor: 'nav.workspace', at: 'inside', node: { title: 't:inbox.title', icon: 'inbox', open: { node: 'inbox.drawer', as: 'float' } } }
      ],
      views: { 'ops.topic': { blocks: [] }, 'inbox.drawer': { popup: 'inbox.drawer', blocks: [] } }
    }, 'demo', { installed: true, on: true });
    pdlDocBoot();
  `).runInContext(ctx);

  // 1. Structure tab for `panel`: localized titles, no `t:...`, no duplicate calcHostsHtml, has container mover.
  const panelHtml = new Script(`S.folds = {}; S.calc.tab = 'tree'; S.calc.ct = 'panel'; calcTreeHtml();`).runInContext(ctx) as string;
  assert.ok(!panelHtml.includes('t:ops.workbench'), 'ops title must be translated, not raw i18n key');
  assert.ok(!panelHtml.includes('t:hl.pdl.s082'), 'files title must be translated, not raw i18n key');
  assert.ok(!panelHtml.includes('t:hl.pdl.s022'), 'container labels must be translated, not raw i18n key');
  assert.ok(!panelHtml.includes('t:hl.pdl.s089'), 'workbench container label must be translated');
  assert.ok(panelHtml.includes('data-label="运维"'), 'renders localized 运维');
  const opsMenu = new Script(`Object.keys(MENU_LIVE).map(function (k) { return MENU_LIVE[k]; }).find(function (items) { return items.some(function (it) { return it.act === 'calcEntryMoveTo' && it.data.id === 'plugin:demo/panel.ops.topic'; }); })`).runInContext(ctx) as { label: string; data: { to: string } }[];
  assert.ok(opsMenu, 'offers a move menu for the entry');
  assert.ok(opsMenu.some((it) => it.data.to === 'nav.workspace'), 'move menu lists the conversation sidebar');
  assert.ok(!opsMenu.some((it) => it.data.to === 'panel.tools'), 'move menu leaves out the current container');
  assert.ok(panelHtml.includes('aria-label="移到其他容器"'), 'move is an icon button labelled for its action');
  assert.match(panelHtml, /id="calc-trig-plugin:demo\/panel\.ops\.topic" data-change="" data-val="panel" disabled data-tip="打开位置 · 容器已开启「强制」/, 'forced entry shows the same select, disabled, with the enforced target');
  assert.ok(!panelHtml.includes('开在这里的按钮'), 'does not duplicate panel entries under opensHere');

  // 2. Move ops from panel.tools to nav.workspace via the move menu, then click -> opens standalone ops page!
  new Script(`
    A.calcEntryMoveTo({ id: 'plugin:demo/panel.ops.topic', to: 'nav.workspace' });
    pdlOpenSpec({ ref: 'plugin:demo/panel.ops.topic' });
  `).runInContext(ctx);
  assert.equal(new Script(`pdlSlotOf('plugin:demo/panel.ops.topic')`).runInContext(ctx), 'nav.workspace');
  assert.equal(ctx.__openedPage, 'ops', 'moving ops to nav.workspace opens standalone ops page in main');

  // 3. Structure tab for `nav`: inbox displays `float` (not Follow container), and switching to main clears `as: float`.
  const navHtml = new Script(`S.calc.ct = 'nav'; calcTreeHtml();`).runInContext(ctx) as string;
  assert.ok(navHtml.includes('id="calc-trig-plugin:demo/open" data-change="calcTrigTo" data-val="float"'), 'inbox shows float as selected open mode');
  assert.ok(navHtml.includes('<option value="float">浮窗</option>'), 'float option is offered for popup view');
  new Script(`
    CHANGES.calcTrigTo({ target: { dataset: { id: 'plugin:demo/open' }, value: 'main' } });
  `).runInContext(ctx);
  const inboxOpen = new Script(`pdlOpenOf('plugin:demo/open')`).runInContext(ctx) as { as: string; target: string };
  assert.equal(inboxOpen.as, 'cover', 'rebind from float to main clears float');
  assert.equal(inboxOpen.target, 'main');
  // Switch back to float cleanly.
  new Script(`
    CHANGES.calcTrigTo({ target: { dataset: { id: 'plugin:demo/open' }, value: 'float' } });
  `).runInContext(ctx);
  const inboxFloatAgain = new Script(`pdlOpenOf('plugin:demo/open')`).runInContext(ctx) as { as: string; target: string | null };
  assert.equal(inboxFloatAgain.as, 'float');
  assert.equal(inboxFloatAgain.target, null);

  // 4. Container Force switch is enabled even when nav uses default open target (main),
  // and enforces priority: container force > entry own open (float) > container default.
  assert.ok(!navHtml.includes('data-act="calcCtForce" data-kind="slot" data-id="nav.workspace" disabled'), 'force switch on nav is enabled by default');
  new Script(`A.calcCtForce({ kind: 'slot', id: 'nav.workspace' });`).runInContext(ctx);
  const forcedInbox = new Script(`pdlOpenOf('plugin:demo/open')`).runInContext(ctx) as { as: string; target: string; forced: boolean };
  assert.equal(forcedInbox.forced, true);
  assert.equal(forcedInbox.target, 'main', 'container force overrides entry own float declaration');
  // Turning Force back off restores entry own float declaration.
  new Script(`A.calcCtForce({ kind: 'slot', id: 'nav.workspace' });`).runInContext(ctx);
  const unforcedInbox = new Script(`pdlOpenOf('plugin:demo/open')`).runInContext(ctx) as { as: string; target: string | null; forced: boolean };
  assert.equal(unforcedInbox.forced, false);
  assert.equal(unforcedInbox.as, 'float', 'disabling container force restores entry own open mode');
});

test('boot THEME_DOCS.read migrates existing browser pdl-themes-v1 into host once when host has no themes yet', async () => {
  const consoleRoot = new URL('../console/', import.meta.url);
  const read = (rel: string) => fs.readFileSync(new URL(rel, consoleRoot), 'utf8');
  const existing = {
    active: 'c1001',
    customs: [{ id: 'c1001', name: '我的老主题', skin: 'default', palette: 'cream', full: { style: { readSize: '16' } }, base: { v: 5, slots: {}, views: {} } }],
  };
  const prefs = new Map<string, string>([['pdl:pdl-themes-v1', JSON.stringify(existing)]]);
  let hostThemes: unknown = null;
  let putCalls = 0;

  const ctx = createContext({
    console,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Map,
    Set,
    Promise,
    URL,
    URLSearchParams,
    location: { hash: '' },
    history: { replaceState() {} },
    window: { addEventListener() {} },
    document: { addEventListener() {} },
    localStorage: {
      getItem: (k: string) => prefs.get(k) ?? null,
      setItem: (k: string, v: string) => prefs.set(k, String(v)),
      removeItem: (k: string) => prefs.delete(k),
    },
    PDL_PREF_PREFIX: 'pdl:',
    store: {
      get: (k: string, d: unknown) => {
        const raw = prefs.get('pdl:' + k);
        return raw == null ? d : JSON.parse(raw);
      },
      set: (k: string, v: unknown) => prefs.set('pdl:' + k, JSON.stringify(v)),
    },
    pdlClone: <T>(v: T): T => JSON.parse(JSON.stringify(v)),
    hlFetch: async (method: string, path: string, body?: unknown) => {
      if (method === 'GET' && path === '/api/console/themes') return { themes: hostThemes };
      if (method === 'PUT' && path === '/api/console/themes') {
        putCalls += 1;
        hostThemes = body;
        return body;
      }
      return {};
    },
    hlFail: () => {},
    tc: (k: string) => k,
    referenceLabelTarget: () => null,
    referenceLabelMount: () => {},
    REFERENCE_LABEL_SELECTOR: '',
    MD_REF: {},
    OWN: {},
    treeMatch: () => {},
    THEME_DOCS: null as unknown,
    THEME_PACKS: null as unknown,
    A: {},
    onStart: () => {},
    hlLoadShared: () => {},
    hlListen: () => {},
    applyThemeVals: () => {},
    applyAssets: () => {},
    openAddress: () => {},
    hlTakeViewerQuote: () => null,
  });

  new Script(read('app/boot.js'), { filename: 'app/boot.js' }).runInContext(ctx);

  // First boot: host returns null -> local pdl-themes-v1 is written to host and cleared from localStorage.
  const first = await new Script(`THEME_DOCS.read()`).runInContext(ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(first)), existing);
  assert.equal(putCalls, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(hostThemes)), existing);
  assert.equal(prefs.has('pdl:pdl-themes-v1'), false, 'local key removed after one-time migration');

  // Second boot: reads directly from host without writing again.
  const second = await new Script(`THEME_DOCS.read()`).runInContext(ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(second)), existing);
  assert.equal(putCalls, 1);
});

test('theme engine bridges --bg-page to meta[name="theme-color"], reacts to system color-scheme changes, and refreshes Mermaid diagrams', async () => {
  const repoRoot = new URL('../', import.meta.url);
  const read = (rel: string) => fs.readFileSync(new URL(rel, repoRoot), 'utf8');
  const tokens = JSON.parse(read('console/theme/tokens.json')).tokens;

  // Static fallbacks align with tokens.json default page backgrounds instead of hardcoding accent orange.
  const indexHtml = read('console/index.html');
  assert.match(indexHtml, new RegExp(`<meta name="theme-color" media="\\(prefers-color-scheme: light\\)" content="${tokens.base['--bg-page']}">`));
  assert.match(indexHtml, new RegExp(`<meta name="theme-color" media="\\(prefers-color-scheme: dark\\)" content="${tokens.dark['--bg-page']}">`));
  const manifest = JSON.parse(read('console/manifest.webmanifest'));
  assert.equal(manifest.theme_color, tokens.base['--bg-page']);
  assert.equal(manifest.background_color, tokens.base['--bg-page']);
  assert.match(read('console/pdl/library/css/access.css'), /background:\s*var\(--accent\)/);
  assert.match(read('src/plugins/annotations/console/cards.css'), /box-shadow:\s*var\(--shadow-low,/);
  assert.match(read('src/plugins/annotations/console/cards.css'), /box-shadow:\s*var\(--shadow-raised,/);
  const viewHtml = read('src/plugins/works/web/view.html');
  assert.match(viewHtml, /'--warn',\s*'--shadow-raised'/);
  assert.match(viewHtml, /::highlight\(work-location\)\s*\{\s*background:\s*color-mix\(in srgb,\s*var\(--warn\)/);

  // Build lightweight DOM & matchMedia harness to exercise console/pdl/engine/theme.js + library/markdown.js.
  let systemDark = false;
  const mqListeners: Array<() => void> = [];
  const attrs = new Map<string, string>();
  const inlineVars = new Map<string, string>();
  const makeMeta = (initial: Record<string, string>) => {
    const map = new Map(Object.entries(initial));
    let removed = false;
    return {
      get removed() { return removed; },
      getAttribute: (k: string) => map.get(k) ?? null,
      setAttribute: (k: string, v: string) => { map.set(k, v); },
      removeAttribute: (k: string) => { map.delete(k); },
      remove: () => { removed = true; },
    };
  };
  const metas = [
    makeMeta({ name: 'theme-color', media: '(prefers-color-scheme: light)', content: '#f5f1ea' }),
    makeMeta({ name: 'theme-color', media: '(prefers-color-scheme: dark)', content: '#1c1914' }),
  ];

  // Mock Mermaid DOM element to verify theme-driven re-render.
  const mermaidAttrs = new Map<string, string>([['data-rich', 'mermaid'], ['data-src', 'graph TD; A-->B'], ['data-done', '']]);
  const mermaidEl = {
    dataset: { rich: 'mermaid', src: 'graph TD; A-->B' },
    innerHTML: '<svg>initial-light</svg>',
    hasAttribute: (k: string) => mermaidAttrs.has(k),
    setAttribute: (k: string, v: string) => { mermaidAttrs.set(k, v); },
    removeAttribute: (k: string) => { mermaidAttrs.delete(k); },
  };
  const richCalls: Array<{ kind: string; mode: string }> = [];

  const computedBgPage = () => {
    const inline = inlineVars.get('--bg-page');
    if (inline) return inline;
    const skin = attrs.get('data-skin');
    const themeAttr = attrs.get('data-theme');
    const isDark = themeAttr === 'dark' || (!themeAttr && systemDark);
    if (skin === 'graphite') return isDark ? tokens.skins.graphite.dark['--bg-page'] : tokens.skins.graphite.light['--bg-page'];
    return isDark ? tokens.dark['--bg-page'] : tokens.base['--bg-page'];
  };

  const ctx = createContext({
    console,
    Object,
    Array,
    Map,
    Set,
    RegExp,
    Math,
    JSON,
    Promise,
    S: {
      tweaks: { theme: 'system' },
      pdlPalette: 'graphite',
      pdlSkin: 'default',
      pdlDoc: {
        full: {
          tokens: {
            graphite: {
              light: {},
              dark: { 'bg-page': '#112233' },
            },
          },
        },
      },
    },
    A: {},
    PDL_THEME_SYNC: [] as Array<() => void>,
    PDL_FRAGS: {},
    MD_REF: {},
    WHO_DATA: { members: () => [], handleWho: () => null },
    PLATFORM: {
      richRender: async (kind: string) => {
        const mode = attrs.get('data-theme') === 'dark' || (!attrs.get('data-theme') && systemDark) ? 'dark' : 'light';
        richCalls.push({ kind, mode });
        return `<svg data-mode="${mode}"></svg>`;
      },
    },
    settleHold: <T>(p: Promise<T>) => p,
    treeIn: () => {},
    tc: (k: string) => k,
    h: (s: string) => String(s),
    pdlClone: <T>(x: T): T => JSON.parse(JSON.stringify(x)),
    store: { get: () => ({}), set: () => {} },
    matchMedia: (q: string) => ({
      get matches() { return q.includes('dark') ? systemDark : false; },
      addEventListener: (_ev: string, fn: () => void) => { if (q.includes('dark')) mqListeners.push(fn); },
    }),
    getComputedStyle: () => ({
      getPropertyValue: (prop: string) => (prop === '--bg-page' ? computedBgPage() : ''),
      backgroundColor: '',
    }),
    document: {
      documentElement: {
        dataset: {},
        style: {
          setProperty: (k: string, v: string) => { inlineVars.set(k, v); },
          removeProperty: (k: string) => { inlineVars.delete(k); },
        },
        getAttribute: (k: string) => attrs.get(k) ?? null,
        setAttribute: (k: string, v: string) => { attrs.set(k, v); },
        removeAttribute: (k: string) => { attrs.delete(k); },
      },
      body: {},
      head: { appendChild: (el: ReturnType<typeof makeMeta>) => { metas.push(el); } },
      createElement: () => makeMeta({}),
      querySelector: () => null,
      querySelectorAll: (sel: string) => {
        if (sel === 'meta[name="theme-color"]') return metas.filter((m) => !m.removed);
        if (sel === '.md-rich[data-rich="mermaid"]') return [mermaidEl];
        if (sel === '.md-rich:not([data-done])') return mermaidAttrs.has('data-done') ? [] : [mermaidEl];
        return [];
      },
    },
  });

  new Script(read('console/pdl/engine/theme.js'), { filename: 'theme.js' }).runInContext(ctx);
  new Script(read('console/pdl/library/markdown.js'), { filename: 'markdown.js' }).runInContext(ctx);
  new Script(`
    TOKENS.push('bg-page');
    BUILTIN_PALETTES.push({ id: 'cream', default: true }, { id: 'graphite' });
    themeSync();
  `).runInContext(ctx);

  // 1. Initial light graphite: collapses static media metas into one dynamic meta with graphite light --bg-page.
  const activeMetas1 = metas.filter((m) => !m.removed);
  assert.equal(activeMetas1.length, 1);
  assert.equal(activeMetas1[0]!.getAttribute('media'), null);
  assert.equal(activeMetas1[0]!.getAttribute('content'), tokens.skins.graphite.light['--bg-page']);

  // 2. System switches to dark while theme='system': custom dark override (#112233) applies to meta[name="theme-color"] and Mermaid redraws.
  systemDark = true;
  for (const fn of mqListeners) fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(activeMetas1[0]!.getAttribute('content'), '#112233');
  assert.deepEqual(richCalls, [{ kind: 'mermaid', mode: 'dark' }]);
  assert.equal(mermaidEl.innerHTML, '<svg data-mode="dark"></svg>');

  // 3. Explicit light mode ignores subsequent system dark toggle and restores graphite light --bg-page.
  new Script(`S.tweaks.theme = 'light'; themeSync();`).runInContext(ctx);
  await new Promise((r) => setImmediate(r));
  assert.equal(activeMetas1[0]!.getAttribute('content'), tokens.skins.graphite.light['--bg-page']);
  assert.equal(mermaidEl.innerHTML, '<svg data-mode="light"></svg>');

  systemDark = false;
  for (const fn of mqListeners) fn();
  systemDark = true;
  for (const fn of mqListeners) fn();
  assert.equal(activeMetas1[0]!.getAttribute('content'), tokens.skins.graphite.light['--bg-page']);
});
