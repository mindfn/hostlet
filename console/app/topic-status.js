/* The topic path is an array of stable ids. A branch can move without visiting its descendants. */
'use strict';
function hlTopicStatusIndex() {
  const node = () => ({ children: new Map(), own: {}, group: 'tree', totals: new Map() });
  const root = node();

  function chain(path, create) {
    const nodes = [root];
    for (const id of path) {
      const parent = nodes.at(-1);
      if (create && !parent.children.has(id)) parent.children.set(id, node());
      const child = parent.children.get(id);
      if (!child) return [];
      nodes.push(child);
    }
    return nodes;
  }
  function changeTotals(nodes, totals, sign) {
    for (const target of nodes) {
      for (const [group, counts] of totals) {
        const current = target.totals.get(group) ?? {};
        for (const [kind, value] of Object.entries(counts)) {
          const next = (current[kind] || 0) + sign * value;
          if (next) current[kind] = next;
          else delete current[kind];
        }
        if (Object.keys(current).length) target.totals.set(group, current);
        else target.totals.delete(group);
      }
    }
  }
  function prune(path, nodes) {
    for (let i = path.length; i > 0; --i) {
      if (nodes[i].children.size || Object.keys(nodes[i].own).length) break;
      nodes[i - 1].children.delete(path[i - 1]);
    }
  }
  const count = (value) => Array.isArray(value) ? value.length : value || 0;
  const ownTotals = (one) => new Map([[one.group, Object.fromEntries(Object.entries(one.own).map(([k, v]) => [k, count(v)]))]]);

  function set({ path, group, values, replace }, affected) {
    const nodes = chain(path, true), target = nodes.at(-1);
    const wasArchive = target.group === 'archive';
    changeTotals(nodes, ownTotals(target), -1);
    const next = replace ? {} : { ...target.own };
    for (const [kind, value] of Object.entries(values)) {
      if (count(value)) next[kind] = value;
      else delete next[kind];
    }
    target.own = next;
    target.group = group;
    changeTotals(nodes, ownTotals(target), 1);
    prune(path, nodes);
    if (affected) {
      for (const id of path) affected.ids.add(id);
      if (wasArchive || group === 'archive') affected.archive = true;
    }
  }
  function move({ from, to }, affected) {
    const old = chain(from, false);
    if (!old.length) return;
    const branch = old.pop();
    const hasArchive = branch.group === 'archive' || branch.totals.has('archive');
    old.at(-1).children.delete(from.at(-1));
    changeTotals(old, branch.totals, -1);
    prune(from.slice(0, -1), old);
    const parents = chain(to.slice(0, -1), true);
    parents.at(-1).children.set(to.at(-1), branch);
    changeTotals(parents, branch.totals, 1);
    if (affected) {
      for (const id of from) affected.ids.add(id);
      for (const id of to) affected.ids.add(id);
      if (hasArchive) affected.archive = true;
    }
  }
  function apply(operations) {
    const affected = { ids: new Set(), archive: false };
    for (const operation of operations) {
      if (operation.type === 'move') move(operation, affected);
      else set(operation, affected);
    }
    return affected;
  }
  function own(path) {
    return chain(path, false).at(-1)?.own ?? {};
  }
  function totals(path, group, descendants = false) {
    const target = chain(path, false).at(-1);
    const result = { ...target?.totals.get(group) };
    if (descendants && target?.group === group) {
      for (const [kind, value] of Object.entries(target.own)) result[kind] -= count(value);
    }
    return result;
  }
  function running(path, group, descendants, limit) {
    const start = chain(path, false).at(-1), result = [];
    const visit = function (entry, route, omit) {
      if (!entry.totals.get(group)?.running || result.length >= limit) return;
      if (!omit && entry.group === group && entry.own.running) result.push({ path: route, members: entry.own.running });
      for (const [id, child] of entry.children) {
        if (result.length >= limit) break;
        visit(child, route.concat(id), false);
      }
    };
    if (start) visit(start, path, descendants);
    return result;
  }
  return { apply, own, totals, running };
}
