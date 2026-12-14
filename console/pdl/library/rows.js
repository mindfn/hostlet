/* 边界：一个含义一个组件、不为接口定制、不按位置推导样式 */
/* 列表行：行、列表、列轨、树、分段、对话行、行的更多、续读、触屏露出 */
/* 列表行：所有“一行一项”的列表都用它，面板不再自己写行样式。
   规则只在这里定一次：
   - 行高 --row-h；小行 --row-h-sm（展开区里的子行）
   - 结构固定：前导（头像/图标）→ 标题 + 行内标记（状态点、计时）→ 尾部数据列（状态、元信息）→ 操作（永远是最后一列）
   - 尾部数据列右对齐，在列表容器的 subgrid 列轨上上下对齐（lrCols）；操作占最后一条列轨（acts），同一列表里上下对齐
   - 没有数据列的单行：悬停操作浮在行尾，不占宽度；不可用时置灰，悬停/点击说明原因
   - 展开只有一层：同一个列表一次只展开一行；子行（sm）不能再展开
   - 展开区左边缘对齐标题，不对齐前导 */
'use strict';
/* list / cards 共用续读尾标（唯一一个）：服务端的下一页（声明的 next）和本地的下一页（渐进显示）都是它。
   还有下一批时末尾是一个 ⋯（悬停“查看更多”），点它就读下一批；滚到附近也会自动读（服务端的下一页、本地的下一页一样；节点重画不续读，离开附近再进入或向下滚轮才触发下一批） */
const LIST_NEXT = {};
/* 列表的「加载更多」只有这一种尾行：本地逐页和服务端游标都画它。点它加载下一页，滚到附近也自动加载；
   知道还剩多少（remaining）时一起写出来，正在读时换成加载中。另一种形态是逐页翻（listPageWindow），由列表声明 pagination 选。 */
function listNextHtml(decl, sc, root) {
  const d = pv(decl, sc, root); if (!d) return '';
  return listNextTail(pv(d.key, sc, root), { act: pv(d.act, sc, root), args: pvArgsObj(d.args, sc, root), enabled: pvOk(d.when, sc, root), busy: !!pv(d.busy, sc, root), remaining: pv(d.remaining, sc, root) });
}
function listNextTail(k, x) {
  LIST_NEXT[k] = x;
  const n = Number(x.remaining) > 0 ? Number(x.remaining) : 0;
  const body = x.busy ? PDL_COMPONENTS.loadingStatus(tc('common.loading'))
    : x.enabled ? btn(n ? tc('list.loadMoreN', n) : tc('list.loadMore'), { link: true, sm: true, act: 'listNextGo', data: ' data-k="' + h(k) + '"' }) : '';
  return '<div class="list-next" data-list-next="' + h(k) + '" data-island="list-next:' + h(k) + '">' + body + '</div>';
}
A.listNextGo = function (d) { const x = LIST_NEXT[d.k]; if (x && x.enabled && !x.busy) actFn(x.act)(x.args); };
function listNextRead(el, near) {
  const d = LIST_NEXT[el.dataset.listNext];
  if (!near) { el._nextRead = false; return; }
  if (!d.enabled || d.busy || el._nextRead || !el.checkVisibility()) return;
  el._nextRead = true; actFn(d.act)(d.args, el);
}
nearView('[data-list-next]', listNextRead, 3);   /* 尾行进入可视区外 3 行内才加载，首屏不会连环加载 */
/* 消息流的顶端（和列表的下一页同一个做法）：最早那条消息滚到附近就加载更早的（登记的 STREAM_OLDER；正在加载、已经没有更早的它会拒绝），
   加载完还在附近就接着加载。看的是流里的第一条，不另加节点（流是带间距的 flex，多一个节点就多一段间距） */
function streamOlderRead(el, near) {
  if (!near || !STREAM_OLDER.load || el._olderBusy) return;
  el._olderBusy = true;
  if (STREAM_OLDER.load(function () { el._olderBusy = false; if (el.isConnected && el.__near) streamOlderRead(el, true); }) === false) el._olderBusy = false;
}
nearView('[data-own="stream"] > :first-child', streamOlderRead);
document.addEventListener('wheel', function (e) {
  if (e.deltaY <= 0) return;
  const sc = e.target.closest('.scroll'); if (!sc) return;
  sc.querySelectorAll('[data-list-next]').forEach(function (el) { if (el.closest('.scroll') === sc && el.__near && !LIST_NEXT[el.dataset.listNext].busy) { el._nextRead = false; listNextRead(el, true); } });
}, { passive: true });
/* 数据列（subgrid）：列由行模板声明（cols 的第 i 项就是第 i 列，w 是宽度档）；列表容器按这些声明铺列轨（lrCols），行、行头、行尾一层层 subgrid 到容器的列上，
   所以同一列表里每一列上下对齐（按内容宽的 ctl / auto 列也对齐）。宽度档 icon num id money time label state date 的宽度是 token（--col-*），只当列轨的尺寸用；
   ctl / auto / 没写档：按整列最宽的内容；整列都空：0。行自己不定宽 */
const COL_TIER = { icon: 1, num: 1, id: 1, money: 1, time: 1, label: 1, state: 1, date: 1 };
function lrCols(rows) { const t = lrColTracks(rows); return t ? ' data-cols style="' + t + '"' : ''; }
/* 紧凑列轨签名：每行仅记 [{ w, full }]，供 Tier 1 行补丁按需更新容器列轨而不重画兄弟行 */
function lrColSig(cols) {
  if (!cols || !cols.length) return [];
  return cols.map(function (c) { return c && { w: c.w, full: c.v != null && c.v !== '' }; });
}
function lrColTracksFromSigs(sigs) {
  const n = sigs.reduce(function (m, s) { return Math.max(m, s ? s.length : 0); }, 0); if (!n) return '';
  const data = [], ctl = [];
  for (let i = 0; i < n; i++) {
    let w = '', full = false;
    for (let j = 0; j < sigs.length; j++) {
      const c = sigs[j] && sigs[j][i];
      if (!c) continue;
      if (!w && c.w) w = c.w;
      if (c.full) full = true;
    }
    w = w || 'num';
    (w === 'ctl' ? ctl : data).push(!full ? '0px' : COL_TIER[w] ? 'minmax(0, calc(var(--col-' + w + ') + var(--sp-s)))' : w === 'ctl' ? 'auto' : 'minmax(0, auto)');
  }
  return '--lr-cols:' + (data.join(' ') || '0px') + ';--lr-ctls:' + (ctl.join(' ') || '0px');
}
function lrColsFromSigs(sigs) { const t = lrColTracksFromSigs(sigs); return t ? ' data-cols style="' + t + '"' : ''; }
function lrColSigSame(a, b) {
  const sa = a || [], sb = b || [];
  if (sa.length !== sb.length) return false;
  for (let i = 0; i < sa.length; i++) if (sa[i]?.w !== sb[i]?.w || sa[i]?.full !== sb[i]?.full) return false;
  return true;
}
function lrUpdateCols(containerEl, container, unit, prevMeta) {
  if (!containerEl) return;
  if (lrColSigSame(prevMeta && prevMeta.colSig, unit.meta && unit.meta.colSig)) return;
  const sigs = [];
  container.units.forEach(function (u) { if (u.meta && u.meta.colSig) sigs.push(u.meta.colSig); });
  const tracks = lrColTracksFromSigs(sigs);
  if (!tracks) {
    containerEl.removeAttribute('data-cols');
    containerEl.style.removeProperty('--lr-cols');
    containerEl.style.removeProperty('--lr-ctls');
    return;
  }
  containerEl.setAttribute('data-cols', '');
  tracks.split(';').forEach(function (pair) {
    const idx = pair.indexOf(':');
    if (idx > 0) containerEl.style.setProperty(pair.slice(0, idx), pair.slice(idx + 1));
  });
}
OWN.units = pdlUnitsOwn(function (n) { return n.nodeType === 1 ? (n.dataset.uk || n.dataset.nodeKey || n.dataset.rowKey || null) : null; });
/* 列轨分两段（行的通用排法：内容 · 空白 · 操作）：数据列（--lr-cols）在悬停操作前面，常显的控件列（ctl：开关、主操作、投给谁）在悬停操作后面、最右。
   返回写在列表容器上的两个变量（没有列 = 空） */
function lrColTracks(rows) {
  return lrColTracksFromSigs(rows.map(function (row) { return lrColSig(row?.cols); }));
}

function lrAct(a) {
  if (!a) return '';
  return btn(a.label, { iconOnly: true, sm: true, icon: a.icon, act: a.act, data: (a.data || '') + (a.act === 'menu' ? MENU_DECL : ''), why: a.why, busy: !!a.busy, cls: a.why ? 'lr-dis' : '' });
}
/* o: { lead, title, inline, sub, cols:[{v, w, tip, tone, act, data}], acts:[{label, icon, act, data, why}], tone:'run'|'here'|'selected'|'past'|'done', color, bar:{pct, tone, tip},
        expand: html（空串只展开标题全文）, open, list, key, sm, act, data,
        more: html  调用方自己管的展开（可以同时开几行）：给了就画在行下面 } */
/* 行布局：组件库只有五种行布局，行模板只把数据绑到其中一种上（layout 必填；直接调用 lrow 的组件代码也写明）。
   line 单行 · two 双行（标题 + 一行副行，可再带一行 meta）· item 条目（图标 · 标题 + 最多两行简介 · 竖排尾部：上操作、下状态）· tree 树行（缩进 + 展开指示）· record 记录行（紧凑的一行明细，子行高） */
const ROW_LAYOUTS = ['line', 'two', 'item', 'tree', 'record'];
function treeArrow(tip) { return icon(tip ? 'doubleRight' : 'right', 14); }
function treeTwisty(state, act, collapsedTip) {
  if (!state) return '';
  if (state === 'leaf') return '<span class="tw" aria-hidden="true"></span>';
  const open = state === 'open', tip = open ? '' : collapsedTip;
  const hint = (collapsedTip ? ' data-collapsed-tip="' + h(collapsedTip) + '"' : '') + (tip ? ' data-tip="' + h(tip) + '"' : '');
  if (!act) return '<span class="tw" aria-hidden="true"' + hint + '>' + treeArrow(tip) + '</span>';
  return '<button type="button" class="tw" data-act="fold" data-f="tree"' + act + ' aria-expanded="' + open +
    '" aria-label="' + h(tc(open ? 'common.collapse' : 'common.expand')) + '"' + hint + '>' + treeArrow(tip) + '</button>';
}
function lrow(o) {
  const editSt = o.edit && typeof inlineEditState === 'function' ? inlineEditState(o.edit.key) : null, editing = !!editSt;
  const cols = o.cols || [], L = ROW_LAYOUTS.indexOf(o.layout) >= 0 ? o.layout : 'line', compact = L === 'record' || L === 'tree';
  const canOpen = !editing && L !== 'tree' && (o.hasExpand || o.expand != null) && o.list;   /* 记录行声明了展开也能点开（执行轨迹的一步）；树行由树块自己开合 */
  const click = editing || o.disabled ? '' : canOpen ? ' data-act="fold" data-f="row" data-l="' + h(o.list) + '" data-k="' + h(o.key) + '"' + (o.many ? ' data-many="1"' : '') + ' role="button" tabindex="0" aria-expanded="' + !!o.open + '"' : o.act ? ' data-act="' + o.act + '"' + (o.data || '') + ' role="button" tabindex="' + (o.disabled ? '-1' : '0') + '"' : '';
  const dataCols = cols.filter(function (c) { return c.w !== 'ctl'; }), ctlCols = cols.filter(function (c) { return c.w === 'ctl'; });
  const ctlHtml = ctlCols.map(function (c) { return '<span class="lr-col lr-ctl">' + (c.v || '') + '</span>'; }).join('');
  const colHtml = dataCols.map(function (c) {
    const tag = c.act ? 'button type="button"' : 'span';
    return '<' + tag + ' class="lr-col' + (c.tone ? ' ' + c.tone : '') + (c.act ? ' lr-colbtn' : '') + '" data-w="' + (c.w || 'num') + '"' + (c.act ? ' data-act="' + c.act + '"' + (c.data || '') : '') + (c.tip ? ' data-tip="' + h(c.tip) + '"' : '') + '>' + (c.v == null ? '' : c.v) + '</' + tag.split(' ')[0] + '>';
  }).join('');
  const bar = o.bar && o.bar.pct != null ? '<span class="lr-bar' + (o.bar.tone ? ' ' + o.bar.tone : '') + '" style="--p:' + Math.min(100, o.bar.pct) + '%"' + (o.bar.tip ? ' data-tip="' + h(o.bar.tip) + '"' : '') + ' aria-hidden="true"></span>' : '';
  const acts = (o.acts || []).filter(Boolean), nActs = acts.length || (o.actsHtml ? (o.actsHtml.match(/<button/g) || []).length : 0);   /* actsHtml：调用方已经画好的一组操作按钮（插槽里的操作） */
  const focus = !editing && !click && !o.disabled && nActs ? ' tabindex="0"' : '';   /* 只有悬停操作的行也能用 Tab 露出按钮 */
  /* 展开指示：行本身点了做别的事（树的选中）时，指示是它自己的开合按钮（twAct：开合的参数） */
  const tw = treeTwisty(o.twisty, o.twAct, o.collapsedTip);
  const swap = !!(o.aside && nActs && o.swap !== false);
  const actsHtml = nActs ? '<span class="lr-acts' + (swap ? ' swap' : '') + '">' + (o.actsHtml || acts.map(lrAct).join('')) + '</span>' : '';
  /* 状态、时间和悬停操作共用固定区，宽度足以容纳其中较宽的一项。 */
  const aside = o.aside ? '<span class="lr-aside"><span class="lr-aside-d' + (swap ? ' swap-d' : '') + '">' + (o.aside[1] ? '<span class="lr-aside-b">' + o.aside[1] + '</span>' : '') + '<span class="lr-aside-t">' + (o.aside[0] || '') + '</span></span>' + (swap ? actsHtml : '') + '</span>' : '';
  const tone = (o.tone ? ' ' + o.tone : '') + (o.cur ? ' selected' : '');
  const rowKey = o.key == null ? '' : ' data-row-key="' + h(o.key) + '"';
  const titleHtml = editing ? inlineEditInput({ state: editSt, cls: 'inline-edit-row', label: o.edit.label }) : o.title;
  return '<div class="lr' + tone + (canOpen || (!editing && o.act) ? ' click' : '') + (o.disabled ? ' off' : '') + (o.hook ? ' ' + o.hook : '') + '"' + ' data-layout="' + L + '"' + rowKey + (editing ? ' data-editing="true"' : '') + (swap ? ' data-swap' : '') + (o.rootAttrs || '') + (o.orderable && o.key != null ? ' data-okey="' + h(o.key) + '" data-edit="order"' : '') + (canOpen ? ' data-open="' + !!o.open + '"' + (o.titleWrap && o.titleWrap !== 'auto' ? ' data-title-wrap="' + h(o.titleWrap) + '"' : '') : '') + (o.note ? ' data-note="' + o.note + '"' : '') + ' style="--acts:' + (nActs && !swap && !cols.length ? 'calc(' + nActs + ' * var(--ctl-s) + var(--sp-s))' : '0px') + ';--c:' + (o.color || 'initial') + (o.depth != null ? ';--d:' + o.depth : '') + '">' +
    (o.pre ? '<span class="lr-pre' + (o.preLive ? ' live' : '') + '">' + o.pre + '</span>' : '') +
    '<div class="lr-head"' + click + focus + (o.cur ? ' aria-current="' + (o.cur === true ? 'true' : o.cur) + '"' : '') + (o.sel ? ' aria-selected="true"' : '') + (o.disabled ? ' aria-disabled="true"' : '') + (o.headAttrs || '') + (o.twisty && o.twisty !== 'leaf' && !o.twAct ? ' aria-expanded="' + (o.twisty === 'open') + '"' : '') + '>' + (o.orderable ? '<span class="lr-grip" aria-hidden="true">' + icon('grip', 14) + '</span>' : '') + tw + (o.lead || o.leadSlot ? '<span class="lr-lead">' + o.lead + '</span>' : '') +
      '<span class="lr-main"><span class="lr-line"><span class="lr-title">' + titleHtml + '</span>' + (o.inline || '') + '</span>' + (o.sub ? '<span class="lr-sub' + (o.subLines ? ' clamp" style="--sub-lines:' + o.subLines : '') + '">' + o.sub + '</span>' : '') + (o.meta ? '<span class="lr-sub lr-meta">' + o.meta + '</span>' : '') + '</span>' +
      /* 尾部（行的通用排法：内容 · 空白 · 操作）：数据列（状态、元信息）→ 悬停才出现的操作（改名、删除、⋯：也支持，但少用）→ 常显的控件（开关、主操作：一定支持）在最右。
         有数据列的行（和列表里对齐的行）悬停操作占自己的列轨（看不见也占着，状态不跳）；没有数据列的行，悬停操作浮在常显控件的前面、不占宽度。
         条目布局的竖排尾部（上：开关或主操作）也是常显的，所以悬停操作画在它前面 */
      ((nActs && !swap) || cols.length ? '<span class="lr-end">' + (dataCols.length ? '<span class="lr-cols">' + colHtml + '</span>' : '') + (nActs && !swap ? actsHtml : '') + (ctlCols.length ? '<span class="lr-ctls">' + ctlHtml + '</span>' : '') + '</span>' : '') + aside + bar + '</div>' +
    (canOpen && o.open && o.expand ? '<div class="lr-more lr-exp' + (o.lead ? '' : ' nolead') + '">' + o.expand + '</div>' : '') +   /* 额外内容只在打开时画：收起的行不画、也就不读它要的数据；只有标题全文时不另画展开块。 */
    (o.more ? '<div class="lr-more' + (o.lead ? '' : ' nolead') + '">' + o.more + '</div>' : '') + '</div>';
}
/* 列表：放进统一的 group 底，管理行的展开（默认一次一行；o.many 每行各自开合） */
function lrList(key, items, o) {
  o = o || {};
  /* rows：限行数的列表（组件库唯一的限行机制 scrollRows）：k 整行 + 1 整行渐隐，超出的在列表里滚动 */
  const compact = items.length && items.every(function (it) { return it.layout === 'record' || it.layout === 'tree'; });
  const tr = o.rows ? lrColTracks(items) : '', attrs = o.rows ? (tr ? ' data-cols' : '') + scrollRows(o.rows, compact ? '--row-h-sm' : '--row-h', tr || null) : lrCols(items);
  /* order：可以拖动排序的列表——容器交给引擎的同级换位（data-ocontainer + data-order-act，放下时把新的 key 顺序交给这个动作），行带把手 */
  const ord = o.order ? ' data-ocontainer="list:' + h(key) + '" data-order-act="' + h(o.order) + '"' : '';
  return '<div class="group lr-list' + (o.rows ? ' scroll' : '') + (o.cls ? ' ' + o.cls : '') + '"' + attrs + ord + '>' + (items.length ? items.map(function (it) { return lrow(Object.assign({ list: key, open: rowOpen(key, it.key), many: !!o.many, orderable: !!o.order }, it)); }).join('') : emptyState({ text: o.empty || tc('list.empty'), acts: o.emptyActs || '' })) + '</div>';
}
/* 列表的本地筛选（列表声明 searchable）：一个筛选框，只筛已经读到的项（项里任一文字含查询词），不发请求；查询词是列表自己的状态，按列表 id 记在 LIST_Q */
const LIST_Q = pdlKeyed('listQ');
function listQField(id) { return search('lq-' + id, tc('list.filter'), LIST_Q.get(id) || '', 'listQ', 'lr-q'); }
function listFind(items, q) {
  q = (q || '').trim().toLowerCase(); if (!q) return items;
  const hit = function (v) { return typeof v === 'string' ? v.toLowerCase().indexOf(q) >= 0 : v && typeof v === 'object' ? Object.keys(v).some(function (k) { return hit(v[k]); }) : false; };
  return items.filter(hit);
}
INPUTS.listQ = function (e) { LIST_Q.set(e.target.id.slice(3), e.target.value); render(true); };
/* 列表一页 LIST_PAGE_N 行，两种形态共用同一套规则（列表声明 pagination: { mode, resetOn } 选形态）：
   默认（加载更多）：每个列表已经画了几行是列表自己的状态，尾行点一下或滚到附近多画一页；
   mode: 'pages'：逐页翻，每次替换当前页。
   resetOn（没有时是列表的筛选词）变了回到第一页；列表里打开着的那一行（ui.openRow / 展开）总在画出来的范围里。 */
const LIST_PAGE = pdlKeyed('listPage'), LIST_PAGE_N = 20;
A.listMore = function (d) { const s = LIST_PAGE.peek(d.list); LIST_PAGE.set(d.list, { n: (s ? s.n : LIST_PAGE_N) + LIST_PAGE_N, query: s ? s.query : undefined }); render(true); };
function listOpenKey(id) { return id && typeof FOLD_ROW === 'string' ? S.folds[FOLD_ROW + id] ?? null : null; }
/* 列表正对着的行：展开着的那行（ui.openRow）和行模板 cur 选中的那行，取靠后的一个，翻页和加载更多都要把它画出来。
   只有行模板声明了 cur 时才逐项读一遍。 */
function listFocusAt(id, items, tpl, root) {
  const info = pdlKeyedListInfo(items), open = listOpenKey(id);
  let at = -1;
  if (open != null) {
    const keys = info ? info.keys : pdlUnitKeys(items, pvListKeyOf(tpl, root));
    at = keys ? keys.indexOf(String(open)) : -1;
  }
  if (tpl && tpl.cur != null) {
    const n = info ? info.keys.length : items.length;
    for (let i = n - 1; i > at; i--) {
      const it = info ? info.read(info.keys[i]) : items[i];
      if (it && pv(tpl.cur, it, root)) { at = i; break; }
    }
  }
  return at;
}
/* 加载更多的尾行是列表的最后一行：放进列表容器里（滚动的列表在框内滚到底才靠近）；逐页翻的翻页条在列表下面。 */
function listWithTail(html, tail) { return tail ? html.slice(0, html.lastIndexOf('</div>')) + tail + '</div>' : html; }
function listMoreCap(list, query, openAt) {
  const saved = LIST_PAGE.get(list);
  let n = saved && saved.query === query ? saved.n : LIST_PAGE_N;
  if (openAt >= n) n = Math.ceil((openAt + 1) / LIST_PAGE_N) * LIST_PAGE_N;
  if (!saved || saved.n !== n || saved.query !== query) LIST_PAGE.set(list, { n: n, query: query });
  return n;
}
const LIST_PAGE_SELECTION = pdlKeyed('listPageSelection');
function listPageWindow(list, count, query, openAt) {
  const saved = LIST_PAGE_SELECTION.get(list);
  const pages = Math.max(1, Math.ceil(count / LIST_PAGE_N));
  let page = saved?.query === query ? Math.min(saved.page, pages) : 1;
  if (openAt >= 0 && openAt !== saved?.openAt) page = Math.floor(openAt / LIST_PAGE_N) + 1;
  if (!saved || saved.page !== page || saved.query !== query || saved.openAt !== openAt) LIST_PAGE_SELECTION.set(list, { page, query, openAt });
  const start = (page - 1) * LIST_PAGE_N;
  if (pages === 1) return { start, controls: '' };
  function turn(target, label, icon) {
    return btn(tc(label), { iconOnly: true, sm: true, icon, act: 'listTurnPage',
      data: argAttrs({ list, page: target, query }), disabled: target < 1 || target > pages });
  }
  const controls = '<nav class="list-pagination" aria-label="' + h(tc('list.pagination')) + '">' +
    turn(page - 1, 'list.previousPage', 'left') + '<span class="num" aria-live="polite">' + page + ' / ' + pages + '</span>' +
    turn(page + 1, 'common.next', 'right') + '</nav>';
  return { start, controls };
}
A.listTurnPage = function (d) {
  const saved = LIST_PAGE_SELECTION.peek(d.list);
  LIST_PAGE_SELECTION.set(d.list, { page: Number(d.page), query: d.query, openAt: saved ? saved.openAt : -1 });
  render(true);
};
function lrText(html, tone) { return '<div class="lr-text' + (tone ? ' ' + tone : '') + '">' + html + '</div>'; }
/* 树：逐级加载的层级列表（文件树）。规则同样只在这里：每层缩进 16px，箭头在前导前面，行高用小行，悬停操作和数据列沿用列表行。
   .lr 行单元与 .lr-kids 子树容器分离：父节点更新仅补丁其 .lr，绝不重走其 .lr-kids 子树。 */
S.treeLoaded = {};   /* 读过的目录（数据，不是开合状态） */
function ltree(key, kids, o) {
  o = o || {};
  const loaded = S.treeLoaded[key] = S.treeLoaded[key] || {};
  const branchSig = o.branch ? vmJson(o.root) : null;
  function busyRow(depth) {
    return lrow({ layout: 'tree', depth: depth, twisty: 'leaf', title: PDL_COMPONENTS.loadingStatus(tc('common.loading')) });
  }
  function branchHtml(path, depth) {
    /* The branch reads its own state. Tree rows do not subscribe to sibling keys or loading. */
    return ctLeaf(pdlUnitScope('branch', [key, path]), branchSig + '|' + depth, function () {
      const branch = treeFoldIsOpen(key, path) ? o.branch(path) : null;
      const html = branch ? (branch.pending ? busyRow(depth) : walk(path, depth, branch.items)) : '';
      return '<div class="lr-kids" data-own="units">' + html + '</div>';
    }, true);
  }
  const drawRow = function (raw, r, depth) {
    const n = o.mapNode ? o.mapNode(raw, r) : raw;
    const tg = ' data-l="' + h(key) + '" data-p="' + h(n.path) + '"';
    const isOpen = n.dir ? treeFoldIsOpen(key, n.path) : false, twisty = n.dir ? (isOpen ? 'open' : 'closed') : 'leaf';
    const rowHtml = lrow(Object.assign({ layout: 'tree', depth: depth, twisty: o.flat ? '' : twisty, twAct: n.pick && n.dir ? tg : '', collapsedTip: n.collapsedTip, title: h(n.name),
      act: n.pick ? n.pick.act : n.dir ? 'fold' : o.fileAct, data: n.pick ? n.pick.data : n.dir ? ' data-f="tree"' + tg : (o.fileData ? o.fileData(n) : '') }, n.row || {}));
    return { html: rowHtml, meta: { shape: n.dir ? 'branch' : 'leaf', dir: !!n.dir, path: n.path, open: isOpen } };
  };
  function walk(path, depth, items = kids(path) || []) {
    const uRes = pdlUnits({
      id: pdlUnitScope('tree', [key, path]),
      items: items,
      keyOf: function (it) { return it && it.path != null ? String(it.path) : null; },
      root: o.root,
      draw: function (raw, r) { return drawRow(raw, r, depth); },
      onRowPatch: o.branch ? function (parent, _container, row) {
        if (row.meta.dir) parent.dataset.open = String(row.meta.open);
      } : null
    });
    const out = [];
    for (let i = 0; i < uRes.parts.length; i++) {
      const rowHtml = uRes.parts[i];
      const meta = uRes.metas[i];
      if (!meta.dir) { out.push(rowHtml); continue; }
      const p = meta.path;
      const isOpen = o.branch ? meta.open : treeFoldIsOpen(key, p);
      if (o.ready) loaded[p] = true;
      let branch;
      if (o.branch) branch = branchHtml(p, depth + 1);
      else {
        const busy = isOpen && (o.pending?.(p) || !loaded[p]);
        const sub = busy ? busyRow(depth + 1) : loaded[p] ? walk(p, depth + 1) : '';
        branch = sub ? '<div class="lr-kids" data-own="units">' + sub + '</div>' : '';
      }
      out.push('<div class="lr-node" data-node-key="node:' + h(p) + '" data-open="' + isOpen + '">' + rowHtml + branch + '</div>');
    }
    return out.join('');
  }
  const path = o.rootPath ?? (typeof o.root === 'string' ? o.root : '');
  const body = walk(path, 0, o.branch ? o.branch(path).items : undefined);
  return '<div class="group lr-list lr-tree' + (o.divider ? ' lined' : '') + '" data-own="units">' + (body || emptyState(o.empty || tc('list.emptyFolder'))) + '</div>';
}
/* 展开目录：已加载过的直接本地开合；第一次展开先画“加载中…”，接口返回后再画出下一级（数据变了才重画） */
const TREE_FOLD_HOOKS = [];
function onTreeFold(key, fn) {
  const entry = [key, fn];
  TREE_FOLD_HOOKS.push(entry);
  return function () {
    const i = TREE_FOLD_HOOKS.indexOf(entry);
    if (i >= 0) TREE_FOLD_HOOKS.splice(i, 1);
  };
}
function foldTree(d, el) {
  const loaded = S.treeLoaded[d.l] = S.treeLoaded[d.l] || {};
  const isOpen = !treeFoldIsOpen(d.l, d.p);
  treeFoldSet(d.l, d.p, isOpen);
  const open = foldTreeEnsure(d.l);
  TREE_FOLD_HOOKS.forEach(function (x) { if (x[0] === d.l) x[1](open, d.p, isOpen); });
  const node = el && el.closest('.lr-node');
  if (node && (loaded[d.p] || !isOpen)) {
    const arrow = el.matches('.tw') ? el : el.querySelector(':scope > .tw');
    if (arrow?.dataset.collapsedTip) {
      const tip = isOpen ? '' : arrow.dataset.collapsedTip;
      if (tip) arrow.dataset.tip = tip; else delete arrow.dataset.tip;
      arrow.innerHTML = treeArrow(tip);
    }
    if (arrow === el) arrow.setAttribute('aria-label', tc(isOpen ? 'common.collapse' : 'common.expand'));
    localOpen(node, isOpen, el);
    return;
  }
  render(true);
  if (isOpen && !loaded[d.p]) ioSend('tree:open', { l: d.l, p: d.p });   /* 第一次展开：读下一级（接口返回 tree:loaded 后画出来） */
}
ioOn('tree:loaded', function (e) { (S.treeLoaded[e.l] = S.treeLoaded[e.l] || {})[e.p] = true; render(true); });

/* 列表之间的小标题；可以带一个操作图标，高度固定，带不带图标都一样高 */
/* 组标签（组件库唯一的小标题，principles：一件事一个地方）：一组行上方的小字，或分组列表里一组的标题；可带计数、说明（问号）和组的操作。
   页面里的大小节标题是另一种（section 块的标题），只有这两种 */
/* tip：标题文字的提示（范围这类一句话的补充，不写成标题下的一行说明）
   v：放在哪种列表上（角色变体，样子只差留白）：缺省 = 页面里两组行之间；float = 浮层列表里（菜单、弹出层、启动面板、全部标签）；nav = 侧栏的分组。
   attrs：额外属性（侧栏分组编辑布局时的拖动 / 改名标记），不挑样子 */
function lrSection(t, actions, o) {
  o = o || {};
  const editSt = o.edit && typeof inlineEditState === 'function' ? inlineEditState(o.edit.key) : null;
  if (editSt) return '<div class="lr-section-label" data-editing="true"' + (o.v ? ' data-v="' + o.v + '"' : '') + (o.attrs || '') + '><span class="grow">' + inlineEditInput({ state: editSt, cls: 'inline-edit-row', label: o.edit.label }) + '</span></div>';
  const tt = o.html != null ? o.html : h(t);
  return '<div class="lr-section-label"' + (o.v ? ' data-v="' + o.v + '"' : '') + (o.attrs || '') + '><span class="grow">' + (o.tip ? '<span data-tip="' + h(o.tip) + '">' + tt + '</span>' : tt) + (o.count != null && o.count !== '' ? ' <span class="num">' + h(String(o.count)) + '</span>' : '') + (o.help ? helpTip(o.help) : '') + '</span>' + (actions || '') + '</div>';
}
/* 行内标记：状态点 */
function lrDot(tone, tip, c) { return '<span class="dot"' + (tone ? ' data-tone="' + tone + '"' : '') + (c ? ' style="--c:' + c + '"' : '') + (tip ? ' data-tip="' + h(tip) + '"' : '') + '></span>'; }

/* 一次只展开一行：展开区只在打开时画，开合是一次重画（局部更新只换变了的行，别的行节点不动） */
/* 列表的行展开：默认一次一行（再点收起、点别的换过去）；列表声明 expand: many 时每行各自开合。读取走键级 ROW_OPEN，绝不污染 ~S.folds */
function rowOpen(list, key) { return key != null && list != null && !!ROW_OPEN.get(list + '|' + key); }
function foldRow(d) {
  const v = FOLD_ROW_MAP[d.l];
  if (d.many) {
    const o = Object.assign({}, v && typeof v === 'object' ? v : {});
    if (o[d.k]) delete o[d.k]; else o[d.k] = true;
    foldRowWrite(d.l, o);
  } else {
    foldRowWrite(d.l, v === d.k ? null : d.k);
  }
  render(true);
}

/* 触屏（hover: none）：悬停能露出的东西，点一下也能露出——行的操作、胶囊 / 头像堆展开、? 的说明；再点一下或点别处收起。
   胶囊、头像堆、? 第一下只展开（不执行它的动作）；展开后再点：收起，有动作的照常执行 */
const TAP_HOST = '.rstack, .cap, .help-q, .stream-message, .workspace-thread-row, .lr, [data-swap]', TAP_PEEK = '.rstack, .cap, .help-q';
window.addEventListener('click', function (e) {
  if (!matchMedia('(hover: none)').matches) return;
  let host = e.target.closest ? e.target.closest(TAP_HOST) : null;
  let sameCap = true;
  if (host && host.matches('.cap') && host.closest('.rstack')) {
    const st = host.closest('.rstack');
    sameCap = host.classList.contains('tap-cap');
    st.querySelectorAll('.tap-cap').forEach(function (c) { c.classList.remove('tap-cap'); });
    host.classList.add('tap-cap'); host = st;
  }
  document.querySelectorAll('.tap-on').forEach(function (x) { if (!host || (x !== host && !x.contains(host))) x.classList.remove('tap-on'); });
  if (!host) return;
  const peek = host.matches(TAP_PEEK);
  if (host.classList.contains('tap-on')) {
    if (peek && !sameCap) { e.preventDefault(); e.stopPropagation(); return; }
    if (peek) {
      host.classList.remove('tap-on'); tipHide();
      if (!host.contains(e.target.closest('[data-act]'))) e.stopPropagation();
    }
    return;
  }
  host.classList.add('tap-on');
  if (peek) { e.preventDefault(); e.stopPropagation(); if (host.dataset.tip && !host.querySelector('.cap-x')) tipShow(host); }
}, true);

/* ───────── 弹出层里的一项（组件库）：视图模型只给数据，这里画 ─────────
   选项 { lead: { who } | { icon, big } | { glyph }, title: 文字 | [文字 | { hl: 命中的字 }], handle, tag, mono, sub, subTone: run | warn, subMono,
           value（右边的当前值）, chev（右箭头：进子页）, branch { label, act, args }（可单独点击的子页箭头）, go（右边“跳过去 ›”）, cur（已选，打勾）, sel（键盘选中）, act, args, disabled }
   另外三种：{ sep: 1 } 分隔线；{ sec: '小节名', mono }；{ note: '一行说明', tone: warn } */
function popEntry(x) {
  if (x.sep) return '<div class="divider" role="separator"></div>';
  if (x.sec != null) return lrSection(x.sec, '', { v: 'float', html: x.mono ? '<span class="mono">' + h(x.sec) + '</span>' : null });   /* 小节名：组标签（浮层列表里的那种） */
  if (x.note != null) return '<p class="pop-foot' + (x.tone === 'warn' ? ' vw-warn-t' : '') + '">' + h(x.note) + '</p>';
  const tx = function (t) { return Array.isArray(t) ? t.map(function (s) { return typeof s === 'string' ? h(s) : '<mark>' + h(s.hl) + '</mark>'; }).join('') : h(t); };
  const lead = !x.lead ? '' : x.lead.who ? whoAva(x.lead.who, { size: 's', tip: false, health: x.lead.health }) : x.lead.glyph ? glyph(x.lead.glyph, 'pop-glyph') : icon(x.lead.icon, x.lead.big ? 16 : 14);
  const title = (x.mono ? '<span class="mono">' + tx(x.title) + '</span>' : tx(x.title)) + (x.handle ? ' <span class="muted">' + h(x.handle) + '</span>' : '') + (x.tag ? ' <span class="pdl-meta-tag">' + h(x.tag) + '</span>' : '');
  const sub = x.sub ? (x.subTone ? '<span class="' + (x.subTone === 'run' ? 'pop-run' : 'vw-warn-t') + '">' : '') + (x.subMono ? '<span class="mono">' + h(x.sub) + '</span>' : h(x.sub)) + (x.subTone ? '</span>' : '') : '';
  /* 一项就是一行 lrow（小行）：前导 · 标题 + 说明 · 行尾（当前值、进子页、已选打勾）。
     整行能点（act）时就没有“跳过去”这一列：点行就是去那里，不再在行尾另写一遍 */
  const branch = x.branch ? btn(x.branch.label, { iconOnly: true, icon: 'right', size: 'xs', act: x.branch.act, data: argAttrs(x.branch.args) + ' data-stay' }) : '';
  const tail = (x.value != null ? '<span class="lr-meta">' + h(x.value) + '</span>' : '') + (x.go && !x.act ? '<span class="lr-meta">' + h(x.go) + '</span>' : '') + (x.chev && !branch ? icon('right', 14) : '') + (x.cur ? icon('check', 14) : '') + branch;
  return lrow({ layout: 'record', hook: 'pop-opt', rootAttrs: (x.stay ? ' data-stay' : '') + (x.why ? ' data-tip="' + h(x.why) + '"' : ''), act: x.act, data: argAttrs(x.args), lead: lead, title: title, sub: sub, cur: !!x.cur, sel: !!x.sel, disabled: !!x.disabled, cols: tail ? [{ w: 'ctl', v: tail }] : [] });
}
/* 分组列表的一段（组件库）：侧栏的置顶、对话组、项目、最近……都是它。
   - 只有一个滚动：外面的列表（导航栏）。段里不再套滚动容器。
   - 表头就是调用方给的那一行（比如“置顶 · 12 个对话”），和行一起滚动（组标签从不吸顶）；点表头（fold，data-f="sec"）收起 / 展开整段。
   - 段就是通用的父子关系：表头是父，行是子；缩进、对齐、收起都由这一个分组渲染决定，段不能单独定制。
   - 默认展开还是收起、几条以上折叠（limit 档位）由 PDL 按段的种类声明（groups: { pinned: { collapsed, limit } … }）；用户点过的状态盖在上面。
   - 行默认只显示前 SEC_COUNT[limit] 条，下面是同一个折叠开关（foldTg）“还有 N 条”，原地展开、⌃ 收起。
   - 收起整段、展开更多，按段记住（store 'secs'，刷新还在）。调用方自己管收起状态的段（对话组、项目）传 collapsed。 */
const SEC_COUNT = { s: 5, m: 10, l: 15 };   /* 折叠阈值档位；默认 l = 15 */
(function () { const s = store.get('secs', {}); Object.keys(s).forEach(function (k) { S.folds[FOLD_SEC + k] = s[k]; }); })();   /* 本机记着的分组段（存的格式不变：{ 段: { c, m } }） */
function secSave() { const o = {}; Object.keys(S.folds).forEach(function (k) { if (k.indexOf(FOLD_SEC) === 0) o[k.slice(FOLD_SEC.length)] = S.folds[k]; }); store.set('secs', o); }
function secSt(key, make) { return S.folds[FOLD_SEC + key] || (make ? (S.folds[FOLD_SEC + key] = {}) : null); }
function secCollapsed(key, dflt) { const st = secSt(key); return st && st.c != null ? !!st.c : !!dflt; }
/* ───────── 对话列表（组件库）：一个对话一行 + 分组段。视图模型只给数据，这里画 ─────────
   行 { id, title, time, cur, pinned, renaming, fav, meta: [{ text, tone: run | err }], badge: { kind: draft | at | unread, n }, more: { menu, label } }
   段 { key, head, rows, peek, collapsed, empty, gid }（所有段的行缩进相同：行内容左边和段表头左边对齐，一条规则，段不能单独缩进）；head：{ kind: 'sec', label, n, note } 段名 + “N 个对话”（点了收起整段）、
   { kind: 'group', id, name, n, open } 对话组、{ kind: 'proj', id, name, tip, open, warn, fixed, n, add } 项目；{ other: { open, n } } 是“其他项目”开关 */
function rowMore(menu, k, label, cls) { return btn(label || tc('common.moreActions'), { sm: true, iconOnly: true, icon: 'more', cls: cls, act: 'menu', data: ' data-menu="' + menu + '"' + MENU_DECL + (k != null ? ' data-k="' + h(k) + '"' : '') }); }
const TROW_TONE = { run: { cls: 'run', dot: true }, err: { cls: 'workspace-row-error' } };   /* 行的状态：执行中（圆点按状态表挑节拍预设）、出错 */
/* rn：原地改名的绑定（threads 块声明 rename = { form, path, blur }：回车提交给哪个表单、Esc 关掉哪个状态、失焦执行什么），组件不认识 */
function threadRow(v, rn, root, movable) {
  if (v.renaming && rn) return ('<form class="workspace-thread-row renaming" data-form="' + rn.form + '"><label class="sr" for="row-rename">' + h(tc('threadRow.name')) + '</label><input class="input" id="row-rename" value="') + h(v.title) + ('" maxlength="200" data-path="' + h(rn.path) + '" data-on-esc="close" data-on-blur="' + rn.blur + '"></form>');
  /* 一项状态：可以带身份（who，颜色是这一项自己的能力，取不到就是组件的中性默认）和执行状态（status，和头像的圈读同一张表）；
     runs：一条对话里有几只猫同时在执行时，按节拍轮流显示（通用轮换 data-rot，悬停不换） */
  const one = function (m) { const tn = TROW_TONE[m.tone]; const c = m.who ? whoInfo(m.who).color : '', st = c ? '--c:' + c : '';
    /* 执行中：圆点是唯一的 .dot（run 色调：身份色 + 状态表的颜色和节奏），不再用伪元素画 */
    const dt = tn && tn.dot ? '<span class="dot" data-tone="run"' + (m.who ? ' data-live="' + h(m.who) + '" data-status="' + h(m.status || '') + '"' : m.status ? ' data-status="' + h(m.status) + '"' : '') + (st ? ' style="' + st + '"' : '') + '></span>' : '';
    return tn ? '<span class="' + tn.cls + '"' + (m.who ? ' data-k="' + h(m.who) + '"' : '') + '>' + dt + h(m.text) + '</span>' : '<span>' + h(m.text) + '</span>'; };   /* data-k：这一项是谁（树键的一段）——轮换里换了顺序，节拍也按成员认，不按位置 */
  const state = [];
  if (v.hub) state.push({ text: tc('threadRow.meta.hub') });
  if (v.bedroom) state.push({ text: tc('threadRow.meta.bedroom') });
  if (v.runs && v.runs.length) state.push({ runs: v.runs.map(function (r) { return { who: r.who, status: r.status, tone: 'run', text: tc('threadRow.meta.run', whoInfo(r.who).name, Math.max(1, Math.round((r.secs || 0) / 60))) }; }) });
  else if (v.failed) state.push({ text: tc('common.status.error'), tone: 'err' });
  else if (v.running && v.who) state.push({ text: tc('threadRow.meta.running', whoInfo(v.who).name) });
  else if (v.note || v.restored) state.push({ text: rn && rn.note ? pv(rn.note, v, root) : v.note });
  else if (v.lastWho) state.push({ text: tc('threadRow.meta.replied', whoInfo(v.lastWho).name) });
  const meta = (v.fav ? ['<span class="workspace-row-star" data-tip="' + h(tc('threadRow.starred')) + '">' + icon('star', 12) + '</span>'] : []).concat(state.map(function (m) {
    if (!m.runs || m.runs.length < 2) return one(m.runs ? m.runs[0] : m);
    return rotHtml('span', 'trow-rot', m.runs.map(function (r) { return one(r); })); }));
  const n = (v.unread || 0) + (v.pending || 0), tip = [v.unread ? tc('threadRow.unread', v.unread) : '', v.pending ? tc('threadRow.pending', v.pending) : '', v.at ? tc('threadRow.mention', v.mention) : ''].filter(Boolean).join(' · ');
  const bdg = n || v.at ? badge(n || true, { at: v.at, tip: tip }) : '';
  /* 时间和草稿是同一格的状态（有草稿时显示“草稿”，主题色）：悬停时一起让位给操作 */
  const stamp = v.draft && !bdg ? '<span class="trow-draft">' + h(tc('common.status.draft')) + '</span>' : h(rn && rn.time ? pv(rn.time, v, root) : v.time || '');
  /* 一行对话就是一行 lrow：标题 · 第二行状态；行尾按行对齐（时间 / 计数），悬停的“更多”出现在时间的位置上（同一位置互斥）；置顶是左上角的标记 */
  return lrow({ layout: 'item', hook: 'workspace-thread-row' + (v.pinned ? ' pinned' : ''), rootAttrs: ' data-tid="' + h(v.id) + '"' + (movable ? ' data-edit="move" data-move-key="' + h(v.id) + '"' : ''), act: 'thread', data: ' data-id="' + h(v.id) + '"', headAttrs: ' data-tip="' + h(v.title) + '"',
    cur: v.cur ? 'page' : false, title: h(v.title), sub: meta.length ? meta.join(' · ') : '&#8203;', aside: [stamp, bdg], swap: true,   /* 状态行总在：没有状态时留空一行，所有对话行一样高 */
    actsHtml: rn && rn.more ? (rn.acts || []).map(function (c) { return pvControl(c, v, root); }).join('') + rowMore(menuLive(rowMenuItems(rn.more.items, v, root)), v.id, pv(rn.more.label, v, root)) : '',   /* 悬停时换上来的：声明的操作按钮（acts）+ 更多 */
    acts: rn && rn.more ? [] : [{ icon: 'more', label: tc('threadRow.more', v.title), act: 'menu', data: ' data-menu="' + (rn && rn.menu || '') + '" data-k="' + h(v.id) + '"' }],
    /* 置顶是左上角的标记；主题声明了 pin 就是开关：置顶了一直在，没置顶时悬停这一行才出现，点一下切换（不占行尾的操作位，不挡标题） */
    pre: rn && rn.pin ? '<button type="button" class="lr-pin"' + actAttrs(rn.pin.act, pvArgsObj(rn.pin.args, v, root)) + ' aria-pressed="' + !!v.pinned + '" data-tip="' + h(pv(rn.pin.label, v, root)) + '" aria-label="' + h(pv(rn.pin.label, v, root)) + '">' + icon('pin', 12) + '</button>'
      : v.pinned ? '<span data-tip="' + h(tc('threadRow.pinned')) + '" aria-label="' + h(tc('threadRow.pinned')) + '">' + icon('pin', 12) + '</span>' : '',
    preLive: !!(rn && rn.pin) });
}
/* 行 / 行内的更多按钮仍是同一个 rowMore；只把菜单项与插槽按声明展开。 */
function rowMenuItems(items, data, root) { return items.flatMap(function (it) { return it.slot ? pdlMenuItems(it.slot, pvArgsObj(it.args, data, root)) : pvMenu([it], data, root); }); }
PDL_COMPONENTS.rowMore = function (p, sc, root) { return rowMore(menuLive(rowMenuItems(p.items, sc, root)), pv(p.k, sc, root), pv(p.label, sc, root)); };
PDL_COMPONENTS.rowMore.catalog = { g: 'rows', view: 'chat.header', get props() { return pdlLoc(pdlQuery({ type: 'component' }).find(function (n) { return n.node.use === 'rowMore'; }).node.props); } };
/* 段头（组件库，一个形式；置顶、最近、项目、对话组都是它）：三格——标题 ·（空白）· [数量 ⇄ 段的操作（项目的 + ⋯）] · 状态箭头（› 收起 / ⌄ 展开）。数量和操作同一格互斥，悬停时操作换上来；箭头是自己的一格，不参与互斥；点了收起 / 展开整段；右边悬停出现段的操作。
   置顶、最近、对话组、项目都是它——不同的只是图标和点了交给谁 */
function secHead(o) {
  /* 整个头是开合的那一下（role=button，和可点的行一样）；段的操作（⋯、+）是它旁边的兄弟格子，不叠在开合按钮上面 */
  return '<div class="workspace-group-heading" role="button" tabindex="0"' + (o.act ? ' data-act="' + o.act + '"' : '') + (o.data || '') + ' aria-expanded="' + !!o.open + '"' + (o.tip ? ' data-tip="' + h(o.tip) + '"' : '') + (o.note ? ' data-note="' + o.note + '"' : '') + '><span class="workspace-group-button"><span class="workspace-group-lead">' + icon(o.icon, 14) + '<span class="n">' + h(o.name) + '</span>' + (o.extra || '') + '</span>' + (o.n != null ? qty(o.n) : '') + twisty(o.open) + '</span>' + (o.acts ? '<span class="workspace-group-actions">' + o.acts + '</span>' : '') + '</div>';
}
/* 段头的绑定在主题的 threads 块里声明（heads[种类] = { icon, act, args, more: { menu, label }, add: { act, args } }，参数里的 @字段 取段头的数据）：
   点表头改哪个状态、⋯ 打开哪个菜单、+ 去哪，组件不认识。kind = sec 的段自己开合（折叠组件的 fold sec），图标按段的 key 声明 */
function threadSecHead(hd, dc, root) {
  const d = (dc.heads || {})[hd.kind] || {}, ic = d.icon && typeof d.icon === 'object' ? d.icon[hd.key] || d.icon['*'] : d.icon;
  if (hd.kind === 'sec') return secHead({ act: 'fold', data: ' data-f="sec" data-k="' + h(hd.key) + '"' + (hd.dflt ? ' data-dflt="1"' : ''), open: !hd.collapsed, icon: ic, name: tc('threadRow.section', hd.key), n: hd.n, note: hd.note });
  const more = d.more ? rowMore(d.more.items ? menuLive(pvMenu(d.more.items, hd, root)) : d.more.menu, hd.id, pv(d.more.label, hd, root), 'workspace-group-hover') : '', add = hd.add && d.add ? btn(pv(d.add.label, hd, root), { iconOnly: true, icon: 'plus', sm: true, act: d.add.act, data: pvArgs(d.add.args, hd, root), cls: 'workspace-group-hover' }) : '';
  return secHead({ act: d.act, data: pvArgs(d.args, hd, root), open: hd.open, icon: ic, name: hd.unassigned ? tc('threadRow.unassigned') : hd.name, tip: hd.tip, n: hd.n,
    extra: (hd.warn ? lrDot('warn', hd.warn) : '') + (hd.fixed ? '<span class="t-s faint">' + h(tc('threadRow.fixed')) + '</span>' : ''), acts: hd.add ? add + more : more });
}
/* dc：threads 块的声明（groups 每种段的默认、heads 段头的绑定、other「其他项目」那一段的开合、rename 行的原地改名）。
   「其他项目」是同一种段头（名字 · 数量 · 箭头），点了展开的是它下面的几段（other.sections） */
function threadSections(list, dc, root, renderRows, parent = []) {
  dc = dc || {}; const groups = dc.groups || {};
  const keys = renderRows && typeof pdlUnitKeys === 'function' && pdlUnitKeys(list, pvItemKey);
  return (list || []).map(function (s, index) {
    const path = keys && parent.concat(keys[index]);
    const dflt = (groups || {})[String(s.key || '').split(':')[0]] || {};
    if (s.other) { const d = dc.other || {}; return secHead({ act: d.act, data: pvArgs(d.args, s.other, root), open: s.other.open, name: tc('threadRow.otherProjects'), n: s.other.n }) + (s.other.open ? threadSections(s.other.sections, dc, root, keys && renderRows, path) : ''); }
    /* move（主题声明的动作）：对话能拖进别的分组、拖出到不分组的段；段是放下的容器（data-move-act + 它是哪一段）；rowDrop（段的数据）：放在这一段的行上是插进先后（insert）还是放到那一行上（onto） */
    const mvAct = dc.move ? pv(dc.move, root, root) : '', mv = !!mvAct;
    const rows = function (items, slot) { return path ? renderRows(items, path.concat(slot), mv) : items.map(function (v) { return threadRow(v, dc.rename, root, mv); }); };
    return gsection({ key: s.key, collapsed: s.collapsed, dflt: !!dflt.collapsed, step: dflt.limit, rows: rows(s.rows, 'rows'), peek: rows(s.peek || [], 'peek'), empty: s.empty ? emptyState(tc('threadRow.empty', s.empty)) : '',
      attrs: (s.gid ? ' data-gid="' + h(s.gid) + '"' : '') + (mv ? ' data-move="threads" data-move-act="' + h(mvAct) + '" data-to="' + h(s.gid || '') + '"' + (s.rowDrop ? ' data-move-rows="' + h(s.rowDrop) + '"' : '') : ''), head: threadSecHead(Object.assign({ key: s.key, collapsed: s.collapsed != null ? s.collapsed : secCollapsed(s.key, !!dflt.collapsed), dflt: !!dflt.collapsed }, s.head), dc, root) });
  }).join('');
}
function gsection(o) {
  const key = o.key, rows = o.rows || [], n = SEC_COUNT[o.step || 'l'];
  const collapsed = o.collapsed != null ? !!o.collapsed : secCollapsed(key, !!o.dflt), more = !!(secSt(key) && secSt(key).m);
  /* 所有行都画出来，收起 / “还有 N 条”只改段上的属性（data-collapsed / data-more），点开关是本地更新、不重画：
     展开时露 .gsec-rows（多出的几条在 .gsec-x 里，data-more 时才露）；收起时只露 .gsec-peek（需要注意的那几行） */
  const fold = rows.length > n ? secMoreTg(key, more, rows.length - n) : '';
  return '<section class="gsec" data-sec="' + h(key) + '"' + (collapsed ? ' data-collapsed' : '') + (more ? ' data-more' : '') + (o.attrs || '') + '><div class="gsec-h">' + o.head + '</div><div class="gsec-b">' +
    '<div class="gsec-rows">' + (rows.slice(0, n).join('') || (o.empty || '')) + (rows.length > n ? '<div class="gsec-x">' + rows.slice(n).join('') + '</div>' : '') + fold + '</div>' +
    '<div class="gsec-peek">' + (o.peek || []).join('') + '</div></div></section>';
}
function secMoreTg(key, more, extra) { return foldTg(more, 'fold', ' data-f="more" data-k="' + h(key) + '"', more ? '' : tc('fold.moreHtml', '<span class="num">' + extra + '</span>'), more ? tc('common.collapse') : '', 'bottom'); }
/* 段的收起 / 展开：本地更新（段的属性 + 表头箭头），不重画整页。对话组、项目的表头也走它（状态各自存，DOM 一样改） */
function secFlip(el, collapsed) {
  const sec = el && el.closest('.gsec'); if (!sec) { render(true); return; }
  sec.toggleAttribute('data-collapsed', collapsed);
  const b = sec.querySelector(':scope > .gsec-h .workspace-group-heading'); if (b) { b.setAttribute('aria-expanded', String(!collapsed));  }
}
function foldSec(d, el) { const st = secSt(d.k, true); st.c = !secCollapsed(d.k, d.dflt === '1'); secSave(); secFlip(el, st.c); };
function foldMore(d, el) {
  const st = secSt(d.k, true); st.m = !st.m; secSave();
  const sec = el && el.closest('.gsec'); if (!sec) { render(true); return; }
  sec.toggleAttribute('data-more', st.m); el.outerHTML = secMoreTg(d.k, st.m, sec.querySelectorAll(':scope .gsec-x > *').length);
};
/* A data table with an optional action on each row heading. Values are plain text. */
PDL_COMPONENTS.dataTable = function (p) {
  const cell = function (tag, value, numeric, attrs) {
    return '<' + tag + (numeric ? ' class="num" data-numeric' : '') + (attrs || '') + '>' + value + '</' + tag + '>';
  };
  const head = p.columns.map(function (column) { return cell('th', h(column.label), column.numeric, ' scope="col"'); }).join('');
  const body = p.rows.map(function (row) {
    const title = row.open
      ? btn(row.label, { link: true, sm: true, act: row.open.act, data: argAttrs(row.open.args) })
      : '<span class="pdl-ellipsis">' + h(row.label) + '</span>';
    const values = row.cells.map(function (value, i) {
      return cell('td', h(value.text), p.columns[i + 1].numeric, value.tip ? ' data-tip="' + h(value.tip) + '"' : '');
    }).join('');
    return '<tr>' + cell('th', title, false, ' scope="row"') + values + '</tr>';
  }).join('');
  return '<div class="group data-table' + (p.compact ? ' compact' : '') + '"><table aria-label="' + h(p.label) + '"><thead><tr>' + head + '</tr></thead><tbody>' + body + '</tbody></table></div>';
};

/* A titled list of source choices: optional warning, one state column when any row has one,
   and the same number of action slots on every row so subgrid tracks stay aligned. */
PDL_COMPONENTS.sourceChoices = function (p) {
  if (!p) return '';
  const rows = Array.isArray(p.rows) ? p.rows : [];
  const warning = p.warning ? '<div class="prose vw-md">' + mdLite(String(p.warning)) + '</div>' : '';
  if (!warning && !rows.length) return '';
  const hasState = rows.some(function (r) { return !!(r && r.state); });
  const maxActions = rows.reduce(function (m, r) { return Math.max(m, r && Array.isArray(r.actions) ? r.actions.length : 0); }, 0);
  const items = rows.map(function (row) {
    row = row || {};
    const cols = [];
    if (hasState) cols.push({ w: 'state', v: row.state ? h(row.state) : '' });
    for (let i = 0; i < maxActions; i++) {
      const action = row.actions && row.actions[i];
      cols.push({ w: 'ctl', v: action ? btn(action.label, { sm: true, act: action.act, data: argAttrs(action.args) }) : '' });
    }
    return {
      layout: 'two', key: row.id, title: h(row.title), sub: row.sub ? h(row.sub) : '',
      act: row.open ? row.open.act : '', data: row.open ? argAttrs(row.open.args) : '', cols: cols,
    };
  });
  return section({ title: p.title, body: warning + (items.length ? lrList(p.id || 'source-choices', items) : '') });
};

/* ───────── 目录登记：这个文件里的组件 ───────── */
Object.assign(LIB_CATALOG, {
  lrow: { g: 'rows', via: ['type:list', 'type:settings'], ex: function (s) { return '<div class="group lr-list">' + s.rows.map(function (r) { return lrow({ layout: 'two', title: h(r.title), sub: h(r.sub), act: 'noop' }); }).join('') + '</div>'; } },
  ltree: { g: 'rows', via: ['type:tree'], ex: function (s) { return ltree('catalog-ltree', function (p) { return (s.tree[p] || []).map(function (n) { return { name: n.name, path: n.path, dir: n.dir, row: { title: '<span class="mono">' + h(n.name) + '</span>' } }; }); }, {}); } },
  threadRow: { g: 'rows', via: ['type:threads'], ex: function (s) { return '<div class="workspace-threads">' + s.threads[0].rows.map(threadRow).join('') + '</div>'; } },
  gsection: { g: 'rows', via: ['type:threads'], ex: function (s) { return threadSections(s.threads, {}); } },
  popEntry: { g: 'popups', via: ['type:opts'], ex: function (s) { return '<div class="pop-list cat-pop">' + s.pop.map(popEntry).join('') + '</div>'; } }
});
