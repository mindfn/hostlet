import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createContext, Script } from 'node:vm';

const scripts = [
  'engine/i18n', 'engine/core', 'engine/proj', 'engine/frame', 'engine/units',
  'engine/pdl-view', 'engine/pdl', 'engine/tree', 'library/registry', 'library/fold',
  'library/format', 'library/icons', 'library/identity', 'library/buttons', 'library/inputs', 'library/feedback',
  'library/page', 'library/blocks', 'library/rows', 'library/stream', 'library/plugin-form',
].map((path) => new Script(readFileSync(new URL('../console/pdl/' + path + '.js', import.meta.url), 'utf8'), { filename: path + '.js' }));

const schedulePdl = JSON.parse(
  readFileSync(new URL('../src/plugins/schedule/console/pdl.json', import.meta.url), 'utf8'),
);

function createPdlHarness() {
  const nodes = new Map<string, { html: string; dataset: { uk?: string; unitsContainer?: string }; closest(): null }>();
  const query = (selector: string) => nodes.get(/^\[data-uk="(.*)"\]$/.exec(selector)?.[1] ?? '') ?? null;
  const context = createContext({
    console: { error() {} },
    window: { addEventListener() {} },
    CSS: { escape: String },
    COMBO: {},
    pdlLimitWhy() { return ''; },
    viewState() {},
    MutationObserver: class { observe() {} },
    ResizeObserver: class { observe() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    document: {
      addEventListener() {},
      getElementById() { return null; },
      querySelector: query,
      querySelectorAll(selector: string) {
        if (selector === '[data-uk], [data-units-container]') return [...nodes.values()];
        const node = query(selector);
        return node ? [node] : [];
      },
      createElement() {
        return {
          content: { firstElementChild: '' },
          set innerHTML(html: string) { this.content.firstElementChild = html; },
        };
      },
    },
    mount: (key: string, html: string) => {
      if (!nodes.has(key)) nodes.set(key, { html, dataset: { uk: key }, closest() { return null; } });
    },
    patch: (node: { html: string }, html: string) => { node.html = html; return true; },
  });
  for (const script of scripts) script.runInContext(context);
  const run = (source: string) => new Script(source).runInContext(context);
  run(`
    pdlUnitsVerify(true);
    patchEl = patch;
    SHELL_OWN = new Set();
    ENGINE_PARTS.pluginPublic = {
      acts: ['openTopic', 'openMessage', 'openTab', 'composeQuote', 'insert', 'toast', 'copy', 'openUrl', 'open', 'close', 'dialog', 'plugin', 'plugSet', 'hlGo', 'topicSet'],
      data: [],
    };
    PDL_LAYOUT.tree = { key: 'root', kids: [] };
    PDL_SPACES.main = { start: true, home: 'test' };
    S.route = 'test';
    function mountUnits(container) {
      for (const unit of container.units.values()) mount(unit.unitKey, unit.html);
    }
    function updateRows() {
      const plan = unitsPlanRows(keyedChanged(), new Set(), new Set());
      renderRows(plan.patches);
      pdlUnitsVerifyRun();
      return plan.patches.map(p => p.unit.key).join(',');
    }
  `);
  return {
    run,
    value: (source: string) => JSON.parse(run('JSON.stringify(' + source + ')')),
  };
}

function countOccurrences(html: string, pattern: RegExp): number {
  return (html.match(pattern) ?? []).length;
}

test('settings flattens embedded cross-plugin schedule.taskSettings views into one .group', () => {
  const { run } = createPdlHarness();
  run(`
    pdlRegister(${JSON.stringify(schedulePdl)}, 'schedule');
    const data = {
      scanSchedule: {
        label: '仓库扫描',
        task: { id: 't_scan', enabled: true, rule: '每 30 分钟' },
      },
      pollSchedule: {
        label: '已跟踪条目轮询',
        task: { id: 't_poll', enabled: false, rule: '每 10 分钟' },
      },
      notify: true,
    };
    const standalone = pvBlocks([{ type: 'view', id: 'schedule.taskSettings', data: '$.scanSchedule' }], data, data);
    const composed = pvBlocks([{
      type: 'settings',
      rows: [
        { blocks: [{ type: 'view', id: 'schedule.taskSettings', data: '$.scanSchedule' }] },
        { blocks: [{ type: 'view', id: 'schedule.taskSettings', data: '$.pollSchedule' }] },
        { label: '收件箱通知', ctls: [{ type: 'switch', value: '$.notify', act: 'toggleNotify', label: '收件箱通知' }] },
      ],
    }], data, data);
  `);

  const standalone = String(run('standalone'));
  assert.equal(countOccurrences(standalone, /<div class="group"/g), 1);
  assert.equal(countOccurrences(standalone, /<div class="row setting"/g), 1);

  const composed = String(run('composed'));
  assert.equal(countOccurrences(composed, /<div class="group"/g), 1);
  assert.equal(countOccurrences(composed, /<div class="row setting"/g), 3);
  assert.match(composed, /仓库扫描/);
  assert.match(composed, /已跟踪条目轮询/);
  assert.match(composed, /收件箱通知/);
  assert.match(composed, /plugin:schedule\/hlSchedEdit/);
  assert.match(composed, /plugin:schedule\/hlSchedToggle/);
  assert.equal(run('PV.inGroup'), 0);
});

test('box(variant: "group") flattens nested settings, views, and compact/external configForm while preserving standalone forms', () => {
  const { run } = createPdlHarness();
  run(`
    pdlRegister(${JSON.stringify(schedulePdl)}, 'schedule');
    const compactForm = {
      installed: true,
      compact: true,
      p: 'signals',
      scope: 'plugin:signals',
      steps: [],
      rows: [{ key: 'limit', id: 'f-limit', label: '保留条数', kind: 'number', value: '50' }],
    };
    const externalForm = {
      installed: true,
      external: true,
      p: 'demo',
      scope: 'plugin:demo',
      steps: [],
      rows: [{ key: 'token', id: 'f-token', label: 'Token', kind: 'string', value: 'abc' }],
    };
    const standaloneForm = {
      installed: true,
      p: 'full',
      scope: 'plugin:full',
      steps: [],
      rows: [{ key: 'url', id: 'f-url', label: '地址', kind: 'string', value: 'https://example.com' }],
    };
    const data = {
      sched: { label: '定期同步', task: { id: 't1', enabled: true, rule: '每小时' } },
      compactForm,
      externalForm,
      standaloneForm,
    };
    const standaloneCompact = pvBlocks([{ type: 'component', use: 'configForm', props: '$.compactForm' }], data, data);
    const composedGroup = pvBlocks([{
      type: 'box',
      variant: 'group',
      blocks: [
        { type: 'view', id: 'schedule.taskSettings', data: '$.sched' },
        { type: 'component', use: 'configForm', props: '$.compactForm' },
        { type: 'component', use: 'configForm', props: '$.externalForm' },
        { type: 'settings', rows: [{ label: '本地开关', value: '已开启' }] },
      ],
    }], data, data);
    const wrappedForm = pvBlocks([{
      type: 'box',
      variant: 'group',
      blocks: [{ type: 'component', use: 'configForm', props: '$.standaloneForm' }],
    }], data, data);
  `);

  const standaloneCompact = String(run('standaloneCompact'));
  assert.equal(countOccurrences(standaloneCompact, /<div class="group pcf compact"/g), 1);
  assert.match(standaloneCompact, /data-config-scope="plugin:signals"/);

  const composedGroup = String(run('composedGroup'));
  assert.equal(countOccurrences(composedGroup, /<div class="group\b/g), 1);
  assert.equal(countOccurrences(composedGroup, /<div class="row setting"/g), 3);
  assert.equal(countOccurrences(composedGroup, /<div class="field"/g), 1);
  assert.match(composedGroup, /定期同步/);
  assert.match(composedGroup, /保留条数/);
  assert.match(composedGroup, /Token/);
  assert.match(composedGroup, /本地开关/);

  const wrappedForm = String(run('wrappedForm'));
  assert.match(wrappedForm, /<form data-form="cf"/);
  assert.match(wrappedForm, /<div class="group pcf"/);
});

test('non-transparent containers and non-bare views isolate PV.inGroup, while bare views inherit it with distinct cache sigs', () => {
  const { run } = createPdlHarness();
  run(`
    VM.bareVm = () => ({ label: '裸视图设置', value: 'ok' });
    VM.framedVm = () => ({ label: '普通视图设置', value: 'framed' });
    PDL_VIEWS['test.bareSettings'] = {
      bare: true,
      vm: 'bareVm',
      blocks: [{ type: 'settings', rows: [{ label: '$.label', value: '$.value' }] }],
    };
    PDL_VIEWS['test.framedSettings'] = {
      vm: 'framedVm',
      blocks: [{ type: 'settings', rows: [{ label: '$.label', value: '$.value' }] }],
    };
    const data = {};
    const bareStandalone = pvBlocks([{ type: 'view', id: 'test.bareSettings' }], data, data);
    RENDER_CHANGED = [];
    const bareNested = pvBlocks([{
      type: 'settings',
      rows: [
        { blocks: [{ type: 'view', id: 'test.bareSettings' }] },
        { label: '外层行', value: '1' },
      ],
    }], data, data);
    const cardIsolated = pvBlocks([{
      type: 'box',
      variant: 'group',
      blocks: [{
        type: 'box',
        variant: 'card',
        blocks: [{ type: 'settings', rows: [{ label: '卡片内设置', value: 'x' }] }],
      }],
    }], data, data);
    const framedIsolated = pvBlocks([{
      type: 'box',
      variant: 'group',
      blocks: [{ type: 'view', id: 'test.framedSettings' }],
    }], data, data);
  `);

  const bareStandalone = String(run('bareStandalone'));
  assert.equal(countOccurrences(bareStandalone, /<div class="group"/g), 1);

  const bareNested = String(run('bareNested'));
  assert.equal(countOccurrences(bareNested, /<div class="group"/g), 1);
  assert.equal(countOccurrences(bareNested, /<div class="row setting"/g), 2);

  const cardIsolated = String(run('cardIsolated'));
  assert.equal(countOccurrences(cardIsolated, /<div class="vw-card"/g), 1);
  assert.equal(countOccurrences(cardIsolated, /<div class="group"/g), 2);

  const framedIsolated = String(run('framedIsolated'));
  assert.equal(countOccurrences(framedIsolated, /<div class="vw-view"/g), 1);
  assert.equal(countOccurrences(framedIsolated, /<div class="group"/g), 2);
});

test('empty or unavailable nested views omit cleanly without empty .group shells', () => {
  const { run } = createPdlHarness();
  run(`
    const data = { scan: { label: '扫描', task: { id: 't1', enabled: true, rule: '每小时' } } };
    const allEmpty = pvBlocks([{
      type: 'settings',
      rows: [{ blocks: [{ type: 'view', id: 'schedule.taskSettings', data: '$.scan' }] }],
    }], data, data);
    const partial = pvBlocks([{
      type: 'settings',
      rows: [
        { blocks: [{ type: 'view', id: 'schedule.taskSettings', data: '$.scan' }] },
        { label: '仅存行', value: 'yes' },
      ],
    }], data, data);
    const emptyBox = pvBlocks([{
      type: 'box',
      variant: 'group',
      blocks: [{ type: 'view', id: 'schedule.taskSettings', data: '$.scan' }],
    }], data, data);
  `);

  assert.equal(run('allEmpty'), '');
  assert.equal(run('emptyBox'), '');
  const partial = String(run('partial'));
  assert.equal(countOccurrences(partial, /<div class="group"/g), 1);
  assert.equal(countOccurrences(partial, /<div class="row setting"/g), 1);
  assert.match(partial, /仅存行/);
});

test('dynamic settings rows with nested views keep PV.inGroup across Tier 1 pdlUnits row patches', () => {
  const { run, value } = createPdlHarness();
  run(`
    pdlRegister(${JSON.stringify(schedulePdl)}, 'schedule');
    const tasks = pdlKeyed('sched-rows');
    tasks.set('scan', { id: 'scan', label: '仓库扫描', task: { id: 't_scan', enabled: true, rule: '每 30 分钟' } });
    tasks.set('poll', { id: 'poll', label: '条目轮询', task: { id: 't_poll', enabled: false, rule: '每 10 分钟' } });
    keyedChanged();
    const data = {
      items: pdlKeyedList(['scan', 'poll'], id => tasks.get(id)),
    };
    const block = {
      type: 'settings',
      from: '$.items',
      itemKey: '@id',
      row: { blocks: [{ type: 'view', id: 'schedule.taskSettings', data: '@' }] },
    };
    const initial = pvBlocks([block], data, data);
    const container = Array.from(ROW_UNITS.values()).find(c => c.units.has('scan'));
    mountUnits(container);
    const scanSel = '[data-uk="' + container.units.get('scan').unitKey + '"]';
    const pollSel = '[data-uk="' + container.units.get('poll').unitKey + '"]';
    const untouchedPoll = document.querySelector(pollSel);
    tasks.set('scan', { id: 'scan', label: '仓库扫描', task: { id: 't_scan', enabled: true, rule: '每 5 分钟' } });
    pdlUnitsStats(true);
  `);

  const initial = String(run('initial'));
  assert.equal(countOccurrences(initial, /<div\b[^>]*\bclass="group"/g), 1);
  assert.equal(countOccurrences(initial, /<div\b[^>]*\bclass="row setting"/g), 2);
  assert.equal(run('updateRows()'), 'scan');
  assert.equal(run('pdlUnitsStats().rowDraws'), 1);
  assert.equal(run('pdlUnitsStats().rowPatches'), 1);

  const patchedHtml = String(run('document.querySelector(scanSel).html'));
  assert.equal(countOccurrences(patchedHtml, /<div\b[^>]*\bclass="group"/g), 0);
  assert.equal(countOccurrences(patchedHtml, /<div\b[^>]*\bclass="row setting"/g), 1);
  assert.match(patchedHtml, /每 5 分钟/);
  assert.equal(run('document.querySelector(pollSel) === untouchedPoll'), true);
  assert.deepEqual(value('pdlUnitsVerifyLog()'), []);
});

test('pdlPluginRejects allows embedding another plugin view in settings.rows while still blocking cross-plugin private actions', () => {
  const { value } = createPdlHarness();
  const allowed = value(`pdlPluginRejects({
    views: {
      'github.repo': {
        blocks: [{
          type: 'settings',
          rows: [
            { blocks: [{ type: 'view', id: 'schedule.taskSettings', data: '$.scanSchedule' }] },
            { label: '收件箱通知', ctls: [{ type: 'switch', value: '$.notify', act: 'plugin:github/toggleNotify' }] },
          ],
        }],
      },
    },
  }, 'github')`);
  assert.deepEqual(allowed, []);

  const rejected = value(`pdlPluginRejects({
    views: {
      'github.repo': {
        blocks: [{
          type: 'settings',
          rows: [
            { label: '仓库扫描', ctls: [{ type: 'button', label: '修改', act: 'plugin:schedule/hlSchedEdit' }] },
          ],
        }],
      },
    },
  }, 'github')`);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].key, 'plugin:schedule/hlSchedEdit');
  assert.equal(rejected[0].reason, 'private action');
});

test('a busy go field keeps its value, disables editing and submission and shows the refresh icon', () => {
  const { run } = createPdlHarness();
  run(`
    function renderField(busy, locked) {
      const model = { busy, locked, command: 'ssh example' };
      return pvControl({ type: 'input', id: 'cmd', go: 'inspect', goLabel: 'Inspect', busy: '$.busy',
        disabled: '$.locked', value: '$.command', more: [{ id: 'extra' }] }, model, model);
    }
  `);
  const reading = run('renderField(true, false)');
  assert.match(reading, /value="ssh example"/);
  assert.equal(countOccurrences(reading, /<input [^>]* disabled/g), 2);
  assert.match(reading, /<button [^>]*aria-busy="true"[^>]* disabled/);
  assert.match(reading, /data-mean="refresh"/);
  const locked = run('renderField(false, true)');
  assert.match(locked, /<button [^>]* disabled/);
  assert.doesNotMatch(locked, /aria-busy/);
  const idle = run('renderField(false, false)');
  assert.doesNotMatch(idle, / disabled|aria-busy/);
  assert.match(idle, /aria-label="Inspect"/);
});
