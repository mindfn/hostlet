import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const load = () => runInNewContext(readFileSync(new URL('../console/app/topic-status.js', import.meta.url), 'utf8') + '\nhlTopicStatusIndex()');
const set = (path: string[], unread: number, group = 'tree') => ({ type: 'set', path, group, values: { unread } });
const move = (from: string[], to: string[]) => ({ type: 'move', from, to });

test('moving and undoing one prefix preserves the independently archived subtree and exact own counts', () => {
  const state = load();
  const active = ['a', 'b', 'c'], archived = [...active, 'd'], similar = ['a', 'bb', 'c'];
  state.apply([set(['a'], 5), set(active, 2), set(archived, 7, 'archive'), set(similar, 9)]);
  const check = (left: number, right: number, at: string) => {
    assert.equal(state.totals(['a'], 'tree', true).unread, left);
    assert.equal(state.totals(['e'], 'tree', true).unread ?? 0, right);
    assert.equal(state.totals([], 'archive').unread, 7);
    assert.equal(state.own([at, 'b', 'c']).unread, 2);
    assert.equal(state.own([at, 'b', 'c', 'd']).unread, 7);
  };
  check(11, 0, 'a');
  state.apply([move(['a', 'b'], ['e', 'b'])]);
  check(9, 2, 'e');
  state.apply([move(['e', 'b'], ['a', 'b'])]);
  check(11, 0, 'a');
});

test('one batch can move a prefix and replace its own or descendant values, including clears', () => {
  const state = load();
  const path = ['a', 'b', 'c'];
  state.apply([set(path, 2)]);
  state.apply([move(['a', 'b'], ['d', 'b']), set(['d', 'b', 'c'], 3), set(['d', 'b'], 4)]);
  assert.equal(state.totals(['a'], 'tree').unread ?? 0, 0);
  assert.equal(state.totals(['d'], 'tree').unread, 7);
  assert.equal(state.totals(['d', 'b'], 'tree', true).unread, 3);
  state.apply([set(['d', 'b', 'c'], 3), set(['d', 'b', 'c'], 0)]);
  assert.equal(state.totals(['d'], 'tree').unread, 4);
  assert.equal(state.totals(['d', 'b'], 'tree', true).unread, 0);
  state.apply([set(['d', 'b'], -2)]);
  assert.equal(state.totals(['d'], 'tree').unread, -2, 'signed values survive a batch without clamping');
});

test('reclassification uses the same counts and preserves descendant branches', () => {
  const state = load();
  state.apply([set(['a'], 2), set(['a', 'b'], 7), set(['a', 'b', 'c'], 9)]);
  for (const group of ['archive', 'tree']) {
    state.apply([set(['a'], 2, group), set(['a', 'b'], 7, group), set(['a', 'b', 'c'], 9, group)]);
    assert.equal(state.totals(['a'], group, true).unread, 16);
    assert.equal(state.totals([], group === 'tree' ? 'archive' : 'tree').unread ?? 0, 0);
  }
});
