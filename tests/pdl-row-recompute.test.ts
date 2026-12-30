import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createContext, Script } from 'node:vm';

const scripts = [
  'engine/i18n', 'engine/core', 'engine/proj', 'engine/frame', 'engine/units',
  'engine/pdl-view', 'engine/pdl', 'engine/tree', 'library/registry', 'library/fold',
  'library/format', 'library/icons', 'library/identity', 'library/buttons', 'library/inputs', 'library/feedback',
  'library/page', 'library/blocks', 'library/rows', 'library/stream',
].map((path) => new Script(readFileSync(new URL('../console/pdl/' + path + '.js', import.meta.url), 'utf8'), { filename: path + '.js' }));

/** Only the small DOM surface called by the planner is simulated. Browser tests verify real DOM commits. */
function consoleRows() {
  const nodes = new Map<string, { html: string; dataset: { uk?: string; unitsContainer?: string }; closest(): null }>();
  const query = (selector: string) => nodes.get(/^\[data-uk="(.*)"\]$/.exec(selector)?.[1] ?? '') ?? null;
  const context = createContext({
    console: { error() {} }, window: { addEventListener() {} }, CSS: { escape: String },
    viewState() {},
    MutationObserver: class { observe() {} },
    ResizeObserver: class { observe() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    document: {
      addEventListener() {}, getElementById(id: string) { return id === 'app' ? { firstElementChild: null } : null; }, querySelector: query,
      querySelectorAll(selector: string) {
        if (selector === '[data-uk], [data-units-container]') return [...nodes.values()];
        const node = query(selector);
        return node ? [node] : [];
      },
      createElement() {
        return { content: { firstElementChild: '' }, set innerHTML(html: string) { this.content.firstElementChild = html; } };
      },
    },
    mount: (key: string, html: string) => { if (!nodes.has(key)) nodes.set(key, { html, dataset: { uk: key }, closest() { return null; } }); },
    mountContainer: (id: string) => nodes.set(id, { html: '', dataset: { unitsContainer: id }, closest() { return null; } }),
    patch: (node: { html: string }, html: string) => { node.html = html; return true; },
  });
  for (const script of scripts) script.runInContext(context);
  const run = (source: string) => new Script(source).runInContext(context);
  run(`
    pdlUnitsVerify(true);
    patchEl = patch;
    SHELL_OWN = new Set();
    function mountUnits(output) {
      for (const unit of output.units.units.values()) mount(unit.unitKey, unit.html);
      return output;
    }
    function updateRows() {
      const plan = unitsPlanRows(keyedChanged(), new Set(), new Set());
      renderRows(plan.patches);
      pdlUnitsVerifyRun();
      return plan.patches.map(patch => patch.unit.key).join(',');
    }
  `);
  return { run, value: (source: string) => JSON.parse(run('JSON.stringify(' + source + ')')) };
}

test('repeated controls patch a changed keyed item and keep its untouched sibling', () => {
  const blocks = [
    { type: 'seg', from: '$.rows', act: 'noop' },
    { type: 'tabs', from: '$.rows', selected: '@on', parts: [{ text: '@label' }] },
    { type: 'tags', from: '$.rows', pick: { act: 'noop' } },
    { type: 'tiles', from: '$.rows', act: 'noop' },
    { type: 'choices', from: '$.rows', variant: 'multi', act: 'noop' },
    { type: 'steps', from: '$.rows', variant: 'progress', act: 'noop' },
    { type: 'opts', from: [{ from: '$.rows', item: { title: '@label', act: 'noop' } }] },
  ];
  for (const block of blocks) {
    const { run, value } = consoleRows();
    run('const block = ' + JSON.stringify(block));
    run(`
      const rows = pdlKeyed('control-items');
      const item = (id, label) => ({ id, v: id, name: label, label, title: label });
      rows.set('a', item('a', 'first'));
      rows.set('b', item('b', 'second'));
      keyedChanged();
      const list = pdlKeyedList(['a', 'b'], id => rows.get(id));
      const data = { rows: list, sections: [{ key: 'recent', head: { n: 2 }, rows: list }] };
      pvBlocks([block], data, data);
      const container = Array.from(ROW_UNITS.values()).find(c => c.units.has('b'));
      mountUnits({ units: container });
      const selector = key => '[data-uk="' + container.units.get(key).unitKey + '"]';
      const selectorA = selector('a'), selectorB = selector('b');
      const sibling = document.querySelector(selectorA);
      rows.set('b', item('b', 'updated'));
      pdlUnitsStats(true);
    `);
    assert.equal(run('updateRows()'), 'b', block.type);
    assert.equal(run('pdlUnitsStats().rowDraws'), 1, block.type);
    assert.equal(run('pdlUnitsStats().rowPatches'), 1, block.type);
    assert.equal(run('document.querySelector(selectorB).html.includes("updated")'), true, block.type);
    assert.equal(run('document.querySelector(selectorA) === sibling'), true, block.type);
    assert.deepEqual(value('pdlUnitsVerifyLog()'), [], block.type);
  }
});

test('a declared item key identifies a tab, while missing and duplicate keys redraw the container', () => {
  const { run, value } = consoleRows();
  run("const data = { rows: [{ k:'a', v:'a', label:'first' }, { k:'b', v:'b', label:'second' }] };");
  run("const tabs = [{ type:'tabs', from:'$.rows', parts:[{text:'@label'}] }];");
  assert.doesNotMatch(run('pvBlocks(tabs,data,data)'), /data-uk/);
  run("data.rows[1].label='updated'; RENDER_CHANGED=[];");
  assert.match(run('pvBlocks(tabs,data,data)'), /updated/);
  run("const explicit = [{ ...tabs[0], item: {key:'@k'} }];");
  assert.match(run('pvBlocks(explicit,data,data)'), /data-uk/);
  run("data.rows[1].k='a';");
  const fallback = run('pvBlocks(explicit,data,data)');
  assert.doesNotMatch(fallback, /data-uk|data-kept/);
  assert.match(fallback, /updated/);
  run('pdlUnitsVerifyRun()');
  assert.deepEqual(value('pdlUnitsVerifyLog()'), []);
});

test('progress steps update positional actions after a reorder, and ordered sections register their headings again', () => {
  const { run, value } = consoleRows();
  run("const progress = [{ type:'steps', variant:'progress', act:'pick', from:'$.rows'}];");
  run("const data = { rows: [{id:'a', label:'A'}, {id:'b', label:'B'}] }; pvBlocks(progress,data,data);");
  run("data.rows.reverse(); RENDER_CHANGED=[];");
  const reordered = run('keptExpand(pvBlocks(progress,data,data))');
  assert.match(reordered, /data-i="0"[^>]*>.*?B.*?data-i="1"[^>]*>.*?A/);
  run("const ordered = [{type:'ordered',order:'$.order',blocks:{a:{type:'section',id:'heading-a',title:'A',keep:true}, b:{type:'section',id:'heading-b',title:'B',keep:true}}}];");
  run("data.order=['a','b']; PV.anchors=[]; pvBlocks(ordered,data,data); data.order.reverse(); PV.anchors=[]; pvBlocks(ordered,data,data);");
  assert.deepEqual(value('PV.anchors.map(a=>a.id)'), ['heading-b','heading-a']);
  run('pdlUnitsVerifyRun()');
  assert.deepEqual(value('pdlUnitsVerifyLog()'), []);
});

test('keeping a wrapperless ordered section retains nested row subscriptions and drops them when removed', () => {
  const { run, value } = consoleRows();
  run([
    "const rows=pdlKeyed('nested'); rows.set('a',{id:'a',name:'initial'}); keyedChanged();",
    "const data={order:['group','other'],items:pdlKeyedList(['a'], key=>rows.get(key))};",
    "const blocks=[{type:'ordered',order:'$.order',blocks:{group:{type:'box',blocks:[{type:'tags',from:'$.items'}]},other:{type:'text',text:'Second'}}}];",
    "ctBegin(); pvBlocks(blocks,data,data); ctEnd();",
    "for(const c of ROW_UNITS.values()) mountUnits({units:c});",
    "RENDER_CHANGED=[]; ctBegin(); const second=pvBlocks(blocks,data,data); ctEnd();",
    "rows.set('a',{id:'a',name:'changed'}); pdlUnitsStats(true);",
  ].join('\n'));
  assert.match(run('second'), /data-kept/);
  assert.equal(run('updateRows()'), 'a');
  assert.equal(run('pdlUnitsStats().rowPatches'), 1);
  assert.deepEqual(value('pdlUnitsVerifyLog()'), []);
  run("RENDER_CHANGED=[]; ctBegin(); const afterChildPatch=keptExpand(pvBlocks(blocks,data,data)); ctEnd();");
  assert.match(run('afterChildPatch'), /changed/, 'a subsequent remount must expand to the updated child HTML');
  run("data.order=['other']; ctBegin(); pvBlocks(blocks,data,data); ctEnd();");
  assert.equal(run("Array.from(ROW_UNITS.values()).some(c=>c.units.has('a'))"), false);
});


test('a full redraw after a discarded row patch still paints the revised message body', () => {
  const { run } = consoleRows();
  run(`
    const messages = pdlKeyed('messages');
    const draw = () => pdlUnits({
      id: 'stream', items: pdlKeyedList(['service'], id => messages.get(id)),
      draw: text => '<article>' + pdlUnits({
        id: 'service-body', items: [{ key: 'body', text }], keyOf: row => row.key,
        draw: row => '<p>' + h(row.text) + '</p>',
      }).html + '</article>',
    });
    messages.set('service', 'Running');
    mountUnits(draw());
    keyedChanged();
    messages.set('service', 'Stopped');
    RENDER_CHANGED = keyedChanged();
    const plan = unitsPlanRows(RENDER_CHANGED, new Set(), new Set());
  `);
  assert.equal(run('plan.patches.length'), 1);
  // The enclosing view can require a full redraw after the local patch has already been planned.
  assert.match(run('draw().html'), />Stopped<\/p>/);
  run(`
    messages.set('service', 'Restarted');
    RENDER_CHANGED = keyedChanged();
    renderRows(unitsPlanRows(RENDER_CHANGED, new Set(), new Set()).patches);
  `);
  assert.match(run("ROW_UNITS.get('service-body').units.get('body').html"), />Restarted<\/p>/);
});

test('keyed row reads are isolated, and a change patches just that mounted row', () => {
  const { run, value } = consoleRows();
  run(`
    const data = pdlKeyed('data');
    data.set('a', { title: 'A' });
    data.set('b', { title: 'B' });
    keyedChanged();
    const outer = new Set(), own = new Set();
    READ_SCOPES.push(outer); READ_OWN = own;
    const first = mountUnits(pdlUnits({
      id: 'listing', items: pdlKeyedList(['a', 'b'], id => data.get(id)),
      draw: row => '<div>' + h(row.title) + '</div>',
    }));
    READ_SCOPES.pop(); READ_OWN = null;
    const sibling = document.querySelector('[data-uk="listing|b"]');
    pdlUnitsStats(true);
    data.set('a', { title: 'A changed' });
  `);
  assert.equal(run("updateRows()"), 'a');
  assert.equal(run('own.size'), 0);
  assert.equal(run('outer.size > 0'), true);
  assert.equal(run('document.querySelector(\'[data-uk="listing|b"]\') === sibling'), true);
  const stats = value('pdlUnitsStats()');
  assert.equal(stats.rowDraws, 1);
  assert.equal(stats.rowPatches, 1);
  assert.equal(stats.containerDraws, 0);
  assert.equal(stats.renderAll, 0);
  assert.deepEqual(value('pdlUnitsVerifyLog()'), []);
});

test('verification identifies a field mutated without notifying its mounted row', () => {
  const { run, value } = consoleRows();
  run(`
    const data = pdlKeyed('data'), item = { title: 'old' };
    data.set('row', item); keyedChanged();
    mountUnits(pdlUnits({
      id: 'verification', items: pdlKeyedList(['row'], key => data.get(key)),
      draw: row => '<div>' + h(row.title) + '</div>',
    }));
    item.title = 'new';
  `);
  assert.equal(run('updateRows()'), '');
  assert.deepEqual(value('pdlUnitsVerifyLog()'), [{
    container: 'verification', key: 'row', field: 'title', cached: 'old', fresh: 'new',
  }]);
  run("pdlUnitsVerifyLog(true); data.touch('row');");
  assert.equal(run('updateRows()'), 'row');
  assert.deepEqual(value('pdlUnitsVerifyLog()'), []);
});

test('inserting and reordering keys keeps every unaffected row', () => {
  const { run, value } = consoleRows();
  run(`
    const rows = pdlKeyed('rows');
    rows.set('a', 'A'); rows.set('b', 'B');
    const list = (keys) => pdlUnits({
      id: 'ordered', items: pdlKeyedList(keys, id => rows.get(id)),
      draw: text => '<div>' + h(text) + '</div>',
    });
    keyedChanged();
    const prior = mountUnits(list(['a', 'b']));
    pdlUnitsStats(true);
    rows.set('c', 'C');
    RENDER_CHANGED = keyedChanged();
    const next = mountUnits(list(['b', 'c', 'a']));
    pdlUnitsVerifyRun();
  `);
  assert.deepEqual(value('next.units.order'), ['b', 'c', 'a']);
  assert.equal(run('next.units.units.get("a") === prior.units.units.get("a")'), true);
  assert.equal(run('next.units.units.get("b") === prior.units.units.get("b")'), true);
  const stats = value('pdlUnitsStats()');
  assert.equal(stats.rowDraws, 1);
  assert.equal(stats.rowKept, 2);
  assert.equal(stats.containerDraws, 1);
  assert.equal(stats.renderAll, 0);
  assert.deepEqual(value('pdlUnitsVerifyLog()'), []);
});

test('a popup reopens with fresh data after closing in the same frame as a row change', () => {
  const { run, value } = consoleRows();
  run(`
    let open = true;
    const rows = pdlKeyed('popupRows');
    rows.set('a', 'Busy');
    POPUPS['example'] = () => open ? mountUnits(pdlUnits({
      id: 'popup-list', items: pdlKeyedList(['a'], id => rows.get(id)),
      draw: text => '<div>' + h(text) + '</div>',
    })).html : '';
    popRead('example');
    keyedChanged();
    rows.set('a', 'Ready');
    RENDER_CHANGED = keyedChanged();
    open = false;
    popRead('example');
    const pruned = !ROW_UNITS.has('popup-list');
    RENDER_CHANGED = [];
    open = true;
    const reopened = popRead('example');
    pdlUnitsVerifyRun();
  `);
  assert.equal(run('pruned'), true);
  assert.match(run('reopened') as string, /Ready/);
  assert.deepEqual(value('pdlUnitsVerifyLog()'), []);
});

test('expanding a folded list row evaluates the latest detail', () => {
  const { run, value } = consoleRows();
  run(`
    const detail = pdlKeyed('detail');
    detail.set('body', 'old');
    let drawn = 0;
    PDL_BLOCKS.detailProbe = () => { drawn++; return '<p>' + h(detail.get('body')) + '</p>'; };
    const tpl = { layout: 'record', key: '@id', title: '@title', expand: [{ type: 'detailProbe' }] };
    const rows = pdlKeyedList(['row'], () => ({ id: 'row', title: 'Row' }));
    mountUnits(pdlUnits({
      id: 'folded', items: rows, draw: row => lrow(pvRow(tpl, row, {}, 'list')),
    }));
    keyedChanged();
    detail.set('body', 'latest detail');
  `);
  assert.equal(run('updateRows()'), '');
  assert.equal(run('drawn'), 0);
  run("foldRowWrite('list', 'row')");
  assert.equal(run('updateRows()'), 'row');
  assert.equal(run('drawn'), 1);
  assert.match(run('document.querySelector(\'[data-uk="folded|row"]\').html') as string, /latest detail/);
  assert.deepEqual(value('pdlUnitsVerifyLog()'), []);
});

test('list keys use explicit or stable record identifiers, with a container fallback', () => {
  const { value } = consoleRows();
  assert.deepEqual(value(`[
    pdlUnitKeys([{ v: 'a' }, { k: 'b' }], pvListKeyOf(null, {})),
    pdlUnitKeys([{ id: 'a' }, { id: 'a' }], pvListKeyOf(null, {})),
    pdlUnitKeys([{ id: 'a' }, { path: 'b' }], pvListKeyOf(null, {})),
    pdlUnitKeys([{ v: 'a' }, { v: 'b' }], pvListKeyOf({ key: '@v' }, {})),
    pdlUnitsVerifyLog(),
  ]`), [null, null, ['a', 'b'], ['a', 'b'], []]);
});

for (const [kind, declaration] of [
  ['settings', { type: 'settings', from: '$.rows', row: { label: '@label', value: '@v' } }],
  ['stats', { type: 'stats', from: '$.rows' }],
  ['each', { type: 'each', from: '$.rows', blocks: [{ type: 'text', variant: 'para', text: '@v' }] }],
] as const) {
  test(kind + ' patches only the changed keyed row', () => {
    const { run, value } = consoleRows();
    run(`
      const data = pdlKeyed('data');
      data.set('a', { id: 'a', label: 'A', l: 'A', v: 'before' });
      data.set('b', { id: 'b', label: 'B', l: 'B', v: 'untouched' });
      const model = { rows: pdlKeyedList(['a', 'b'], id => data.get(id)) };
      const initial = pvBlocks([${JSON.stringify(declaration)}], model, model);
      const container = [...ROW_UNITS.values()][0];
      const sibling = container.units.get('b');
      mountUnits({ units: container });
      const siblingEl = document.querySelector('[data-uk="' + sibling.unitKey + '"]');
      keyedChanged(); pdlUnitsStats(true);
      data.set('a', { id: 'a', label: 'A', l: 'A', v: 'changed value' });
    `);
    assert.equal(run('updateRows()'), 'a');
    assert.equal(run(`document.querySelector('[data-uk="' + sibling.unitKey + '"]') === siblingEl`), true);
    const stats = value('pdlUnitsStats()');
    assert.equal(stats.rowDraws, 1);
    assert.equal(stats.rowPatches, 1);
    assert.equal(stats.containerDraws, 0);
    if (kind === 'each') assert.match(run('initial') as string, /^<p [\s\S]*<\/p><p /);
    assert.deepEqual(value('pdlUnitsVerifyLog()'), []);
  });
}

test('kv caches keyed pairs and reassembles the existing dl after one value changes', () => {
  const { run, value } = consoleRows();
  run(`
    const data = pdlKeyed('kvData');
    data.set('a', { k: 'A', v: 'before' });
    data.set('b', { k: 'B', v: 'untouched' });
    const model = { rows: pdlKeyedList(['a', 'b'], id => data.get(id)) };
    const draw = () => pvBlocks([{ type: 'kv', from: '$.rows' }], model, model);
    draw();
    const container = [...ROW_UNITS.values()][0];
    mountContainer(container.id);
    keyedChanged(); pdlUnitsStats(true);
    data.set('a', { k: 'A', v: 'changed value' });
    RENDER_CHANGED = keyedChanged();
    const plan = unitsPlanRows(RENDER_CHANGED, new Set(), new Set());
    const after = draw();
    pdlUnitsVerifyRun();
  `);
  assert.equal(run('plan.patches.length'), 0);
  assert.equal(run('plan.fallback'), true);
  assert.match(run('after') as string, /^<dl [^>]*><dt[^>]*>A<\/dt><dd>changed value<\/dd><dt[^>]*>B<\/dt><dd>untouched<\/dd><\/dl>$/);
  const stats = value('pdlUnitsStats()');
  assert.equal(stats.rowDraws, 1);
  assert.equal(stats.rowKept, 1);
  assert.deepEqual(value('pdlUnitsVerifyLog()'), []);
});

test('each leaves multi-root rows unwrapped and does not invent keys for a repeated position', () => {
  const { run, value } = consoleRows();
  const html = run(`
    const draw = (rows, key) => pvBlocks([{ type: 'each', from: '$.rows', itemKey: key, blocks: [
      { type: 'text', variant: 'para', text: '@k' },
      { type: 'text', variant: 'para', text: '@v' },
    ] }], {}, { rows });
    draw([{ k: 'First', v: 'One' }, { k: 'Second', v: 'Two' }], '@k')
  `) as string;
  assert.equal(html, '<p class="vw-para">First</p><p class="vw-para">One</p><p class="vw-para">Second</p><p class="vw-para">Two</p>');
  assert.equal(run('draw([{ k: "First", v: "One" }], undefined); ROW_UNITS.size'), 0);
  assert.deepEqual(value('pdlUnitsVerifyLog()'), []);
});

test('paged lists replace their 20 rows, reset on a new filter and clamp after removals', () => {
  const { run } = consoleRows();
  run(`
    render = () => {};
    const records = Array.from({ length: 43 }, (_, i) => ({ id: String(i), title: 'file-' + i }));
    const lazy = rows => pdlKeyedList(rows.map(r => r.id), id => records[Number(id)]);
    const drawPage = (rows, query, list) => pvBlocks([{
      type: 'list', id: '$.list', from: '$.rows', pagination: { mode: 'pages', resetOn: '$.query' },
      row: { layout: 'line', key: '@id', title: '@title' }
    }], {}, { rows, query, list });
  `);
  for (const source of ['records', 'lazy(records)']) {
    const list = JSON.stringify(source);
    const draw = (rows = source, query = '') => String(run(`drawPage(${rows}, ${JSON.stringify(query)}, ${list})`));
    const select = (page: number, query = '') => run(`A.listTurnPage({list: ${list}, page: ${page}, query: ${JSON.stringify(query)}})`);
    const names = (html: string) => [...html.matchAll(/>file-(\d+)</g)].map(hit => Number(hit[1]));
    const first = draw();
    assert.deepEqual(names(first), Array.from({ length: 20 }, (_, i) => i));
    assert.match(first, /1 \/ 3/);
    assert.doesNotMatch(first, /data-list-next/);
    select(3);
    assert.deepEqual(names(draw()), [40, 41, 42]);
    const short = source.startsWith('lazy') ? 'lazy(records.slice(0,21))' : 'records.slice(0,21)';
    assert.deepEqual(names(draw(short)), [20]);
    assert.match(draw(), /2 \/ 3/);
    assert.deepEqual(names(draw(source, 'new')), names(first));
    assert.deepEqual(names(draw()), names(first));
  }
});

test('paged and searchable scrolling lists reset only their own scrollTop on page turn or filter change while preserving outer, sibling, and ordinary redraw scroll', () => {
  const { run } = consoleRows();
  run(`
    const mkScrollEl = (listKey, covered = false) => ({
      isConnected: true,
      scrollTop: 0,
      dataset: { list: listKey },
      closest: (sel) => sel === '.layer-covered' && covered ? {} : null,
    });
    const listA = mkScrollEl('list-a');
    const listACovered = mkScrollEl('list-a', true);
    const listB = mkScrollEl('list-b');
    const outer = mkScrollEl('outer');
    const allEls = [listA, listACovered, listB];
    document.querySelectorAll = (sel) => {
      const m = /data-list="([^"]+)"/.exec(sel);
      if (!m) return [];
      return allEls.filter(el => el.dataset.list === m[1]);
    };
    const resetCalls = [];
    globalThis.scrollResetTop = (el) => {
      resetCalls.push(el.dataset.list);
      el.scrollTop = 0;
    };
    const records = Array.from({ length: 46 }, (_, i) => ({ id: 'r' + i, title: 'item ' + i, tag: 'shared' }));
    const block = { type: 'list', id: 'list-a', rows: 8, searchable: true, pagination: { mode: 'pages' }, from: '$.rows', row: { layout: 'two', key: '@id', title: '@title', sub: '@tag' } };
    const draw = () => {
      const html = PDL_BLOCKS.list(block, { rows: records }, { rows: records });
      listScrollSync();
      return html;
    };
    render = () => { draw(); };

    // Initial page 1 renders data-list="list-a" and 1 / 3 pager.
    const p1 = draw();
    if (!p1.includes('data-list="list-a"') || !p1.includes('1 / 3')) throw new Error('missing data-list or pager: ' + p1);

    // Scroll listA, covered copy, sibling listB, and outer page.
    listA.scrollTop = 572; listACovered.scrollTop = 400; listB.scrollTop = 310; outer.scrollTop = 120;
    resetCalls.length = 0;

    // Ordinary redraw on same page & query preserves all scroll positions.
    draw();
    if (listA.scrollTop !== 572 || listB.scrollTop !== 310 || outer.scrollTop !== 120 || resetCalls.length !== 0) {
      throw new Error('ordinary redraw should preserve scroll: ' + JSON.stringify({ a: listA.scrollTop, b: listB.scrollTop, o: outer.scrollTop, resetCalls }));
    }

    // Turn page 1 -> 2: only active listA resets to 0; covered, sibling listB, and outer stay put.
    A.listTurnPage({ list: 'list-a', page: 2, query: '' });
    if (listA.scrollTop !== 0 || listACovered.scrollTop !== 400 || listB.scrollTop !== 310 || outer.scrollTop !== 120) {
      throw new Error('page turn reset wrong containers: ' + JSON.stringify({ a: listA.scrollTop, c: listACovered.scrollTop, b: listB.scrollTop, o: outer.scrollTop }));
    }

    // Scroll page 2 down, then filter to a multi-page query ('shared') -> resets to 0 and returns to page 1.
    listA.scrollTop = 572;
    INPUTS.listQ({ target: { id: 'lq-list-a', value: 'shared' } });
    if (listA.scrollTop !== 0 || listB.scrollTop !== 310 || outer.scrollTop !== 120) {
      throw new Error('filter from page 2 did not reset only listA');
    }

    // Scroll filtered page 1 down, then edit query on page 1 ('shared' -> 'shared ') -> still resets listA to 0.
    listA.scrollTop = 572;
    INPUTS.listQ({ target: { id: 'lq-list-a', value: 'shared ' } });
    if (listA.scrollTop !== 0 || listB.scrollTop !== 310 || outer.scrollTop !== 120) {
      throw new Error('same-page filter edit did not reset only listA');
    }

    // External pagination.resetOn change without INPUTS.listQ also triggers scroll reset on render.
    const extBlock = { type: 'list', id: 'list-b', rows: 8, pagination: { mode: 'pages', resetOn: '$.filter' }, from: '$.rows', row: { layout: 'two', key: '@id', title: '@title' } };
    PDL_BLOCKS.list(extBlock, { rows: records, filter: 'f1' }, { rows: records, filter: 'f1' });
    listScrollSync();
    listB.scrollTop = 420;
    PDL_BLOCKS.list(extBlock, { rows: records, filter: 'f2' }, { rows: records, filter: 'f2' });
    listScrollSync();
    if (listB.scrollTop !== 0 || outer.scrollTop !== 120) {
      throw new Error('external resetOn did not reset listB');
    }
  `);
});

test('long lists load 20 more rows from one tail row, across groups, reset on a new filter and always draw the open row', () => {
  const { run } = consoleRows();
  run(`
    render = () => {};
    S.folds = S.folds || {};
    const tc0 = tc; tc = (k, ...a) => a.length ? k + ':' + a.join(',') : tc0(k);
    const records = Array.from({ length: 45 }, (_, i) => ({ id: 'p' + i, title: 'plan-' + i }));
    globalThis.curAt = -1;
    const row = { layout: 'line', key: '@id', title: '@title', cur: '@cur' };
    const recs = () => records.map((r, i) => Object.assign({}, r, { cur: i === curAt }));
    const lazy = rows => pdlKeyedList(rows.map(r => r.id), id => recs()[Number(id.slice(1))]);
    globalThis.drawMore = (grouped, query) => pvBlocks([grouped
      ? { type: 'list', id: 'more-g', scroll: true, groups: '$.groups', pagination: { resetOn: '$.query' }, row }
      : { type: 'list', id: 'more-f', scroll: true, from: '$.rows', pagination: { resetOn: '$.query' }, row }
    ], {}, { query, rows: lazy(records), groups: [
      { key: 'a', title: 'A', count: 25, items: lazy(records.slice(0, 25)) },
      { key: 'b', title: 'B', count: 20, items: lazy(records.slice(25)) }
    ] });
  `);
  const names = (html: string) => [...html.matchAll(/>plan-(\d+)</g)].map(hit => Number(hit[1]));
  const range = (a: number, b: number) => Array.from({ length: b - a }, (_, i) => a + i);
  for (const [grouped, list] of [[false, 'more-f'], [true, 'more-g']] as const) {
    const draw = (query = '') => String(run(`drawMore(${grouped}, ${JSON.stringify(query)})`));
    const first = draw();
    assert.deepEqual(names(first), range(0, 20));
    assert.match(first, /data-list-next="page:more-[fg]"[^>]*><button[^>]*data-act="listNextGo"[^>]*>.*list\.loadMoreN:25/);
    assert.doesNotMatch(first, /list-pagination/);
    assert.match(first, /^<div class="group lr-list vw-scroll scroll"[^]*<div class="list-next"[^]*<\/button><\/div><\/div>$/, 'the tail is the last row inside the scrolling list');
    run(`A.listMore({ list: ${JSON.stringify(list)} })`);
    assert.deepEqual(names(draw()), range(0, 40));
    assert.match(draw(), /list\.loadMoreN:5/);
    run(`A.listMore({ list: ${JSON.stringify(list)} })`);
    const all = draw();
    assert.deepEqual(names(all), range(0, 45));
    assert.doesNotMatch(all, /data-list-next/);
    assert.equal(run(`listNextTail('k', { enabled: false, busy: false })`), '<div class="list-next" data-list-next="k" data-island="list-next:k"></div>', 'a finished cursor leaves an empty anchor');
    assert.deepEqual(names(draw('new')), range(0, 20), 'a new filter starts from the first 20 rows again');
    run(`S.folds['row:' + ${JSON.stringify(list)}] = 'p43'`);
    assert.deepEqual(names(draw('new')), range(0, 45), 'the open row is always drawn');
    run(`delete S.folds['row:' + ${JSON.stringify(list)}]`);
    run('curAt = 30');
    assert.deepEqual(names(draw('cur')), range(0, 40), 'the row selected with cur is always drawn');
    run('curAt = -1');
  }
});

test('search fields opt out of the browser form history', () => {
  const { run } = consoleRows();
  const plain = String(run(`search('q1', '找主题', '', 'hlTopicQ')`));
  const wide = String(run(`pvBlocks([{ type: 'toolbar', items: [{ type: 'search', id: 'q2', placeholder: 'x', input: 'k', wide: true }] }], {}, {})`));
  for (const html of [plain, wide]) assert.match(html, /<input[^>]*autocomplete="off"/);
});

test('progressive units hold leading items, batch fill via keyed signal, and support fill-all and forget', () => {
  const { run, value } = consoleRows();
  run(`
    const rafQueue = [], paintTasks = [];
    requestAnimationFrame = (fn) => { rafQueue.push(fn); return rafQueue.length; };
    globalThis.setTimeout = fn => { paintTasks.push(fn); };
    PV_DRAW.state = () => '<span class="loading"></span>';
    const items = pdlKeyed('progItems');
    const keys = [];
    for (let i = 1; i <= 30; i++) {
      const k = 'm' + i;
      keys.push(k);
      items.set(k, { id: k, text: 'msg ' + i });
    }
    keyedChanged();
    const drawProg = () => pdlUnits({
      id: 'prog-list',
      items: pdlKeyedList(keys, (k) => items.get(k)),
      progressive: true,
      draw: (row) => '<div class="item">' + h(row.text) + '</div>',
    });
    const own1 = new Set(), scope1 = new Set();
    READ_SCOPES.push(scope1); READ_OWN = own1;
    const first = drawProg();
    READ_SCOPES.pop(); READ_OWN = null;
    const firstHasHeld = first.html.includes('data-units-held');
    const firstDrawnCount = first.units.units.size;
    const firstSubscribedHeld = Array.from(own1).some((r) => r.includes('"unitsHeld"') && r.includes('"prog-list"'));
    const dirtyAfterInitial = keyedChanged();

    // Advance one rAF fill batch
    let renderedInFill = 0, fillingInsideRender = false;
    render = () => {
      renderedInFill++;
      fillingInsideRender = pdlUnitsFilling();
      RENDER_CHANGED = keyedChanged();
      drawProg();
      RENDER_CHANGED = null;
    };
    const nextRaf = rafQueue.shift();
    nextRaf();
    if (renderedInFill) throw new Error('Progressive work must follow presentation');
    paintTasks.shift()();
    const afterBatchCount = ROW_UNITS.get('prog-list').units.size;
    const afterBatchHeld = UNITS_HELD_MAP.has('prog-list');

    // Reset with 50 items and test fill-all (ENGINE_PARTS.unitsAll)
    renderForget();
    const heldAfterForget = UNITS_HELD_MAP.size;
    const keys50 = [];
    for (let i = 1; i <= 50; i++) {
      const k = 'x' + i;
      keys50.push(k);
      items.set(k, { id: k, text: 'x ' + i });
    }
    keyedChanged();
    const draw50 = () => pdlUnits({
      id: 'prog-50',
      items: pdlKeyedList(keys50, (k) => items.get(k)),
      progressive: true,
      draw: (row) => '<div class="item">' + h(row.text) + '</div>',
    });
    draw50();
    const beforeFillAll = ROW_UNITS.get('prog-50').units.size;
    render = () => { RENDER_CHANGED = keyedChanged(); draw50(); RENDER_CHANGED = null; };
    const filled = ENGINE_PARTS.unitsAll();
    const afterFillAll = ROW_UNITS.get('prog-50').units.size;
  `);
  assert.equal(run('firstHasHeld'), true);
  assert.equal(run('firstDrawnCount'), 12);
  assert.equal(run('firstSubscribedHeld'), true);
  assert.deepEqual(value('dirtyAfterInitial'), [], 'initial hold must not dirty KEYED_DIRTY');
  assert.equal(run('renderedInFill'), 1);
  assert.equal(run('fillingInsideRender'), true);
  assert.equal(run('afterBatchCount'), 30, 'second batch doubles to 24 and fills remaining 18 items');
  assert.equal(run('afterBatchHeld'), false);
  assert.equal(run('heldAfterForget'), 0, 'renderForget clears pending progressive batches');
  assert.equal(run('beforeFillAll'), 12);
  assert.equal(run('filled'), true);
  assert.equal(run('afterFillAll'), 50);
  assert.deepEqual(value('pdlUnitsVerifyLog()'), []);
});

test('stream and ticks blocks use unified pdlUnits without bubbling row reads into container own', () => {
  const { run, value } = consoleRows();
  run(`
    const msgs = pdlKeyed('streamMsgs');
    msgs.set('m1', { mid: 'm1', kind: 'peer', body: 'first', tone: 'u', from: 'owner', label: '1', tip: 'one' });
    msgs.set('m2', { mid: 'm2', kind: 'typing', body: 'chunk 1', tone: 'c', from: 'agy', label: '2', tip: 'two' });
    keyedChanged();
    pdlTyped = () => ({ frame: 'msg' });
    pvNode = (t, it) => '<div class="stream-message" data-mid="' + (it.kind === 'typing' ? 'typing' : h(it.mid)) + '"' + (it.kind === 'typing' ? ' data-run="' + h(it.mid) + '"' : '') + '>' + h(it.body) + '</div>';
    whoInfo = () => ({ color: '#000' });

    const vm = {
      items: pdlKeyedList(['m1', 'm2'], (id) => msgs.get(id)),
      ticks: pdlKeyedList(['m1', 'm2'], (id) => msgs.get(id)),
    };
    const streamOwn = new Set(), streamScope = new Set();
    READ_SCOPES.push(streamScope); READ_OWN = streamOwn;
    const streamHtml = PDL_BLOCKS.stream({ type: 'stream', id: 'chat', from: '$.items' }, vm, vm);
    const ticksHtml = PDL_BLOCKS.ticks({ type: 'ticks', from: '$.ticks' }, vm, vm);
    READ_SCOPES.pop(); READ_OWN = null;

    for (const c of ROW_UNITS.values()) {
      for (const u of c.units.values()) mount(u.unitKey, u.html);
    }
    const streamContainer = Array.from(ROW_UNITS.values()).find((c) => c.id.includes('"stream"'));
    const ticksContainer = Array.from(ROW_UNITS.values()).find((c) => c.id.includes('"ticks"'));
    const sibStream = document.querySelector('[data-uk="' + streamContainer.units.get('m1').unitKey + '"]');
    const sibTick = document.querySelector('[data-uk="' + ticksContainer.units.get('m1').unitKey + '"]');

    pdlUnitsStats(true);
    msgs.set('m2', { mid: 'm2', kind: 'typing', body: 'chunk 2', tone: 'c', from: 'agy', label: '2', tip: 'two-updated' });
  `);
  assert.equal(run('Array.from(streamOwn).every((r) => !r.includes("streamMsgs"))'), true, 'container own never receives row reads');
  assert.equal(run('Array.from(streamOwn).some((r) => r.includes("unitsHeld"))'), true, 'stream container subscribes to progressive unitsHeld');
  assert.equal(run('Array.from(streamScope).some((r) => r.includes("streamMsgs"))'), true, 'row reads still propagate to outer READ_SCOPES');
  assert.equal(run('updateRows()'), 'm2,m2');
  assert.equal(run('document.querySelector(\'[data-uk="\' + streamContainer.units.get(\'m1\').unitKey + \'"]\') === sibStream'), true);
  assert.equal(run('document.querySelector(\'[data-uk="\' + ticksContainer.units.get(\'m1\').unitKey + \'"]\') === sibTick'), true);
  assert.match(run('document.querySelector(\'[data-uk="\' + streamContainer.units.get(\'m2\').unitKey + \'"]\').html') as string, /chunk 2/);
  const stats = value('pdlUnitsStats()');
  assert.equal(stats.rowDraws, 2);
  assert.equal(stats.rowPatches, 2);
  assert.equal(stats.containerDraws, 0);
  assert.equal(stats.renderAll, 0);
  assert.deepEqual(value('pdlUnitsVerifyLog()'), []);
});

test('OWN.stream arrive hook marks new messages, skips progressive fills, and keeps settled typing nodes', () => {
  const { run, value } = consoleRows();
  run(`
    function makeEl(attrs, html) {
      const cls = new Set();
      return {
        nodeType: 1,
        dataset: Object.assign({}, attrs),
        outerHTML: html,
        classList: {
          add(c) { cls.add(c); },
          remove(c) { cls.delete(c); },
          contains(c) { return cls.has(c); },
        },
        hasAttribute(a) { return a === 'data-kept' ? !!this._kept : false; },
        isEqualNode() { return false; },
        remove() {},
      };
    }
    placeKids = (live, plan) => { live.childNodes = plan; live.children = plan; };
    patchEl = () => true;

    const m1 = makeEl({ mid: 'm1' }, '<div data-mid="m1">1</div>');
    const live = { childNodes: [m1], children: [m1] };
    // 1. Existing stream gets a new message m2 -> m2 gets .arrive, m1 does not
    const nextM1Kept = Object.assign(makeEl({ mid: 'm1' }, '<div data-mid="m1"></div>'), { _kept: true });
    const nextM2 = makeEl({ mid: 'm2' }, '<div data-mid="m2">2</div>');
    OWN.stream(live, { childNodes: [nextM1Kept, nextM2], children: [nextM1Kept, nextM2] });
    const m2Arrived = nextM2.classList.contains('arrive');
    const m1Arrived = m1.classList.contains('arrive');

    // 2. Subsequent render keeps m2 and removes .arrive; progressive fill m0 does NOT get .arrive
    const nextM0 = makeEl({ mid: 'm0' }, '<div data-mid="m0">0</div>');
    const nextM2Kept = Object.assign(makeEl({ mid: 'm2' }, '<div data-mid="m2"></div>'), { _kept: true });
    UNITS_FILLING = true;
    try { OWN.stream(live, { childNodes: [nextM0, nextM1Kept, nextM2Kept], children: [nextM0, nextM1Kept, nextM2Kept] }); }
    finally { UNITS_FILLING = false; }
    const m0ArrivedDuringFill = nextM0.classList.contains('arrive');
    const m2ClearedArrive = !nextM2.classList.contains('arrive');

    // 3. Typing node arrives, then settles to same key m3 without re-arriving
    const typingM3 = makeEl({ mid: 'typing', run: 'm3' }, '<div data-mid="typing" data-run="m3">...</div>');
    OWN.stream(live, { childNodes: [nextM0, nextM1Kept, nextM2Kept, typingM3], children: [nextM0, nextM1Kept, nextM2Kept, typingM3] });
    const typingArrived = typingM3.classList.contains('arrive');
    const settledM3 = makeEl({ mid: 'm3' }, '<div data-mid="m3">done</div>');
    OWN.stream(live, { childNodes: [nextM0, nextM1Kept, nextM2Kept, settledM3], children: [nextM0, nextM1Kept, nextM2Kept, settledM3] });
    const settledSameNode = live.childNodes[3] === typingM3;
    const settledNoArrive = !typingM3.classList.contains('arrive');
  `);
  assert.deepEqual(value('[m2Arrived, m1Arrived, m0ArrivedDuringFill, m2ClearedArrive, typingArrived, settledSameNode, settledNoArrive]'),
    [true, false, false, true, true, true, true]);
});

test('anchorUnits clipped fallback picks the largest visible row and OWN.stream reorder stabilizes both stick-end and scrolled-up anchors', () => {
  const { run, value } = consoleRows();
  run(`
    function makeStreamEnv(opts) {
      const sc = {
        id: 'stream',
        isConnected: true,
        scrollTop: opts.scrollTop,
        clientHeight: opts.viewportH,
        get scrollHeight() { return list._children.reduce((s, c) => s + c._h, 0); },
        get firstElementChild() { return list; },
        classList: { contains: (c) => c === 'scroll' || c === 'stick-end' },
        closest: () => null,
        contains: (n) => n === list || list._children.includes(n),
        getBoundingClientRect: () => ({ top: 0, bottom: opts.viewportH, height: opts.viewportH }),
        querySelectorAll: (sel) => {
          const m = /data-mid="([^"]+)"/.exec(sel);
          if (!m) return [];
          return list._children.filter((c) => c.dataset.mid === m[1]);
        },
      };
      const list = {
        nodeType: 1,
        isConnected: true,
        parentElement: sc,
        nextElementSibling: null,
        dataset: { stream: 'main' },
        _children: [],
        matches: () => false,
        hasAttribute: (a) => a === 'data-stream',
        closest: (sel) => sel === '#stream' ? sc : null,
        getBoundingClientRect: () => ({ top: -sc.scrollTop, bottom: sc.scrollHeight - sc.scrollTop, height: sc.scrollHeight }),
        get firstElementChild() { return this._children[0] || null; },
        get childNodes() { return this._children; },
        get children() { return this._children; },
      };
      function link() {
        list._children.forEach((c, i) => {
          c.parentElement = list;
          c.nextElementSibling = list._children[i + 1] || null;
        });
      }
      function makeRow(mid, height, extra = {}) {
        const cls = new Set(['stream-message']);
        const attrs = { 'data-mid': mid };
        if (extra.run) attrs['data-run'] = extra.run;
        if (extra.nested) attrs['data-nested'] = '';
        const el = {
          nodeType: 1,
          tagName: 'DIV',
          isConnected: true,
          parentElement: list,
          nextElementSibling: null,
          _h: height,
          _mine: !!extra.mine,
          _nested: !!extra.nested,
          dataset: { mid, ...(extra.run ? { run: extra.run } : {}) },
          outerHTML: '<div data-mid="' + mid + '"></div>',
          classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c) },
          hasAttribute: (a) => a in attrs,
          getAttribute: (a) => attrs[a] ?? null,
          matches: (sel) => sel.includes('[data-mid]'),
          querySelector: (sel) => sel === '.user-msg' && el._mine ? {} : null,
          getBoundingClientRect() {
            let y = -sc.scrollTop;
            for (const c of list._children) {
              if (c === el) return { top: y, bottom: y + el._h, height: el._h };
              y += c._h;
            }
            return { top: 0, bottom: 0, height: 0 };
          },
        };
        return el;
      }
      const setRows = (rows) => { list._children = rows; link(); };
      return { sc, list, makeRow, setRows, link };
    }

    const origPlaceKids = placeKids, origPatchEl = patchEl, origMine = ENGINE_PARTS.streamIsMine, origFloorOf = ENGINE_PARTS.streamFloorOf;
    const mineIds = new Set();
    ENGINE_PARTS.streamIsMine = (mid) => mineIds.has(mid);
    ENGINE_PARTS.streamFloorOf = undefined;

    // 1. anchorUnits clipped fallback picks the largest visible clipped row (not a thin top sliver)
    const envClip = makeStreamEnv({ scrollTop: 570, viewportH: 600 });
    const rTop = envClip.makeRow('msg_top', 600);
    const rMain = envClip.makeRow('msg_main', 1200);
    envClip.setRows([rTop, rMain]);
    const clippedUnits = anchorUnits(envClip.sc, { top: 0, bottom: 600 }, 3, streamRowId);
    const clippedPicked = clippedUnits.map((n) => n.dataset.mid);

    // 2. At-bottom peer older-floor jump releases stick-end onto stationary bottom floor BEFORE in-place patchEl height growth
    const envBot = makeStreamEnv({ scrollTop: 900, viewportH: 600 });
    const b1 = envBot.makeRow('msg_b1', 300), b1_1 = envBot.makeRow('msg_b1_1', 300, { nested: true }), b1_2 = envBot.makeRow('msg_b1_2', 300, { nested: true });
    const b2 = envBot.makeRow('msg_b2', 200), b2_1 = envBot.makeRow('msg_b2_1', 200, { nested: true }), b2_2 = envBot.makeRow('msg_b2_2', 200, { nested: true });
    envBot.setRows([b1, b1_1, b1_2, b2, b2_1, b2_2]);
    ANCHOR.set(envBot.sc, { bottom: true, st: 900 });
    ANCHOR_OVERRIDDEN.clear();
    patchEl = (o) => { if (o === b1) o._h += 36; return true; }; // simulate floor toggle bar expanding b1 during patchEl
    placeKids = (live, plan) => { live._children = plan; envBot.link(); };
    const b1_3 = envBot.makeRow('msg_b1_3', 200, { nested: true });
    const nextPeer = [b2, b2_1, b2_2, b1, b1_1, b1_2, b1_3].map((x) => envBot.makeRow(x.dataset.mid, x._h, { nested: x._nested }));
    OWN.stream(envBot.list, { childNodes: nextPeer, children: nextPeer });
    const botPeerAnchor = ANCHOR.get(envBot.sc);
    const botPeerOverridden = ANCHOR_OVERRIDDEN.has(envBot.sc);
    const botPeerPick = botPeerAnchor?.refs?.[0]?.el?.dataset?.mid;
    const botPeerY = botPeerAnchor?.y; // must be 0 (pre-patch), NOT 36!

    // 3. At-bottom owner reply keeps stick-end
    const envOwn = makeStreamEnv({ scrollTop: 900, viewportH: 600 });
    const o1 = envOwn.makeRow('msg_o1', 300), o1_1 = envOwn.makeRow('msg_o1_1', 300, { nested: true }), o1_2 = envOwn.makeRow('msg_o1_2', 300, { nested: true });
    const o2 = envOwn.makeRow('msg_o2', 200), o2_1 = envOwn.makeRow('msg_o2_1', 200, { nested: true }), o2_2 = envOwn.makeRow('msg_o2_2', 200, { nested: true });
    envOwn.setRows([o1, o1_1, o1_2, o2, o2_1, o2_2]);
    ANCHOR.set(envOwn.sc, { bottom: true, st: 900 });
    ANCHOR_OVERRIDDEN.clear();
    mineIds.add('msg_o1_3');
    patchEl = () => true;
    placeKids = (live, plan) => { live._children = plan; envOwn.link(); };
    const nextOwn = [o2, o2_1, o2_2, o1, o1_1, o1_2, envOwn.makeRow('msg_o1_3', 200, { nested: true })].map((x) => envOwn.makeRow(x.dataset.mid, x._h, { nested: x._nested }));
    OWN.stream(envOwn.list, { childNodes: nextOwn, children: nextOwn });
    const ownKeptBottom = !!ANCHOR.get(envOwn.sc)?.bottom;

    // 4. Short non-overflowing topic (scrollMax <= 1.5) restores stick-end in afterPlace
    const envShort = makeStreamEnv({ scrollTop: 0, viewportH: 600 });
    const s1 = envShort.makeRow('msg_s1', 80), s2 = envShort.makeRow('msg_s2', 80);
    envShort.setRows([s1, s2]);
    ANCHOR.set(envShort.sc, { bottom: true, st: 0 });
    ANCHOR_OVERRIDDEN.clear();
    placeKids = (live, plan) => { live._children = plan; envShort.link(); };
    const nextShort = [s2, s1, envShort.makeRow('msg_s1_1', 80, { nested: true })].map((x) => envShort.makeRow(x.dataset.mid, x._h, { nested: x._nested }));
    OWN.stream(envShort.list, { childNodes: nextShort, children: nextShort });
    const shortKeptBottom = !!ANCHOR.get(envShort.sc)?.bottom;

    // 5. Scrolled-up: top-peeking old floor (150px) vs dominant stationary floor (450px) -> anchors stationary floor
    const envUp = makeStreamEnv({ scrollTop: 450, viewportH: 600 });
    const u1 = envUp.makeRow('msg_u1', 300), u1_1 = envUp.makeRow('msg_u1_1', 300, { nested: true });
    const u2 = envUp.makeRow('msg_u2', 200), u2_1 = envUp.makeRow('msg_u2_1', 250, { nested: true }), u3 = envUp.makeRow('msg_u3', 400);
    envUp.setRows([u1, u1_1, u2, u2_1, u3]);
    ANCHOR.set(envUp.sc, { st: 450, y: 0, refs: [anchorRef(envUp.sc, u1_1)] });
    ANCHOR_OVERRIDDEN.clear();
    placeKids = (live, plan) => { live._children = plan; envUp.link(); };
    const nextUp = [u2, u2_1, u3, u1, u1_1, envUp.makeRow('msg_u1_2', 180, { nested: true })].map((x) => envUp.makeRow(x.dataset.mid, x._h, { nested: x._nested }));
    OWN.stream(envUp.list, { childNodes: nextUp, children: nextUp });
    const upPick = ANCHOR.get(envUp.sc)?.refs?.[0]?.el?.dataset?.mid;
    const upY = ANCHOR.get(envUp.sc)?.y;

    // 6. Scrolled-up self-floor move: dominant moving floor (450px) vs bottom-peeking next floor (150px) -> anchors current floor
    const envSelf = makeStreamEnv({ scrollTop: 300, viewportH: 600 });
    const f0 = envSelf.makeRow('msg_f0', 300);
    const f2 = envSelf.makeRow('msg_f2', 200), f2_1 = envSelf.makeRow('msg_f2_1', 250, { nested: true });
    const f3 = envSelf.makeRow('msg_f3', 400);
    envSelf.setRows([f0, f2, f2_1, f3]);
    ANCHOR.set(envSelf.sc, { st: 300, y: 0, refs: [anchorRef(envSelf.sc, f2)] });
    ANCHOR_OVERRIDDEN.clear();
    placeKids = (live, plan) => { live._children = plan; envSelf.link(); };
    const nextSelf = [f0, f3, f2, f2_1, envSelf.makeRow('msg_f2_2', 180, { nested: true })].map((x) => envSelf.makeRow(x.dataset.mid, x._h, { nested: x._nested }));
    OWN.stream(envSelf.list, { childNodes: nextSelf, children: nextSelf });
    const selfPick = ANCHOR.get(envSelf.sc)?.refs?.[0]?.el?.dataset?.mid;

    // 7. LIS trap (8-row older floor vs 2-row bottom floor): stationary bottom floor still wins at bottom
    const envLis = makeStreamEnv({ scrollTop: 1000, viewportH: 600 });
    const lis1 = Array.from({ length: 8 }, (_, i) => envLis.makeRow('msg_l1_' + i, 150, { nested: i > 0 }));
    const lis2 = [envLis.makeRow('msg_l2_0', 200), envLis.makeRow('msg_l2_1', 200, { nested: true })];
    envLis.setRows([...lis1, ...lis2]);
    ANCHOR.set(envLis.sc, { bottom: true, st: 1000 });
    ANCHOR_OVERRIDDEN.clear();
    placeKids = (live, plan) => { live._children = plan; envLis.link(); };
    const nextLis = [...lis2, ...lis1, envLis.makeRow('msg_l1_8', 150, { nested: true })].map((x) => envLis.makeRow(x.dataset.mid, x._h, { nested: x._nested }));
    OWN.stream(envLis.list, { childNodes: nextLis, children: nextLis });
    const lisPick = ANCHOR.get(envLis.sc)?.refs?.[0]?.el?.dataset?.mid;

    // 8. Same bottom floor: two concurrent replies A, B swap to B, A when A settles -> must KEEP stick-end (both via streamFloorOf and via DOM data-nested)
    const envSame = makeStreamEnv({ scrollTop: 1500, viewportH: 600 });
    const sf1 = envSame.makeRow('msg_sf1', 400);
    const sf2 = envSame.makeRow('msg_sf2', 300);
    const sf2A = envSame.makeRow('typing', 700, { run: 'msg_sf2_a', nested: true });
    const sf2B = envSame.makeRow('typing', 700, { run: 'msg_sf2_b', nested: true });
    envSame.setRows([sf1, sf2, sf2A, sf2B]);
    ANCHOR.set(envSame.sc, { bottom: true, st: 1500 });
    ANCHOR_OVERRIDDEN.clear();
    ENGINE_PARTS.streamFloorOf = (k) => k.startsWith('msg_sf2') ? 'msg_sf2' : 'msg_sf1';
    placeKids = (live, plan) => { live._children = plan; envSame.link(); };
    const nextSame = [
      envSame.makeRow('msg_sf1', 400),
      envSame.makeRow('msg_sf2', 300),
      envSame.makeRow('typing', 700, { run: 'msg_sf2_b', nested: true }),
      envSame.makeRow('msg_sf2_a', 700, { nested: true }),
    ];
    OWN.stream(envSame.list, { childNodes: nextSame, children: nextSame });
    const sameFloorKeptBottom = !!ANCHOR.get(envSame.sc)?.bottom && !ANCHOR_OVERRIDDEN.has(envSame.sc);

    // 9. Timeline view (streamFloorOf returns null): intra-stream live reorder keeps stick-end
    const envTimeline = makeStreamEnv({ scrollTop: 1500, viewportH: 600 });
    const tl1 = envTimeline.makeRow('msg_tl1', 400);
    const tlA = envTimeline.makeRow('typing', 850, { run: 'msg_tl_a' });
    const tlB = envTimeline.makeRow('typing', 850, { run: 'msg_tl_b' });
    envTimeline.setRows([tl1, tlA, tlB]);
    ANCHOR.set(envTimeline.sc, { bottom: true, st: 1500 });
    ANCHOR_OVERRIDDEN.clear();
    ENGINE_PARTS.streamFloorOf = () => null;
    placeKids = (live, plan) => { live._children = plan; envTimeline.link(); };
    const nextTl = [
      envTimeline.makeRow('msg_tl1', 400),
      envTimeline.makeRow('typing', 850, { run: 'msg_tl_b' }),
      envTimeline.makeRow('msg_tl_a', 850),
    ];
    OWN.stream(envTimeline.list, { childNodes: nextTl, children: nextTl });
    const timelineKeptBottom = !!ANCHOR.get(envTimeline.sc)?.bottom && !ANCHOR_OVERRIDDEN.has(envTimeline.sc);

    placeKids = origPlaceKids;
    patchEl = origPatchEl;
    ENGINE_PARTS.streamIsMine = origMine;
    ENGINE_PARTS.streamFloorOf = origFloorOf;
    ANCHOR_OVERRIDDEN.clear();
  `);
  assert.deepEqual(value('clippedPicked'), ['msg_main']);
  assert.equal(value('botPeerOverridden'), true);
  assert.equal(value('botPeerPick'), 'msg_b2');
  assert.equal(value('botPeerY'), 0);
  assert.equal(value('ownKeptBottom'), true);
  assert.equal(value('shortKeptBottom'), true);
  assert.equal(value('upPick'), 'msg_u2');
  assert.equal(value('upY'), 150);
  assert.equal(value('selfPick'), 'msg_f2');
  assert.equal(value('lisPick'), 'msg_l2_0');
  assert.equal(value('sameFloorKeptBottom'), true);
  assert.equal(value('timelineKeptBottom'), true);
});

test('engine/units.js stays free of stream and message-specific identifiers', () => {
  const source = readFileSync(new URL('../console/pdl/engine/units.js', import.meta.url), 'utf8');
  assert.equal(/\b(stream|mid|ticks)\b/i.test(source), false, 'engine/units.js must not reference stream, mid, or ticks');
});

test('a view retires its old keyed and source reads when its rendered text stays the same', () => {
  const { run, value } = consoleRows();
  run(`
    RENDER_AFTER.length = 0;
    const keys = pdlTrack({ current: 'old', unused: { toJSON() { throw new Error('unread state'); } } }, 'visit');
    const sources = pdlReadSet();
    const visitVer = pdlKeyed('visits');
    function readVisit(key) { visitVer.get(key); sources.add(key); return 'same'; }
    function paint() {
      ctBegin();
      ctLeaf('view:owner', '', () => '<div>' + readVisit(keys.current) + '</div>');
      ctEnd();
      renderAfter(true);
    }
    paint();
    const hadOld = STATE_READS.has('~k:"visits"|"old"');
    keys.current = 'new';
    paint();
    const result = {
      hadOld,
      released: !STATE_READS.has('~k:"visits"|"old"'),
      hasNew: STATE_READS.has('~k:"visits"|"new"'),
      sources: Array.from(sources),
      state: Array.from(stateSnap(STATE_READS).keys()),
    };
  `);
  assert.deepEqual(value('result'), { hadOld: true, released: true, hasNew: true, sources: ['new'], state: ['visit.current'] });
});

test('partial redraw preserves container projection markers, drops inner view attributes, and falls back on container-root overlap', () => {
  const { run, value } = consoleRows();
  run(`
    function makeEl(attrs, tagName = 'ASIDE') {
      const map = Object.assign({}, attrs);
      return {
        nodeType: 1,
        tagName,
        parentElement: null,
        isConnected: true,
        style: { cursor: '' },
        get dataset() {
          const out = {};
          for (const [k, v] of Object.entries(map)) {
            if (!k.startsWith('data-')) continue;
            out[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
          }
          return out;
        },
        get attributes() { return Object.entries(map).map(([name, value]) => ({ name, value })); },
        hasAttribute(name) { return Object.prototype.hasOwnProperty.call(map, name); },
        getAttribute(name) { return Object.prototype.hasOwnProperty.call(map, name) ? map[name] : null; },
        setAttribute(name, value) { map[name] = String(value); },
        removeAttribute(name) { delete map[name]; },
        closest() { return null; },
        querySelectorAll() { return []; },
        _attrs: map,
      };
    }

    const parseRoot = (html) => {
      const head = (/^(?:\\s|<!--[\\s\\S]*?-->)*<([a-zA-Z][\\w-]*)([^>]*)>/.exec(html) || []);
      if (!head[1]) return null;
      const attrs = {};
      head[2].replace(/([\\w-]+)="([^"]*)"/g, (_, k, v) => { attrs[k] = v; return ''; });
      return makeEl(attrs, head[1].toUpperCase());
    };
    const origCreate = document.createElement;
    const origQsa = document.querySelectorAll;
    const pvNodes = new Map();
    document.createElement = () => {
      const tpl = { content: { childElementCount: 0, firstElementChild: null } };
      Object.defineProperty(tpl, 'innerHTML', {
        set(html) {
          const node = html ? parseRoot(html) : null;
          tpl.content.firstElementChild = node;
          tpl.content.childElementCount = node ? 1 : 0;
        },
      });
      return tpl;
    };
    document.body = { classList: { toggle() {} } };
    document.querySelectorAll = (selector) => {
      const match = /^\\[data-pv="(.*)"\\]$/.exec(selector);
      if (match && pvNodes.has(match[1])) return [pvNodes.get(match[1])];
      return origQsa.call(document, selector);
    };
    patchEl = (cur, next) => { syncAttrs(cur, next); return true; };
    popFieldsTake = () => ({});
    popFieldsPut = () => {};
    reuseNodes = () => new Map();
    reuseApply = () => {};
    scrimSync = () => {};
    applyTheme = () => {};
    treeFlush = () => {};
    SHELL_OWN = new Set();

    // 1. Sidebar container root (leaf:nav -> view:nav.workspace.shell@:) keeps projection data-c / data-layer in renderLocal
    // 2. Embedded bare view inside sidebar (view:nav.back.btn@:) drops its own data-c / data-layer in renderLocal
    const navViewKey = 'view:nav.workspace.shell@:';
    const backViewKey = 'view:nav.back.btn@:';
    const sidebarEl = makeEl({ class: 'nav', 'data-c': 'nav', 'data-layer': 'L2 L1', 'data-pv': navViewKey, 'data-q': '' });
    const backBtn = makeEl({ type: 'button', 'data-act': 'back', 'data-c': 'panel', 'data-layer': 'self-layer', 'data-pv': backViewKey }, 'BUTTON');
    pvNodes.set(navViewKey, sidebarEl);
    pvNodes.set(backViewKey, backBtn);

    let query = '';
    let backArgs = true;
    const drawInnerBack = () => ctLeaf(backViewKey, '', () => {
      if (READ_OWN) READ_OWN.add('~s.back');
      for (let i = 0; i < READ_SCOPES.length; i++) READ_SCOPES[i].add('~s.back');
      return backArgs
        ? '<button type="button" data-act="back" data-c="panel" data-layer="self-layer"></button>'
        : '<button type="button" data-act="back"></button>';
    });
    const drawNavLeaf = () => ctLeaf('leaf:nav', '', () => ({
      key: 'nav',
      html: ctLeaf(navViewKey, '', () => {
        if (READ_OWN) READ_OWN.add('~s.q');
        for (let i = 0; i < READ_SCOPES.length; i++) READ_SCOPES[i].add('~s.q');
        return '<aside class="nav" data-q="' + query + '">' + drawInnerBack() + '</aside>';
      }),
    }));

    // 3. Custom container root (leaf:customNav -> view:nav.custom.root@:) whose root button toggles data-c="panel"
    const customViewKey = 'view:nav.custom.root@:';
    const customRootEl = makeEl({ type: 'button', 'data-act': 'back', 'data-c': 'panel', 'data-layer': 'L2 L1', 'data-pv': customViewKey }, 'BUTTON');
    pvNodes.set(customViewKey, customRootEl);
    let customArgs = true;
    const drawCustomLeaf = () => ctLeaf('leaf:customNav', '', () => ({
      key: 'customNav',
      html: ctLeaf(customViewKey, '', () => {
        if (READ_OWN) READ_OWN.add('~s.custom');
        for (let i = 0; i < READ_SCOPES.length; i++) READ_SCOPES[i].add('~s.custom');
        return customArgs
          ? '<button type="button" data-act="back" data-c="panel"></button>'
          : '<button type="button" data-act="back"></button>';
      }),
    }));

    ctBegin();
    drawNavLeaf();
    drawCustomLeaf();
    ctEnd();

    // Case 1: Ordinary search on sidebar container root stays local and keeps data-c="nav" and data-layer="L2 L1"
    query = 'theme';
    const navDone = renderLocal(true, ['~s.q']);

    // Case 2: Embedded bare view inside sidebar drops data-c="panel" and data-layer="self-layer" cleanly in renderLocal
    backArgs = false;
    const backDropDone = renderLocal(true, ['~s.back']);
    const backArgsAfterDrop = actionArgs(backBtn);
    backArgs = true;
    renderLocal(true, ['~s.back']);
    const backArgsAfterAdd = actionArgs(backBtn);
    backArgs = false;
    renderLocal(true, ['~s.back']);
    const backArgsAfterSecondDrop = actionArgs(backBtn);

    // Case 3a: Container root removes its own data-c="panel" -> overlaps with projection, so renderLocal returns false
    // and restores CT_PIECE so full projection redraws leaf:customNav and stamps data-c="customNav"
    const customPrevPiece = CT_PIECE[customViewKey];
    customArgs = false;
    const customDropLocal = renderLocal(true, ['~s.custom']);
    const customPieceRestored = CT_PIECE[customViewKey] === customPrevPiece;
    const customLeafInvalidated = CT_PIECE['leaf:customNav'].sig === null;

    // Simulate the full projection fallback redrawing leaf:customNav, then check subsequent local redraws stay local
    ctBegin();
    const customRedrawn = drawCustomLeaf();
    ctEnd();
    customRootEl.setAttribute('data-c', 'customNav');
    customArgs = true;
    const customAddLocal = renderLocal(true, ['~s.custom']);

    // The empty fragment reappears inside its mounted view without shell projection.
    const extraKey = 'view:extra@:', hostKey = 'view:extra.host@:';
    const extraEl = makeEl({ 'data-pv': hostKey, 'data-local': 'empty' });
    pvNodes.set(hostKey, extraEl);
    let extra = false;
    const drawWithExtra = () => ctLeaf(hostKey, '', () => {
      const content = ctLeaf(extraKey, '', () => {
        readNote('~s.extra');
        return extra ? '<p>new</p><p>more</p>' : '';
      }, false);
      return '<aside data-local="' + (content ? 'present' : 'empty') + '">' + content + '</aside>';
    });
    ctBegin();
    drawWithExtra();
    ctEnd();
    extra = true;
    const mountedExtra = renderLocal(true, ['~s.extra']) && extraEl.getAttribute('data-local') === 'present';

    document.createElement = origCreate;
    document.querySelectorAll = origQsa;
  `);
  assert.equal(run('navDone'), true);
  assert.equal(run('backDropDone'), true);
  assert.deepEqual(value('sidebarEl._attrs'), {
    class: 'nav',
    'data-c': 'nav',
    'data-layer': 'L2 L1',
    'data-pv': 'view:nav.workspace.shell@:',
    'data-q': 'theme',
  });
  assert.deepEqual(value('backBtn._attrs'), {
    type: 'button',
    'data-act': 'back',
    'data-pv': 'view:nav.back.btn@:',
  });
  assert.equal(run('backArgsAfterDrop.c'), undefined);
  assert.equal(run('backArgsAfterDrop.layer'), undefined);
  assert.equal(run('backArgsAfterAdd.c'), 'panel');
  assert.equal(run('backArgsAfterSecondDrop.c'), undefined);
  assert.equal(run('customDropLocal'), false);
  assert.equal(run('customPieceRestored'), true);
  assert.equal(run('customLeafInvalidated'), true);
  assert.doesNotMatch(run('customRedrawn.html') as string, /data-c="/);
  assert.equal(run('customAddLocal'), false);
  assert.equal(run('mountedExtra'), true);
});

test('localRoot=false omits data-pv so enclosing container localRoot owns local redraw', () => {
  const { run, value } = consoleRows();
  run(`
    const pvNodes = new Map();
    function makeEl(initial = {}, tagName = 'DIV') {
      const attrs = { ...initial };
      return {
        nodeType: 1, tagName, isConnected: true, style: { cursor: '' }, _attrs: attrs,
        get attributes() { return Object.keys(attrs).map(name => ({ name, value: attrs[name] })); },
        hasAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name); },
        getAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null; },
        setAttribute(name, value) { attrs[name] = String(value); },
        removeAttribute(name) { delete attrs[name]; },
        closest() { return null; },
        querySelectorAll() { return []; },
      };
    }
    const origCreate = document.createElement, origQsa = document.querySelectorAll;
    document.createElement = (tag) => {
      if (tag !== 'template') return origCreate.call(document, tag);
      let raw = '';
      return {
        set innerHTML(html) { raw = String(html || ''); },
        get innerHTML() { return raw; },
        get content() {
          const m = /^\\s*<([a-zA-Z0-9-]+)([^>]*)>/.exec(raw);
          if (!m) return { childElementCount: 0, firstElementChild: null };
          const attrs = {};
          for (const a of m[2].matchAll(/([\\w:-]+)="([^"]*)"/g)) attrs[a[1]] = a[2];
          const el = makeEl(attrs, m[1].toUpperCase());
          return { childElementCount: 1, firstElementChild: el };
        },
      };
    };
    document.body = { classList: { toggle() {} } };
    document.querySelectorAll = (selector) => {
      const match = /^\\[data-pv="(.*)"\\]$/.exec(selector);
      if (match && pvNodes.has(match[1])) return [pvNodes.get(match[1])];
      return origQsa.call(document, selector);
    };
    patchEl = (cur, next) => { syncAttrs(cur, next); return true; };
    popFieldsTake = () => ({});
    popFieldsPut = () => {};
    reuseNodes = () => new Map();
    reuseApply = () => {};
    scrimSync = () => {};
    applyTheme = () => {};
    treeFlush = () => {};
    SHELL_OWN = new Set();

    let trashCount = 1;
    const navRootKey = 'view:nav:workspace';
    const bareViewKey = 'view:nav.workspace.shell@:';
    const navEl = makeEl({ class: 'nav', 'data-c': 'nav', 'data-layer': 'L1', 'data-pv': navRootKey, 'data-trash': '1' }, 'ASIDE');
    pvNodes.set(navRootKey, navEl);

    let firstHtml = '';
    const drawNav = () => ctLeaf('leaf:nav', '', () => {
      const html = ctLeaf(navRootKey, 'workspace', () => ctLeaf(bareViewKey, '', () => {
        readNote('~vm:hlTrashNav');
        return '<aside class="nav" data-trash="' + trashCount + '"></aside>';
      }, false), true);
      firstHtml = html;
      return { key: 'nav', html };
    });

    ctBegin();
    drawNav();
    ctEnd();

    trashCount = 2;
    const localOk = renderLocal(true, ['~vm:hlTrashNav']);
    const barePiece = CT_PIECE[bareViewKey]?.piece || '';
    const leafOwnSize = CT_PIECE['leaf:nav']?.own?.size ?? -1;

    document.createElement = origCreate;
    document.querySelectorAll = origQsa;
  `);
  assert.doesNotMatch(run('barePiece') as string, /data-pv=/, 'bare view (localRoot=false) must not stamp data-pv');
  assert.match(run('firstHtml') as string, /data-pv="view:nav:workspace"/, 'enclosing localRoot=true stamps its own data-pv');
  assert.equal(run('leafOwnSize'), 0, 'leaf:nav owns no inner view reads');
  assert.equal(run('localOk'), true, 'updating inner bare view redraws via enclosing view:nav:workspace in renderLocal');
  assert.deepEqual(value('navEl._attrs'), {
    class: 'nav',
    'data-c': 'nav',
    'data-layer': 'L1',
    'data-pv': 'view:nav:workspace',
    'data-trash': '2',
  });
});

test('keptStub returns empty localRoot pieces unchanged on cache reuse, equal recompute, and restore', () => {
  const { run, value } = consoleRows();
  run(`
    const pvNodes = new Map();
    function makeEl(initial = {}, tagName = 'DIV') {
      const attrs = { ...initial };
      return {
        nodeType: 1, tagName, isConnected: true, style: { cursor: '' }, _attrs: attrs,
        get attributes() { return Object.keys(attrs).map(name => ({ name, value: attrs[name] })); },
        hasAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name); },
        getAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null; },
        setAttribute(name, value) { attrs[name] = String(value); },
        removeAttribute(name) { delete attrs[name]; },
        closest() { return null; },
        querySelectorAll() { return []; },
      };
    }
    const origCreate = document.createElement, origQsa = document.querySelectorAll;
    document.createElement = (tag) => {
      if (tag !== 'template') return origCreate.call(document, tag);
      let raw = '';
      return {
        set innerHTML(html) { raw = String(html || ''); },
        get innerHTML() { return raw; },
        get content() {
          const m = /^\\s*<([a-zA-Z0-9-]+)([^>]*)>/.exec(raw);
          if (!m) return { childElementCount: 0, firstElementChild: null };
          const attrs = {};
          for (const a of m[2].matchAll(/([\\w:-]+)="([^"]*)"/g)) attrs[a[1]] = a[2];
          return { childElementCount: 1, firstElementChild: makeEl(attrs, m[1].toUpperCase()) };
        },
      };
    };
    document.body = { classList: { toggle() {} } };
    document.querySelectorAll = (selector) => {
      const match = /^\\[data-pv="(.*)"\\]$/.exec(selector);
      if (match && pvNodes.has(match[1])) return [pvNodes.get(match[1])];
      return origQsa.call(document, selector);
    };
    patchEl = (cur, next) => { syncAttrs(cur, next); return true; };
    popFieldsTake = () => ({});
    popFieldsPut = () => {};
    reuseNodes = () => new Map();
    reuseApply = () => {};
    scrimSync = () => {};
    applyTheme = () => {};
    treeFlush = () => {};
    SHELL_OWN = new Set();

    let empty = true;
    let label = 'v1';
    const navRootKey = 'view:nav:workspace';
    const drawNav = () => ctLeaf('leaf:nav', '', () => {
      const html = ctLeaf(navRootKey, 'workspace', () => {
        readNote('~vm:hlTrashNav');
        return empty ? '' : '<aside class="nav" data-label="' + label + '"></aside>';
      }, true);
      return html ? { key: 'nav', html } : null;
    });

    // 1. Initial projection while empty
    RENDER_CHANGED = null;
    ctBegin();
    const first = drawNav();
    ctEnd();

    // 2. Repeated projection hitting cache reuse path (RENDER_CHANGED = [])
    RENDER_CHANGED = [];
    ctBegin();
    const cached = drawNav();
    ctEnd();

    // 3. Recompute hitting equal-output path (RENDER_CHANGED = ['~vm:hlTrashNav'], still empty)
    RENDER_CHANGED = ['~vm:hlTrashNav'];
    ctBegin();
    const recomputed = drawNav();
    ctEnd();

    // 4. Subsequent renderLocal with no hit must stay local (no LEAF_ERR blocking renderLocal)
    const errWhileEmpty = { ...LEAF_ERR };
    const localWhileEmpty = renderLocal(true, []);

    // 5. Restore non-empty nav and verify subsequent renderLocal works
    empty = false;
    RENDER_CHANGED = ['~vm:hlTrashNav'];
    ctBegin();
    const restored = drawNav();
    ctEnd();
    const navEl = makeEl({ class: 'nav', 'data-c': 'nav', 'data-layer': 'L1', 'data-pv': navRootKey, 'data-label': 'v1' }, 'ASIDE');
    pvNodes.set(navRootKey, navEl);
    label = 'v2';
    const localAfterRestore = renderLocal(true, ['~vm:hlTrashNav']);
    const errAfterRestore = { ...LEAF_ERR };

    RENDER_CHANGED = null;
    document.createElement = origCreate;
    document.querySelectorAll = origQsa;
  `);
  assert.equal(run('first'), null);
  assert.equal(run('cached'), null);
  assert.equal(run('recomputed'), null);
  assert.deepEqual(value('errWhileEmpty'), {});
  assert.equal(run('localWhileEmpty'), true);
  assert.match(run('restored.html') as string, /data-pv="view:nav:workspace"/);
  assert.equal(run('localAfterRestore'), true);
  assert.deepEqual(value('errAfterRestore'), {});
  assert.equal(run('navEl.getAttribute("data-label")'), 'v2');
});

test('ancestor stale skips redraw when live DOM is kept, materializes fresh HTML on remount, and never masks A->B->A flips', () => {
  const { run, value } = consoleRows();
  run(`
    const items = pdlKeyed('staleRows');
    items.set('a', { id: 'a', label: 'A1' });
    items.set('b', { id: 'b', label: 'B1' });
    keyedChanged();

    let navDraws = 0;
    let shellTag = 'v1';
    const drawNav = () => ctLeaf('leaf:nav', '', () => {
      navDraws++;
      readNote('~s.shellTag');
      const body = ctLeaf('view:nav.list@:', '', () => {
        const u = pdlUnits({
          id: 'nav-list',
          items: pdlKeyedList(['a', 'b'], (id) => items.get(id)),
          draw: (row) => '<div class="row">' + h(row.label) + '</div>',
        });
        return '<div class="vw-view" data-view="nav.list">' + u.html + '</div>';
      }, true);
      return { key: 'nav', html: '<aside class="nav" data-tag="' + shellTag + '">' + body + '</aside>' };
    });

    // 1. Initial draw + mount units
    RENDER_CHANGED = null;
    ctBegin();
    drawNav();
    ctEnd();
    mountUnits({ units: ROW_UNITS.get('nav-list') });
    const initialDraws = navDraws;

    // 2. Tier-1 row patch marks ancestors stale without clearing sig
    items.set('a', { id: 'a', label: 'A2' });
    const patched = updateRows();
    const sigAfterPatch = CT_PIECE['leaf:nav'].sig;
    const staleAfterPatch = CT_PIECE['leaf:nav'].stale;

    // 3. Subsequent projection with unrelated changes keeps leaf:nav without redrawing
    RENDER_CHANGED = ['~s.unrelated'];
    ctBegin();
    const keptPiece = drawNav();
    ctEnd();
    const drawsAfterKeep = navDraws;

    // 4. Materializing the stale stub (e.g. remount into new DOM via keptExpand) redraws fresh HTML containing A2
    const materialized = keptExpand(keptPiece.html);
    const staleAfterMaterialize = CT_PIECE['leaf:nav'].stale;

    // 5. A->B->A: Tier-1 patches A2->A3 (marking view stale), then view redraws with A2 again -> must NOT falsely return keptStub
    items.set('a', { id: 'a', label: 'A3' });
    updateRows();
    items.set('a', { id: 'a', label: 'A2' });
    RENDER_CHANGED = ['~s.shellTag'].concat(keyedChanged());
    ctBegin();
    const flipped = drawNav();
    ctEnd();

    RENDER_CHANGED = null;
    globalThis.__staleRes = {
      initialDraws, patched, sigAfterPatch, staleAfterPatch, drawsAfterKeep,
      keptStubReturned: keptPiece.html.includes('data-kept="leaf:nav"'),
      materializedHasA2: materialized.includes('>A2<'),
      staleAfterMaterialize,
      flippedReturnedFresh: !flipped.html.includes('data-kept="leaf:nav"') && flipped.html.includes('>A2<'),
      verify: pdlUnitsVerifyLog(),
    };
  `);
  assert.deepEqual(value('__staleRes'), {
    initialDraws: 1,
    patched: 'a',
    sigAfterPatch: '',
    staleAfterPatch: true,
    drawsAfterKeep: 1,
    keptStubReturned: true,
    materializedHasA2: true,
    staleAfterMaterialize: false,
    flippedReturnedFresh: true,
    verify: [],
  });
});

test('piecesStale propagates late reads from Tier-1 row patches and Tier-2 renderLocal child views into ancestor reads', () => {
  const { run, value } = consoleRows();
  run(`
    // 1. Tier-1 row patch starts reading a new keyed value -> ancestor reads includes it,
    //    so a subsequent full pass when only that new key changes redraws the enclosing container.
    const rows = pdlKeyed('lateRows'), late = pdlKeyed('late');
    rows.set('a', { id: 'a', more: false });
    late.set('a', 'L1');
    keyedChanged();

    const drawNav = () => ctLeaf('leaf:nav', '', () => {
      const body = ctLeaf('view:nav.late@:', '', () => {
        const u = pdlUnits({
          id: 'late-list',
          items: pdlKeyedList(['a'], (id) => rows.get(id)),
          draw: (row) => {
            const extra = row.more ? late.get(row.id) : '';
            const shape = extra === 'L2' ? 'tall' : 'flat';
            return { html: '<div class="row" data-shape="' + shape + '">' + h(extra) + '</div>', meta: { shape } };
          },
        });
        return '<div class="vw-view" data-view="nav.late">' + u.html + '</div>';
      }, true);
      return { key: 'nav', html: '<aside class="nav">' + body + '</aside>' };
    });

    RENDER_CHANGED = null;
    ctBegin(); drawNav(); ctEnd();
    mountUnits({ units: ROW_UNITS.get('late-list') });
    rows.set('a', { id: 'a', more: true });          // patched in place: the row now reads late|a as well
    const patched = updateRows();
    const rowWatchedInReads = Array.from(CT_PIECE['leaf:nav'].reads).some((r) => r.includes('"late"'));
    late.set('a', 'L2');                             // only that changes, and the row changes shape: its view must be redrawn
    RENDER_CHANGED = keyedChanged();
    unitsPlanRows(RENDER_CHANGED, new Set(), new Set());
    ctBegin(); const full = drawNav(); ctEnd();
    RENDER_CHANGED = null;

    // 2. Tier-2 renderLocal child view starts reading a new keyed value -> ancestor reads includes it,
    //    so a subsequent full pass when only that new key changes redraws the enclosing container cleanly.
    const gate = pdlKeyed('viewGate'), extra = pdlKeyed('viewExtra');
    gate.set('on', false);
    extra.set('v', 'E1');
    keyedChanged();
    const pvNodes = new Map();
    const makeEl = (attrs, tagName = 'DIV') => {
      const map = { ...attrs };
      return {
        nodeType: 1, tagName, parentElement: null, isConnected: true, style: { cursor: '' }, _attrs: map,
        get attributes() { return Object.entries(map).map(([name, value]) => ({ name, value })); },
        hasAttribute(name) { return Object.prototype.hasOwnProperty.call(map, name); },
        getAttribute(name) { return Object.prototype.hasOwnProperty.call(map, name) ? map[name] : null; },
        setAttribute(name, value) { map[name] = String(value); },
        removeAttribute(name) { delete map[name]; },
        closest() { return null; },
        querySelectorAll() { return []; },
      };
    };
    const origCreate = document.createElement, origQsa = document.querySelectorAll;
    document.createElement = () => {
      const tpl = { content: { childElementCount: 0, firstElementChild: null } };
      Object.defineProperty(tpl, 'innerHTML', {
        set(html) {
          const m = /^\\s*<([a-zA-Z][\\w-]*)([^>]*)>/.exec(html || '');
          const attrs = {};
          if (m) m[2].replace(/([\\w:-]+)="([^"]*)"/g, (_, k, v) => { attrs[k] = v; return ''; });
          tpl.content.firstElementChild = m ? makeEl(attrs, m[1].toUpperCase()) : null;
          tpl.content.childElementCount = m ? 1 : 0;
        },
      });
      return tpl;
    };
    document.body = { classList: { toggle() {} } };
    document.querySelectorAll = (sel) => {
      const m = /^\\[data-pv="(.*)"\\]$/.exec(sel);
      if (m && pvNodes.has(m[1])) return [pvNodes.get(m[1])];
      return origQsa.call(document, sel);
    };
    patchEl = (cur, next) => { syncAttrs(cur, next); return true; };
    popFieldsTake = () => ({}); popFieldsPut = () => {};
    reuseNodes = () => new Map(); reuseApply = () => {};
    scrimSync = () => {}; applyTheme = () => {}; treeFlush = () => {};
    SHELL_OWN = new Set();

    const childKey = 'view:nav.lateChild@:';
    const drawWithChild = () => ctLeaf('leaf:lateBox', '', () => ({
      key: 'lateBox',
      html: '<aside class="nav">' + ctLeaf(childKey, '', () => {
        const text = gate.get('on') ? extra.get('v') : 'off';
        return '<div class="vw-view" data-view="nav.lateChild" data-v="' + text + '">' + text + '</div>';
      }, true) + '</aside>',
    }));
    ctBegin(); drawWithChild(); ctEnd();
    pvNodes.set(childKey, makeEl({ class: 'vw-view', 'data-view': 'nav.lateChild', 'data-pv': childKey, 'data-v': 'off' }));

    gate.set('on', true);
    const localOk = renderLocal(true, keyedChanged());
    const childWatchedInReads = Array.from(CT_PIECE['leaf:lateBox'].reads).some((r) => r.includes('"viewExtra"'));

    extra.set('v', 'E2');
    RENDER_CHANGED = keyedChanged();
    ctBegin(); const fullChild = drawWithChild(); ctEnd();
    RENDER_CHANGED = null;

    document.createElement = origCreate;
    document.querySelectorAll = origQsa;

    globalThis.__late = {
      patched, rowWatchedInReads, rowFresh: full.html.includes('>L2<'),
      localOk, childWatchedInReads, childFresh: fullChild.html.includes('>E2<'),
      verify: pdlUnitsVerifyLog(),
    };
  `);
  assert.deepEqual(value('__late'), {
    patched: 'a',
    rowWatchedInReads: true,
    rowFresh: true,
    localOk: true,
    childWatchedInReads: true,
    childFresh: true,
    verify: [],
  });
});

test('renderAll keeps row-only containers, materializes detached stubs, and skips covered-layer patches', () => {
  const { run, value } = consoleRows();
  run(`
    const rows = pdlKeyed('allRows'), shellKey = pdlKeyed('allShell');
    rows.set('a', 'A1');
    rows.set('b', 'B1');
    shellKey.set('x', 'S1');
    keyedChanged();

    let navDraws = 0, mountMode = 'keep', visibleLayers = { L1: true };
    const makeNode = (uk, html, layerId, covered = false) => {
      const n = {
        nodeType: 1, tagName: 'DIV', html, isConnected: true, dataset: { uk },
        parentElement: null,
        closest(sel) {
          if (sel === '[data-layer]') return layerId ? { dataset: { layer: layerId } } : null;
          if (sel === '.layer-covered') return n._covered ? n : null;
          return null;
        },
        _covered: covered,
      };
      return n;
    };

    const liveNodes = new Map();
    const origQsa = document.querySelectorAll, origCreate = document.createElement;
    document.body = { classList: { toggle() {} } };
    document.querySelectorAll = (sel) => {
      if (sel === '[data-uk], [data-units-container]') return Array.from(liveNodes.values());
      const m = /^\\[data-uk="(.*)"\\]$/.exec(sel);
      if (m) {
        const node = liveNodes.get(m[1]);
        return node ? [node] : [];
      }
      if (sel === '[data-kept]') return Array.from(globalThis.__stubs || []);
      return [];
    };
    document.createElement = () => {
      const tpl = { content: { firstElementChild: null } };
      Object.defineProperty(tpl, 'innerHTML', {
        set(html) { tpl.content.firstElementChild = { nodeType: 1, outerHTML: html, html, attributes: [], hasAttribute() { return false; }, setAttribute() {} }; },
      });
      return tpl;
    };
    patchEl = (node, next) => { node.html = next.html; return true; };

    // Stub shell plumbing around renderAll
    globalThis.bgState = () => ({});
    S.tweaks = S.tweaks || {};
    globalThis.space = () => 'ws';
    globalThis.ctGridSync = () => {};
    globalThis.pdlTree = () => ({ key: 'root', kids: [] });
    globalThis.overlaysRead = () => '';
    globalThis.popFieldsTake = () => ({});
    globalThis.popFieldsPut = () => {};
    globalThis.reuseNodes = () => new Map();
    globalThis.reuseApply = () => {};
    globalThis.scrimSync = () => {};
    globalThis.popSnap = () => false;
    globalThis.applyTheme = () => {};
    globalThis.treeFlush = () => {};
    globalThis.anchorKeepAll = () => {};
    globalThis.navCapture = () => {
      const fn = () => false;
      fn.vis = { ...visibleLayers };
      return fn;
    };
    globalThis.navPlace = () => () => {};
    globalThis.projPieces = () => {
      shellKey.get('x');
      const navPiece = ctLeaf('leaf:nav', '', () => {
        navDraws++;
        const view = ctLeaf('view:nav.list@:', '', () => {
          const u = pdlUnits({
            id: 'nav-rows',
            items: pdlKeyedList(['a', 'b'], (id) => rows.get(id)),
            draw: (val, _r, key) => '<div class="row">' + key + ':' + val + '</div>',
          });
          return '<div class="vw-view" data-view="nav.list">' + u.html + '</div>';
        }, true);
        return { key: 'nav', html: '<aside class="nav">' + view + '</aside>', col: '200px' };
      });
      return [navPiece];
    };
    globalThis.__stubs = [];
    globalThis.__materialized = [];
    globalThis.mountShell = (_cls, _style, _key, pieces) => {
      globalThis.__stubs = [];
      if (mountMode === 'keep') return;
      // Detach live nodes to simulate remount or covering
      liveNodes.forEach((n) => { n.isConnected = false; });
      if (mountMode === 'detach-stub') {
        const html = pieces[0].html;
        if (html.includes('data-kept="leaf:nav"')) {
          globalThis.__stubs.push({
            dataset: { kept: 'leaf:nav' }, attributes: [], hasAttribute() { return false; },
            replaceWith(frag) { globalThis.__materialized.push(frag.firstElementChild?.html || ''); },
          });
        }
      }
    };

    // Initial full paint
    RENDER_CHANGED = null;
    renderAll(true);
    ROW_UNITS.get('nav-rows').units.forEach((u) => {
      liveNodes.set(u.unitKey, makeNode(u.unitKey, u.html, 'L1'));
    });
    const draws0 = navDraws;

    // 1. Shell changes (forces renderAll) + 1 row changes while live DOM kept -> leaf:nav NOT redrawn, row patched in place
    shellKey.set('x', 'S2');
    rows.set('a', 'A2');
    RENDER_CHANGED = keyedChanged();
    renderAll(true);
    const draws1 = navDraws;
    const nodeAHtml1 = liveNodes.get(ROW_UNITS.get('nav-rows').units.get('a').unitKey).html;

    // 2. Shell changes + row 'b' changes, mountShell replaces leaf:nav with [data-kept] stub (not covered) -> must materialize fresh B2
    mountMode = 'detach-stub';
    shellKey.set('x', 'S3');
    rows.set('b', 'B2');
    RENDER_CHANGED = keyedChanged();
    renderAll(true);
    const draws2 = navDraws;
    const materializedHasB2 = globalThis.__materialized.some((s) => s.includes('b:B2'));

    // Re-mount fresh nodes on layer L1
    liveNodes.clear();
    ROW_UNITS.get('nav-rows').units.forEach((u) => {
      liveNodes.set(u.unitKey, makeNode(u.unitKey, u.html, 'L1'));
    });

    // 3. Layer L1 becomes covered this frame while row 'a' changes -> no forced piecesStale/keptMaterialize, unit marked dirty
    mountMode = 'covered';
    visibleLayers = { L1: false };
    shellKey.set('x', 'S4');
    rows.set('a', 'A3');
    RENDER_CHANGED = keyedChanged();
    const staleBeforeCover = CT_PIECE['leaf:nav'].stale;
    renderAll(true);
    const draws3 = navDraws;
    const unitADirty = ROW_UNITS.get('nav-rows').units.get('a').dirty;
    const ownerSigAfterCover = CT_PIECE['view:nav.list@:'].sig;

    document.querySelectorAll = origQsa;
    document.createElement = origCreate;

    globalThis.__renderAllRowRes = {
      draws0, draws1, nodeAHtml1HasA2: nodeAHtml1.includes('a:A2'),
      draws2, materializedHasB2,
      staleBeforeCover, draws3, unitADirty, ownerSigAfterCover,
    };
  `);
  assert.deepEqual(value('__renderAllRowRes'), {
    draws0: 1,
    draws1: 1,
    nodeAHtml1HasA2: true,
    draws2: 2,
    materializedHasB2: true,
    staleBeforeCover: false,
    draws3: 2,
    unitADirty: true,
    ownerSigAfterCover: null,
  });
});

test('renderAll handles nested branch row patches and shape upgrades when an ancestor piece is dirty, and preserves reads from null ctLeaf', () => {
  const { run, value } = consoleRows();
  run(`
    const outerKey = pdlKeyed('outerSig');
    const rowData = pdlKeyed('branchRow');
    const optKey = pdlKeyed('optLeaf');
    outerKey.set('k', 'O1');
    rowData.set('c1', { text: 'C1', shape: 'leaf' });
    optKey.set('on', false);

    let outerDraws = 0, branchDraws = 0, optDraws = 0;
    const liveNodes = new Map();
    const makeEl = (uk, html) => ({
      isConnected: true,
      dataset: { uk },
      html,
      parentElement: { tagName: 'DIV' },
      closest() { return null; },
      replaceWith(frag) { this.html = frag.innerHTML || frag.firstElementChild?.outerHTML || ''; },
    });
    const origQsa = document.querySelectorAll;
    const origCreate = document.createElement;
    document.querySelectorAll = (sel) => {
      const m = /\\[data-uk="([^"]+)"\\]/.exec(sel);
      if (m) {
        const uk = m[1].replace(/\\\\(.)/g, '$1');
        const el = liveNodes.get(uk);
        return el ? [el] : [];
      }
      return origQsa.call(document, sel);
    };
    document.createElement = (tag) => {
      if (tag === 'template') {
        let html = '';
        return {
          set innerHTML(v) { html = String(v); },
          get innerHTML() { return html; },
          get content() { return { firstElementChild: { outerHTML: html, nodeType: 1, tagName: 'DIV', hasAttribute: () => false, getAttribute: () => null }, childElementCount: 1, innerHTML: html }; },
        };
      }
      return origCreate.call(document, tag);
    };
    globalThis.patchEl = (el, node) => { el.html = node.outerHTML; return true; };
    globalThis.segInvalidate = () => {};
    globalThis.bgState = () => ({ shell: '', g: 0 });
    globalThis.navCapture = () => { const fn = () => false; fn.vis = {}; return fn; };
    globalThis.navPlace = () => () => {};
    globalThis.ctGridSync = () => {};
    globalThis.overlaysRead = () => '';
    globalThis.mountShell = () => {};
    globalThis.popFieldsTake = () => null;
    globalThis.popFieldsPut = () => {};
    globalThis.popSnap = () => false;
    globalThis.reuseNodes = () => null;
    globalThis.reuseApply = () => {};
    globalThis.scrimSync = () => {};
    globalThis.applyTheme = () => {};
    globalThis.treeFlush = () => {};
    globalThis.scKeys = () => [];
    globalThis.anchorKeepAll = () => {};
    globalThis.renderAfter = () => {};
    globalThis.space = () => 'workspace';
    globalThis.pdlTree = () => ({ key: 'shell' });
    globalThis.projPieces = () => {
      const outer = ctLeaf('leaf:outer', '', () => {
        outerDraws++;
        outerKey.get('k');
        const branch = ctLeaf('view:branch@:', 'b', () => {
          branchDraws++;
          const u = pdlUnits({
            id: 'branch-rows',
            items: [{ id: 'c1' }],
            keyOf: (it) => it.id,
            draw: (it) => {
              const v = rowData.get(it.id);
              return { html: '<div class="row">' + v.shape + ':' + v.text + '</div>', meta: { shape: v.shape } };
            },
          });
          return '<div class="lr-kids">' + u.html + '</div>';
        }, true);
        return { key: 'outer', html: '<div class="outer">' + branch + '</div>', col: '1fr' };
      });
      const opt = ctLeaf('leaf:opt', '', () => {
        optDraws++;
        if (!optKey.get('on')) return null;
        return { key: 'opt', html: '<aside class="opt">OPEN</aside>', col: '300px' };
      });
      return opt ? [outer, opt] : [outer];
    };

    // Initial full paint: opt returns null, so optKey|on must bubble back into SHELL_OWN
    RENDER_CHANGED = null;
    renderAll(true);
    const shellOwnsOptWhenNull = SHELL_OWN.has('~k:"optLeaf"|"on"');
    const u0 = ROW_UNITS.get('branch-rows').units.get('c1');
    liveNodes.set(u0.unitKey, makeEl(u0.unitKey, u0.html));
    keyedChanged();

    // 1. Ancestor (leaf:outer) is dirty AND child branch row text changes (same shape) -> branch stays cached, row patches in place
    outerKey.set('k', 'O2');
    rowData.set('c1', { text: 'C2', shape: 'leaf' });
    RENDER_CHANGED = keyedChanged();
    renderAll(true);
    const afterSameShape = {
      outerDraws, branchDraws,
      nodeHtml: liveNodes.get(u0.unitKey).html,
      branchStale: CT_PIECE['view:branch@:'].stale,
    };

    // 2. Ancestor (leaf:outer) is dirty AND child branch row shape changes (leaf -> branch) -> unitsPlanRows upgrades view:branch@:
    outerKey.set('k', 'O3');
    rowData.set('c1', { text: 'C3', shape: 'branch' });
    RENDER_CHANGED = keyedChanged();
    renderAll(true);
    const afterShapeUpgrade = {
      outerDraws, branchDraws,
      unitHtml: ROW_UNITS.get('branch-rows').units.get('c1').html,
    };

    // 3. optKey flips false -> true -> renderLocal MUST fall back to renderAll because SHELL_OWN kept optKey|on
    optKey.set('on', true);
    const localResult = renderLocal(true, keyedChanged());

    document.querySelectorAll = origQsa;
    document.createElement = origCreate;

    globalThis.__nestedRes = {
      shellOwnsOptWhenNull,
      afterSameShape: {
        outerDraws: afterSameShape.outerDraws,
        branchDraws: afterSameShape.branchDraws,
        hasC2: afterSameShape.nodeHtml.includes('leaf:C2'),
        branchStale: afterSameShape.branchStale,
      },
      afterShapeUpgrade: {
        outerDraws: afterShapeUpgrade.outerDraws,
        branchDraws: afterShapeUpgrade.branchDraws,
        hasBranchC3: afterShapeUpgrade.unitHtml.includes('branch:C3'),
      },
      localFellBackForNullLeaf: localResult === false,
    };
  `);
  assert.deepEqual(value('__nestedRes'), {
    shellOwnsOptWhenNull: true,
    afterSameShape: {
      outerDraws: 2,
      branchDraws: 1,
      hasC2: true,
      branchStale: true,
    },
    afterShapeUpgrade: {
      outerDraws: 3,
      branchDraws: 2,
      hasBranchC3: true,
    },
    localFellBackForNullLeaf: true,
  });
});

test('pdlPluginNeed updates locally without renderForget, handles deferred inserts via PDL_INSERT_SKIPS, and subscribes lazy popups/components', async () => {
  const { run, value } = consoleRows();
  await run(`(async () => {
    let releaseNormal, releaseDeferred, releasePop, releaseComp;
    const pending = {
      normal: new Promise((r) => { releaseNormal = r; }),
      withIns: new Promise((r) => { releaseDeferred = r; }),
      lazyPop: new Promise((r) => { releasePop = r; }),
      lazyComp: new Promise((r) => { releaseComp = r; }),
    };
    let renders = 0;
    globalThis.render = () => { renders++; };
    globalThis.pdlTreeChanged = () => { globalThis.__treeChanges = (globalThis.__treeChanges || 0) + 1; RENDER_GEN++; };
    ENGINE_PARTS.pluginLoad = (pk) => pending[pk];
    ENGINE_PARTS.framePopup = (k) => '<div data-frame-pop="' + k + '">POP_OK</div>';
    S.plugins = {
      normal: { installed: true, on: true },
      withIns: { installed: true, on: true },
      lazyPop: { installed: true, on: true },
      lazyComp: { installed: true, on: true },
    };
    PDL_PLUGIN_FRAGS.normal = { views: { 'normal.v1': {}, 'normal.v2': {} } };
    PDL_PLUGIN_FRAGS.withIns = { views: { 'withIns.v': {} }, inserts: [{ id: 'ins1', anchor: 'withIns.anchor', at: 'inside', node: { type: 'text', text: 'hi' } }] };
    PDL_PLUGIN_FRAGS.lazyPop = { views: { 'lazyPop.v': { popup: 'lazyPop.box' } } };
    PDL_PLUGIN_FRAGS.lazyComp = { views: {} };
    PDL_VIEWS['lazyPop.v'] = { plugin: 'lazyPop', popup: 'lazyPop.box' };
    PDL_INSERT_SKIPS.withIns = [{ id: 'ins1', anchor: 'withIns.anchor', reason: 'deferred' }];

    // 1. Two renders call pdlPluginNeed('normal') while in-flight -> BOTH subscribe to pdlPluginLoad|normal
    const reads1 = new Set(), reads2 = new Set();
    READ_SCOPES.push(reads1); READ_OWN = reads1; pdlPluginNeed('normal'); READ_SCOPES.pop(); READ_OWN = null;
    READ_SCOPES.push(reads2); READ_OWN = reads2; pdlPluginNeed('normal'); READ_SCOPES.pop(); READ_OWN = null;

    // 2. Lazy popup open via S.popOn subscribes OV_READS via popLayer()
    S.popOn['lazyPop.box'] = true;
    const popReads = new Set();
    READ_SCOPES.push(popReads); READ_OWN = popReads; popLayer(); READ_SCOPES.pop(); READ_OWN = null;

    // 3. Lazy custom component subscribes via pdlComponent()
    const compReads = new Set();
    READ_SCOPES.push(compReads); READ_OWN = compReads; pdlComponent('plugin:lazyComp/card'); READ_SCOPES.pop(); READ_OWN = null;

    keyedChanged();
    const genBeforeNormal = RENDER_GEN;
    releaseNormal({ views: { 'normal.v1': { blocks: [] } } });
    await pending.normal;
    await Promise.resolve(); await Promise.resolve();
    const genAfterNormal = RENDER_GEN;
    const dirtyAfterNormal = keyedChanged();

    // 4. Lazy popup resolves without renderForget and registers POPUPS['lazyPop.box']
    releasePop({ views: { 'lazyPop.v': { popup: 'lazyPop.box', blocks: [] } }, popups: { 'lazyPop.box': { at: 'center', exit: ['esc'], drag: false } } });
    await pending.lazyPop;
    await Promise.resolve(); await Promise.resolve();
    const genAfterPop = RENDER_GEN;
    const dirtyAfterPop = keyedChanged();
    const popRendered = typeof POPUPS['lazyPop.box'] === 'function' && POPUPS['lazyPop.box']().includes('POP_OK');

    // 5. Plugin with deferred insert in PDL_INSERT_SKIPS triggers pdlTreeChanged()
    pdlPluginNeed('withIns');
    releaseDeferred({ views: { 'withIns.v': { blocks: [{ type: 'box', id: 'withIns.anchor', blocks: [] }] } } });
    await pending.withIns;
    await Promise.resolve(); await Promise.resolve();
    const treeChanges = globalThis.__treeChanges || 0;

    releaseComp({});
    await pending.lazyComp;

    globalThis.__lazyRes = {
      bothSubscribed: reads1.has('~k:"pdlPluginLoad"|"normal"') && reads2.has('~k:"pdlPluginLoad"|"normal"'),
      popSubscribed: popReads.has('~k:"pdlPluginLoad"|"lazyPop"'),
      compSubscribed: compReads.has('~k:"pdlPluginLoad"|"lazyComp"'),
      genUnchangedOnNormal: genAfterNormal === genBeforeNormal,
      dirtyAfterNormal,
      genUnchangedOnPop: genAfterPop === genAfterNormal,
      dirtyAfterPop,
      popRendered,
      treeChanges,
    };
  })()`);
  assert.deepEqual(value('__lazyRes'), {
    bothSubscribed: true,
    popSubscribed: true,
    compSubscribed: true,
    genUnchangedOnNormal: true,
    dirtyAfterNormal: ['~k:"pdlPluginLoad"|"normal"'],
    genUnchangedOnPop: true,
    dirtyAfterPop: ['~k:"pdlPluginLoad"|"lazyPop"'],
    popRendered: true,
    treeChanges: 1,
  });
});
