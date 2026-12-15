/* 通用标签搜索：输入框 + 可叠加、可删除的条件标签。使用方给 key、placeholder 和 types；
   范围（默认 当前主题 / 当前主题与父主题 / 全部主题，使用方可用 scopes 换成别的组合，如带「当前主题及子主题」）是自带的，
   默认带「当前主题」，删掉就是全部。
   条件类型可以 multiple（同类型可多选）或 date（今天 / 昨天 / 近 7 天 / 近 30 天，再加自选日期）。
   分层条件给 picker 视图模型（接收 q、parent、values），可另外给根层 shortcuts。
   状态按 key 记在 S.labelSearch 里，使用方用 labelSearchValue(key) 读 q 和条件，不各写一套搜索框。 */
'use strict';
S.labelSearch = S.labelSearch || {};
const LABEL_SEARCH_POP = 'labelSearch';
let labelSearchPicker = null;
const LABEL_SEARCH_SCOPE = [
  { id: 'topic', label: 'labelSearch.current' },
  { id: 'lineage', label: 'labelSearch.parents' },
  { id: 'subtree', label: 'labelSearch.subtree' },
  { id: 'all', label: 'labelSearch.all' }
];
const LABEL_SEARCH_SCOPES = ['topic', 'lineage', 'all'];
function labelSearchState(key, defaultScope) {
  return S.labelSearch[key] || (S.labelSearch[key] = { q: '', type: '', parent: '',
    conds: defaultScope === false ? [] : [{ type: 'scope', id: defaultScope || 'topic' }] });
}
function labelSearchValue(key, opts) { return labelSearchState(key, opts && opts.defaultScope); }
function labelSearchClear(key) {
  if (labelSearchPicker === S.labelSearch[key]) labelSearchDismiss();
  delete S.labelSearch[key];
}
function labelSearchScopeLabel(id) {
  const hit = LABEL_SEARCH_SCOPE.find(function (x) { return x.id === id; });
  return tc(hit ? hit.label : 'labelSearch.all');
}
function labelSearchTypes(p) {
  const types = (p.types || []).slice();
  if (p.scope !== false) types.unshift({ id: 'scope', label: tc('labelSearch.scope'), icon: 'layers',
    values: (p.scopes || LABEL_SEARCH_SCOPES).map(function (id) { return { id: id, label: labelSearchScopeLabel(id) }; }) });
  return types;
}
function labelSearchYmd(date) {
  const m = date.getMonth() + 1, d = date.getDate();
  return date.getFullYear() + '-' + (m < 10 ? '0' : '') + m + '-' + (d < 10 ? '0' : '') + d;
}
function labelSearchDaysAgo(days) {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return labelSearchYmd(date);
}
function labelSearchCond(d) {
  const cond = { type: d.type, id: d.id };
  if (d.since) cond.since = d.since;
  if (d.until) cond.until = d.until;
  return cond;
}
function labelSearchChipLabel(cond, types) {
  if (cond.type === 'scope') return labelSearchScopeLabel(cond.id);
  const type = types.find(function (x) { return x.id === cond.type; });
  const isValue = function (x) { return x.id === cond.id; };
  const value = type?.shortcuts?.find(isValue) ?? type?.values.find(isValue);
  return value ? value.label : cond.id;
}
function labelSearchChipLead(cond, types) {
  if (cond.type === 'scope') return icon('layers', 12);
  if (cond.type === 'member' && cond.id) return cond.id === '@me' ? icon('at', 12) : whoAva(cond.id, { size: 'xs', tip: false });
  const type = types.find(function (x) { return x.id === cond.type; });
  return icon(type?.icon || 'tag', 12);
}
function labelSearchConds(st, types) {
  return st.conds.map(function (cond) {
    const label = labelSearchChipLabel(cond, types);
    return '<span class="chip label-search-chip">' + labelSearchChipLead(cond, types) + '<span>' + h(label) + '</span>' +
      chipX('labelSearchRemove', argAttrs({ key: st.key, type: cond.type, id: cond.id }), tc('labelSearch.remove', label)) + '</span>';
  }).join('');
}
function labelSearchTreeMenu(st, type, cls, label) {
  const key = st.key, q = st.q.trim().toLowerCase();
  const picker = vmRead(type.picker, { q: q, parent: st.parent, values: type.values });
  const nested = picker?.up != null;
  const back = nested ? { act: 'labelSearchBranch', args: { key: key, id: picker.up }, label: tc('labelSearch.up') }
    : { act: 'labelSearchType', args: { key: key, type: '' }, label: tc('labelSearch.back') };
  const backButton = btn(back.label, { iconOnly: true, sm: true, icon: 'left', act: back.act, data: argAttrs(back.args) });
  const shortcuts = nested ? [] : (type.shortcuts || []).filter(function (v) { return v.label.toLowerCase().includes(q); })
    .map(function (v) { return { id: v.id, title: v.label }; });
  const rows = shortcuts.concat(picker?.items || []).map(function (item) {
    const branch = item.chev ? { act: 'labelSearchBranch', args: { key: key, id: item.id }, label: tc('labelSearch.children', item.title) } : null;
    return popEntry({ title: item.title, act: 'labelSearchPick', branch: branch,
      args: { key: key, type: type.id, id: item.id }, cur: st.conds.some(function (c) { return c.type === type.id && c.id === item.id; }) });
  }).join('');
  const head = backButton + '<span class="u-strong pdl-ellipsis">' + h(nested ? picker.heading : type.label) + '</span>';
  return floatHtml({ cls: cls, label: label, head: head,
    body: '<div class="pop-list">' + (rows || popEntry({ note: picker?.empty || tc('labelSearch.none') })) + '</div>' });
}
function labelSearchMenu(st, types) {
  const key = st.key, cls = 'pop label-search-menu', label = tc('labelSearch.add');
  const type = types.find(function (x) { return x.id === st.type; });
  if (!type) {
    const body = types.map(function (t) {
      return popEntry({ act: 'labelSearchType', args: { key: key, type: t.id }, lead: { icon: t.icon || 'tag' }, title: t.label });
    }).join('');
    return floatHtml({ cls: cls, label: label, body: body });
  }
  if (type.picker) return labelSearchTreeMenu(st, type, cls, label);
  const back = btn(tc('labelSearch.back'), { iconOnly: true, sm: true, icon: 'left', act: 'labelSearchType', data: argAttrs({ key: key, type: '' }) });
  const rows = type.values.length ? type.values.map(function (v) {
    const since = type.date && v.days !== undefined ? labelSearchDaysAgo(v.days) : v.since;
    const until = type.date && v.untilDays !== undefined ? labelSearchDaysAgo(v.untilDays) : v.until;
    return lrow({ layout: 'record', act: 'labelSearchPick',
      data: argAttrs({ key: key, type: type.id, id: v.id, since: since, until: until, multi: type.multiple ? '1' : undefined }),
      lead: v.who ? whoAva(v.who, { size: 'sm', tip: false }) : v.icon ? icon(v.icon, 14) : '',
      title: h(v.label), sub: v.sub ? h(v.sub) : '', cur: st.conds.some(function (c) { return c.type === type.id && c.id === v.id; }) });
  }).join('') : '<div class="label-search-empty">' + h(tc('labelSearch.none')) + '</div>';
  const date = type.date
    ? dateCtl({ id: 'label-search-date-' + key, input: 'hlLabelSearchDate', data: argAttrs({ key: key, type: type.id }), label: tc('labelSearch.pickDate') })
    : '';
  return floatHtml({ cls: cls, label: label, head: back + '<span class="u-strong">' + h(type.label) + '</span>', body: rows, foot: date });
}
POPUPS[LABEL_SEARCH_POP] = function () { return labelSearchPicker ? S.labelSearch[labelSearchPicker.key].menu() : ''; };
function labelSearchPopup() { return document.querySelector(POP_SEL + '[data-pop="' + LABEL_SEARCH_POP + '"]'); }
function labelSearchField() { return anchorEl(POP_TRIG[LABEL_SEARCH_POP]); }
function labelSearchFocus() { labelSearchField()?.focus({ preventScroll: true }); }
function labelSearchOpen(field) {
  const st = labelSearchState(field.dataset.key);
  if (!st.menu) return;
  if (labelSearchPicker === st) { popRaise(LABEL_SEARCH_POP); return; }
  labelSearchPicker = st;
  st.type = '';
  st.parent = '';
  popAnchor(LABEL_SEARCH_POP, field.parentElement);
  const from = ACT_FROM;
  ACT_FROM = field;
  try { popRefresh(LABEL_SEARCH_POP); } finally { ACT_FROM = from; }
}
function labelSearchDismiss(returnFocus) {
  if (!labelSearchPicker) return;
  if (returnFocus && labelSearchPopup()?.contains(document.activeElement)) labelSearchFocus();
  labelSearchPicker = null;
  popRefresh(LABEL_SEARCH_POP);
}
/* Focus can move to an owned popup before returning to the search field. */
let labelSearchRestoringFocus = false;
beforeRender(function () { labelSearchRestoringFocus = document.activeElement?.matches('.label-search-in'); });
onRender(function () { labelSearchRestoringFocus = false; });
document.addEventListener('focusin', function (e) {
  if (!RENDERING && !labelSearchRestoringFocus && e.target.matches('.label-search-in')) labelSearchOpen(e.target);
});
document.addEventListener('click', function (e) {
  if (e.target.matches('.label-search-in')) labelSearchOpen(e.target);
});
document.addEventListener('focusout', function (e) {
  if (RENDERING || !labelSearchPicker) return;
  const field = labelSearchField();
  if (e.target !== field && !popWithin(LABEL_SEARCH_POP, e.target)) return;
  if (e.relatedTarget !== field && !(e.relatedTarget && popWithin(LABEL_SEARCH_POP, e.relatedTarget))) labelSearchDismiss();
});
function labelSearchBranchKey(e, pop) {
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return false;
  const up = e.key === 'ArrowLeft', previous = up && labelSearchPicker.parent;
  const from = up ? pop.querySelector('.float-head') : e.target.closest('.pop-opt');
  const arrow = from?.querySelector('[data-act="labelSearchBranch"]');
  if (!arrow) return false;
  e.preventDefault();
  arrow.click();
  const items = Array.from(labelSearchPopup()?.querySelectorAll('.lr-head[data-act]') || []);
  const row = (previous && items.find(function (item) { return item.dataset.id === previous; })) || items[0];
  row?.focus({ preventScroll: true });
  keySelShow(row);
  return true;
}
KEY_FNS.push(function (e) {
  if (e.isComposing || !e.key.startsWith('Arrow') || e.target.matches('.date-trigger')) return false;
  const horizontal = e.key === 'ArrowLeft' || e.key === 'ArrowRight';
  const field = e.target.matches('.label-search-in');
  if (field && !horizontal) labelSearchOpen(e.target);
  const pop = labelSearchPopup();
  if (!pop || (!field && !pop.contains(e.target))) return false;
  if (horizontal) return !field && labelSearchBranchKey(e, pop);
  const items = Array.from(pop.querySelectorAll('.lr-head[data-act]'));
  const i = keyStep(e, items.indexOf(e.target), items.length, { wrap: true });
  if (i === null) return false;
  e.preventDefault();
  items[i].focus({ preventScroll: true });
  keySelShow(items[i]);
  return true;
});
function labelSearchFire(st) {
  if (st.change && st.change !== '' && actFn(st.change)) actFn(st.change)();
}
PDL_COMPONENTS.labelSearch = function (p, sc, root) {
  const P = function (x) { return sc || root ? pv(x, sc, root) : x; };
  const key = P(p.key) || 'search', inputId = P(p.inputId) || 'label-search-' + key;
  const scope = P(p.scope);
  const st = labelSearchState(key, scope === false ? false : P(p.defaultScope)); st.key = key; st.change = P(p.change) || '';
  const types = labelSearchTypes({ types: P(p.types), scope: scope, scopes: P(p.scopes) });
  st.menu = types.length ? function () { return labelSearchMenu(st, types); } : null;
  const placeholder = P(p.placeholder) || tc('labelSearch.placeholder');
  const enter = P(p.enter) ? ' data-on-enter="' + h(P(p.enter)) + '"' : '';
  return '<div class="label-search"><div class="label-search-box" data-k="' + h(key) + '">' + icon('search', 14) + labelSearchConds(st, types) +
    '<input id="' + h(inputId) + '" class="label-search-in" type="search" value="' + h(st.q) + '" placeholder="' + h(placeholder) + '" aria-label="' + h(placeholder) + '" data-input="hlLabelSearch" data-key="' + h(key) + '"' +
    (types.length ? ' aria-haspopup="dialog"' : '') + enter + ' autocomplete="off"></div></div>';
};
Object.assign(A, {
  labelSearchClose: function () { labelSearchDismiss(true); },
  labelSearchType: function (d) {
    const st = labelSearchState(d.key);
    st.type = d.type;
    st.parent = '';
    if (labelSearchPicker === st) { labelSearchFocus(); popRefresh(LABEL_SEARCH_POP); }
  },
  labelSearchBranch: function (d) {
    const st = labelSearchState(d.key);
    st.parent = d.id;
    if (labelSearchPicker === st) { labelSearchFocus(); popRefresh(LABEL_SEARCH_POP); }
  },
  labelSearchPick: function (d) {
    if (!d || !d.type) return;
    const st = labelSearchState(d.key), multi = d.multi === '1';
    if (multi) {
      const had = st.conds.some(function (c) { return c.type === d.type && c.id === d.id; });
      st.conds = st.conds.filter(function (c) { return !(c.type === d.type && c.id === d.id); });
      if (!had) st.conds.push(labelSearchCond(d));
      st.type = d.type;
    } else {
      st.conds = st.conds.filter(function (c) { return c.type !== d.type; });
      if (!(d.type === 'scope' && d.id === 'all')) st.conds.push(labelSearchCond(d));
      if (labelSearchPicker === st) labelSearchDismiss(true);
    }
    render(true);
    labelSearchFire(st);
  },
  labelSearchRemove: function (d) {
    if (!d || !d.type) return;
    const st = labelSearchState(d.key);
    st.conds = st.conds.filter(function (c) { return d.id === undefined ? c.type !== d.type : !(c.type === d.type && c.id === d.id); });
    render(true);
    labelSearchFire(st);
  }
});
INPUTS.hlLabelSearch = function (e) {
  const st = labelSearchState(e.target.dataset.key);
  st.q = e.target.value;
  st.parent = '';
  render(true);
};
INPUTS.hlLabelSearchDate = function (e) {
  const date = e.target.value, st = labelSearchState(e.target.dataset.key);
  if (!date) return;
  st.conds = st.conds.filter(function (c) { return c.type !== e.target.dataset.type; });
  st.conds.push({ type: e.target.dataset.type, id: date, since: date });
  if (labelSearchPicker === st) labelSearchDismiss(true);
  render(true);
  labelSearchFire(st);
};

PDL_COMPONENTS.hlChatSearchResults = function (model) {
  const { results, labels, hitAction, moreAction } = model;
  let rows = results.hits.map(function (hit) {
    const title = h(hit.before) + (hit.match ? '<mark>' + h(hit.match) + '</mark>' : '') + h(hit.after);
    return lrow({ layout: 'two', key: hit.id, title: title, sub: h(hit.sub), act: hitAction, data: argAttrs({ tid: hit.topicId, mid: hit.id }) });
  }).join('');
  if (results.loading) rows += PDL_COMPONENTS.loadingStatus(labels.loading);
  else if (results.failed) rows += '<div class="hl-find-status" role="status">' + h(labels.failed) + ' ' + btn(labels.retry, { sm: true, act: moreAction }) + '</div>';
  else if (!rows) rows = '<div class="hl-find-status" role="status">' + h(labels.empty) + '</div>';
  if (results.more && !results.loading && !results.failed) rows += '<div class="hl-find-status">' + btn(labels.more, { sm: true, act: moreAction }) + '</div>';
  return '<div id="hl-find-results" role="region" aria-label="' + h(labels.results) + '" aria-busy="' + results.loading + '">' + rows + '</div>';
};
