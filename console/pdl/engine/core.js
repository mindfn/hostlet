/* 边界：引擎只放机制与时机，不认任何具体名字、不为单个位置打补丁 */
/* PDL 控制台 · 公共部分：图标、状态、组件、外壳、渲染、动作分发。各区域文件往注册表里加页面、面板、动作、菜单。 */
'use strict';
/* ───────────── Icons ───────────── */
/* 图标在 icons.js（组件库的图标登记，一处） */

/* 图标（路径数据，24 网格、1.75 描边、圆端点，和 shell 一致）。
   来源：packages/ui/src/ShellIcons.tsx（ShellGlyph / WorksIcon / MemoryBookStarIcon，外壳入口用的那一套）、
   packages/web/src/components/hub-icons.tsx（HubIcon，设置 / 工作台入口用的那一套）。那里没有的含义用自己的字形（同网格、同描边） */


/* 文字输出的最后一步：转义；PDL 里的文案键（'t:包.键'）不管从哪条路径到这里，都换成当前语言的字 */
function h(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

/* ───────────── 启动─────────────
   各层加载时只登记（组件、声明、动作、视图模型），不读数据；入口等所有脚本按序执行完后调用 pdlStart，按阶段跑：
   data 应用从接口读数据 → early 应用里依赖数据的初始化（PDL 之前的那些模块）→ pdl 插件的 PDL 片段 → doc 主题文档（当前主题、升级）→
   late 依赖主题文档的初始化（工作台的各个面板）→ boot 打开第一屏。返回 Promise 的函数要等它完成才进下一阶段。同一阶段里按登记的先后跑（就是脚本的加载顺序：engine → platform → library → theme → app） */
const START = { platform: [], theme: [], data: [], early: [], pdl: [], doc: [], late: [], boot: [] };   /* platform 最先（跨端共享编码器），theme 随后：主题包读完之前别的阶段都不开始（界面、配色、文案都来自主题） */
/* 只有首屏依赖的任务标 required。辅助任务单独报错，同阶段的其他任务仍按登记顺序启动。 */
function onStart(phase, fn, { required = false } = {}) {
  START[phase].push(function () {
    try {
      const work = fn();
      if (typeof work?.then === 'function') return required ? work : Promise.resolve(work).catch(console.error);
    } catch (error) {
      if (required) return Promise.reject(error);
      console.error(error);
    }
  });
}
let START_WAIT = 0, START_BOOT = false;   /* START_BOOT：进入最后一个阶段（boot，画第一屏）之前，任何地方调 render 都不画 */   /* 正在等某个阶段返回的异步读（静止信号把它算作忙） */
async function pdlStart() {
  for (const p of Object.keys(START)) {
    if (p === 'boot') START_BOOT = true;
    const ps = START[p].map(fn => fn()).filter(Boolean);
    if (!ps.length) continue;
    START_WAIT++;
    try {
      const failed = (await Promise.allSettled(ps)).find(r => r.status === 'rejected');
      if (failed) {
        START_BOOT = false;
        throw failed.reason;
      }
    } finally { START_WAIT--; }
  }
}   /* 一个阶段里的函数可以返回 Promise：下一个阶段等它（第一屏要用的本地素材先读完再画） */
/* ───────────── State ───────────── */
const PDL_PREF_PREFIX = 'pdl:';
const store = {
  get: function (k, d) {
    try {
      const current = localStorage.getItem(PDL_PREF_PREFIX + k);
      return current === null ? d : JSON.parse(current);
    } catch (e) { return d; }
  },
  set: function (k, v) { try { localStorage.setItem(PDL_PREF_PREFIX + k, JSON.stringify(v)); } catch (e) { /* 存储不可用时忽略 */ } }
};
/* 读取记录（按数据 / 状态局部更新，见 frame.js 的 ctLeaf）：正在画的容器各有一个集合，画的时候读到的来源记进去。
   界面状态（S、应用的 CS）套一层只记读取的代理：画的时候读到的顶层键记成 ~S.键 / ~CS.键（读出来的仍是原对象，身份不变）；
   声明式的 set / toggle / pick 按路径知道改了哪个顶层键，只重画读过它的容器 */
const READ_SCOPES = [], TRACKED = new Map(), TRACKED_PROXY = new WeakSet();
let READ_OWN = null;   /* 正在画的那一块自己读的（不含它里面的子视图、单元交上来的）：数据只碰到某个子视图自己读的东西时，只重画它（frame.js renderLocal） */
function pdlTrack(o, name) {
  if (TRACKED.has(o)) return TRACKED.get(o).proxy;
  const proxy = new Proxy(o, {
    get: function (t, k) {
      const v = t[k];
      if (TRACKED_PROXY.has(v)) return v;
      if (READ_SCOPES.length && typeof k === 'string') {
        for (let i = 0; i < READ_SCOPES.length; i++) READ_SCOPES[i].add('~' + name + '.' + k);
        if (READ_OWN) READ_OWN.add('~' + name + '.' + k);
      }
      return v;
    }
  });
  TRACKED.set(o, { proxy: proxy, name: name });
  TRACKED_PROXY.add(proxy);
  return proxy;
}
/* 键级响应式状态（O(1) 变更通知，不走 stateSnap 整对象 JSON.stringify）：
   单键读记 '~k:<name>|<key>'，结构读记 '~k:<name>|*'；写或外部 touch 精确标脏。 */
const KEYED_DIRTY = new Set();
function keyedNote(token) {
  if (!READ_SCOPES.length) return;
  for (let i = 0; i < READ_SCOPES.length; i++) READ_SCOPES[i].add(token);
  if (READ_OWN) READ_OWN.add(token);
}
function pdlKeyed(name) {
  const data = new Map();
  const prefix = '~k:' + JSON.stringify(name) + '|';
  const keyTok = function (k) { return prefix + JSON.stringify(k); };
  const structTok = prefix + '*', allTok = prefix + 'all';
  const noteKey = function (k) {
    keyedNote(keyTok(String(k)));
    keyedNote(allTok);
  };
  return {
    name: name,
    get: function (k) { noteKey(k); return data.get(String(k)); },
    has: function (k) { noteKey(k); return data.has(String(k)); },
    peek: function (k) { return data.get(String(k)); },
    struct: function () { keyedNote(structTok); },
    keys: function () { keyedNote(structTok); return Array.from(data.keys()); },
    size: function () { keyedNote(structTok); return data.size; },
    set: function (k, v) {
      const sk = String(k), had = data.has(sk), prev = data.get(sk);
      if (had && Object.is(prev, v)) return false;
      data.set(sk, v);
      KEYED_DIRTY.add(keyTok(sk));
      if (!had) KEYED_DIRTY.add(structTok);
      return true;
    },
    delete: function (k) {
      const sk = String(k);
      if (!data.has(sk)) return false;
      data.delete(sk);
      KEYED_DIRTY.add(keyTok(sk));
      KEYED_DIRTY.add(structTok);
      return true;
    },
    touch: function (k) { KEYED_DIRTY.add(keyTok(String(k))); },
    touchAll: function () { KEYED_DIRTY.add(allTok); },
    touchStruct: function () { KEYED_DIRTY.add(structTok); },
    clear: function () {
      data.clear();
      KEYED_DIRTY.add(allTok);
      KEYED_DIRTY.add(structTok);
    }
  };
}
function keyedChanged() {
  if (!KEYED_DIRTY.size) return [];
  const out = Array.from(KEYED_DIRTY);
  KEYED_DIRTY.clear();
  return out;
}
/* 懒求值键集合：视图模型签名只含键序列与结构签名。普通数组操作仍读取行内容。
   不变式：readItem 只能读受追踪来源（pdlKeyed / pdlTrack）。 */
const PDL_KEYED_LISTS = new WeakMap();
let PDL_KEYS_ONLY = false;
function pdlKeyedList(keys, readItem, opts) {
  const ks = keys.map(String), sig = opts?.sig;
  const signature = { __pdlKeys: ks, __sig: sig };
  const toJSON = function () { return signature; };
  const indexOfProp = function (prop) {
    if (typeof prop !== 'string' || !prop.length) return -1;
    const n = Number(prop);
    return Number.isInteger(n) && n >= 0 && n < ks.length && String(n) === prop ? n : -1;
  };
  const list = new Proxy(ks.slice(), {
    get: function (t, prop, recv) {
      if (prop === 'toJSON' && PDL_KEYS_ONLY) return toJSON;
      const idx = indexOfProp(prop);
      if (idx >= 0) return readItem(ks[idx]);
      return Reflect.get(t, prop, recv);
    },
    getOwnPropertyDescriptor: function (t, prop) {
      const idx = indexOfProp(prop);
      if (idx >= 0) return { value: readItem(ks[idx]), writable: true, enumerable: true, configurable: true };
      return Reflect.getOwnPropertyDescriptor(t, prop);
    }
  });
  PDL_KEYED_LISTS.set(list, { keys: ks, read: readItem, sig: sig, initialKey: opts?.initialKey });
  return list;
}
function pdlKeyedListInfo(list) { return PDL_KEYED_LISTS.get(list); }
const S = pdlTrack({
  /* 路由、参数、空间、弹窗栈都由投影的运行时状态推出（proj.js 的 S.route / S.param / S.space / S.popOrder）；应用自己的字段由应用登记（app/state.js） */
  menu: null, dialog: null, toast: null,
  popOn: {}, justAdded: null,
  tweaks: store.get('tweaks', { lines: false, sans: false, compact: false, theme: 'light' }),
  plugins: {},   /* 插件装没装、开没开（应用在启动时从插件列表定） */
  lang: 'zh'
}, 'S');
function plugOn(k) { const p = S.plugins[k]; return !!(p && p.installed && p.on); }


/* ───────────── Rail + nav ───────────── */
/* 空间：第二栏显示什么。切换空间或按完整页面地址导航时才换它，局部打开内容留在当前空间。
   声明了 own 的空间（不属于产品界面的页面）单独算一个空间。 */
/* 路由属于哪个空间、工作台属于哪个空间：都读空间声明（PDL_SPACES，pdl.js），引擎不认空间名和路由名 */
function routeSpace(r) { const ks = Object.keys(PDL_SPACES); return ENGINE_PARTS.pluginRoute?.(r)?.space || ks.find(function (k) { const s = PDL_SPACES[k]; return (s.routes || []).indexOf(r) >= 0 || (s.prefix && r.indexOf(s.prefix) === 0); }) || ks.find(function (k) { return PDL_SPACES[k].fallback; }); }
function startRoute() { const k = Object.keys(PDL_SPACES).find(function (x) { return PDL_SPACES[x].start; }); return PDL_SPACES[k].home; }
function panelSpace() { return Object.keys(PDL_SPACES).find(function (k) { return PDL_SPACES[k].panel; }); }
function inPanelSpace(r) { return routeSpace(r) === panelSpace(); }
function space() { if (!S.space) S.space = routeSpace(S.route); return S.space; }
/* 二级栏的外壳：标题行、可滚动的内容、底部；右边缘是可以拖动的分隔线（宽度记在这台设备上）。所有二级栏都用它画 */

/* ───────────── 注册表：各区域文件往里加 ───────────── */
const PAGES = {};
const TITLES = {};
const MENU_FNS = {};
/* 单选组（radio 动作）：功能模块登记自己的分组 RADIO_GROUPS[组] = function (值)，和 MENU_FNS 一样 */
const RADIO_GROUPS = {};
/* 入口的计数徽标：入口声明 badge: 名字，功能模块登记 BADGES[名字]() 返回数（和 WHEN 一样，引擎不认入口 id） */
const BADGES = {};
const CHANGES = {};
const FORMS = {};
/* 区域可以替换的外壳部分：NAV_OVERRIDE[space]() 返回整个二级列表 HTML；KEY_FNS 里的函数返回 true 表示已处理按键 */
const NAV_OVERRIDE = {};
const OVERLAY_OVERRIDE = {};
/* 弹窗登记：POPUPS[key]() 返回这个弹窗现在的内容（没开就返回 ''）；key 对应 PDL_POPUPS 里的声明。栈、层级、遮罩由引擎推导（frame.js） */
const POPUPS = {};
/* 暂时关不掉的弹窗：POP_HOLD[key]() 为真时，取消、×、Esc、点外面都不关它（frame.js popClose），比如对话框确定后还在等 */
const POP_HOLD = {};
/* A view and its tabs use the same identity and placement. The theme chooses where to show them. */
const VIEW_ENTRIES = new Map(), WS_GROUPS = [];
const VIEW_ENTRIES_VER = pdlKeyed('viewEntries');
(function () {
  const rawSet = VIEW_ENTRIES.set.bind(VIEW_ENTRIES);
  const rawDelete = VIEW_ENTRIES.delete.bind(VIEW_ENTRIES);
  const rawClear = VIEW_ENTRIES.clear.bind(VIEW_ENTRIES);
  VIEW_ENTRIES.set = function (k, v) {
    const prev = VIEW_ENTRIES.get(k);
    const out = rawSet(k, v);
    VIEW_ENTRIES_VER.touch(k);
    if (prev?.entry || v?.entry) VIEW_ENTRIES_VER.touchStruct();
    return out;
  };
  VIEW_ENTRIES.delete = function (k) {
    const prev = VIEW_ENTRIES.get(k);
    if (!rawDelete(k)) return false;
    VIEW_ENTRIES_VER.touch(k);
    if (prev?.entry) VIEW_ENTRIES_VER.touchStruct();
    return true;
  };
  VIEW_ENTRIES.clear = function () {
    if (!VIEW_ENTRIES.size) return;
    rawClear();
    VIEW_ENTRIES_VER.touchAll();
    VIEW_ENTRIES_VER.touchStruct();
  };
})();
function viewPlacesOf(spec) {
  return Array.isArray(spec?.places) && spec.places.length ? spec.places : ['panel'];
}
function registerView(spec) {
  const view = { ...spec, places: viewPlacesOf(spec) };
  VIEW_ENTRIES.set(view.id, view);
  return view;
}
const KEY_FNS = [];
/* 引擎经组件库画的部件：组件库加载时登记，引擎只按这几个名字调用，不认识组件——
   fieldErr()            把字段错误（FIELD_ERR）画到字段下面
   menu(m) / dialog(d)   菜单、对话框的内容（弹窗栈里的 menu / dialog）
   modal(o)              模态（标题、正文、底部按钮的声明，见组件库 btnsHtml）
   toast(…) / undo(…)    提示条、撤销条
   copied(el)            复制之后那个图标原地变勾
   back(d)               返回按钮（返回槽里的描述）
   ctBox(键, 结点, 子块, 底层)  结构页里加的容器（盒子 + 入口插槽）
   md(源文)              Markdown → HTML（消息正文、说明）
   whoText(身份, o)      身份的显示文字
   icons({ 名: 字形 })    登记字形（插件自带的图标，命名空间 plugin:<包>/<名>）
   pluginPop(弹窗, 插件, 声明)  插件自己的弹窗（浮动小窗 + 插件框）
   dragBin(字)           拖动入口时出现的“移出”区
   dialogSync(d)         把对话框里正在填的值读回 d.fields（每种字段的读法是对话框组件的事）
   其余见各自的调用处（overlays、返回、视图的读取状态……） */
const ENGINE_PARTS = {};
function span(name, attributes, run) {
  const provider = ENGINE_PARTS.spans, measurements = ENGINE_PARTS.measurements;
  const observe = measurements && Object.hasOwn(measurements, name) ? measurements[name] : undefined;
  if (observe) return observe(attributes, provider ? () => provider.span(name, attributes, run) : run);
  return provider ? provider.span(name, attributes, run) : run();
}
/* Capture only the current synchronous scope for a scheduled continuation. */
function bindSpan(run) {
  return ENGINE_PARTS.spans ? ENGINE_PARTS.spans.bind(run) : run;
}
/* 数据口：引擎和组件库经它和数据层说话，不认识接口门面。宿主（应用）启动时把门面接上：ioConnect({ send, on, act, file })。
   ioSend(事件, 内容) 发给数据层；ioOn(事件, fn) 听数据层推来的事件（接上之前登记的，接上时补挂）；动作表里没有的名字经 act 找；file(路径) 服务端文件的地址；now() 数据层的时钟 */
const IO = { port: null, subs: [] };
function ioConnect(port) { IO.port = port; IO.subs.forEach(function (s) { port.on(s[0], s[1]); }); IO.subs = []; }
function ioSend(ev, payload) { if (IO.port) IO.port.send(ev, payload); }
function ioOn(ev, fn) { if (IO.port) IO.port.on(ev, fn); else IO.subs.push([ev, fn]); }
function ioNow() { return IO.port && IO.port.now ? IO.port.now() : Date.now(); }   /* 现在几点：数据层的时钟 */
function ioFile(path) { return IO.port && IO.port.file ? IO.port.file(path) : ''; }
/* 根元素上的状态类（各层登记：返回类名或空串），画在外壳的固定类之后 */
const APP_CLASS = [];
/* 整页画完、弹窗里正在填的值放回之后，组件同步自己的显示（下拉按钮上的字……）：组件库登记 */
const PAINT_SYNC = [];

/* ───────────── Overlays ───────────── */
/* PDL 里声明的菜单（more 控件的 items）：画的时候按当前数据算出各项，按内容登记成一个键；点开时先找这里 */
const MENU_LIVE = {};
function menuLive(items) { const s = JSON.stringify(items); let x = 5381; for (let i = 0; i < s.length; i++) x = (x * 33 + s.charCodeAt(i)) | 0; const k = 'pdl:' + (x >>> 0).toString(36); MENU_LIVE[k] = items; return k; }
/* 打开时才有数据的菜单：PDL_VIEWS['menu.<名>'] 的 items（同 more 的 items，可带 from / item），数据 = 视图的 VM + 打开时的参数 */
function menuItems(key, args) {
  const v = pdlLoc(PDL_VIEWS['menu.' + key]);
  if (v) { const root = Object.assign({}, v.vm ? vmRead(v.vm) || {} : {}, args || {}); return pvMenu(v.items, root, root); }
  return MENU_LIVE[key] || (MENU_FNS[key] ? MENU_FNS[key]() : []);
}
POPUPS.menu = function () { return S.menu ? ENGINE_PARTS.menu(S.menu) : ''; };
/* 菜单贴着打开它的元素（组件库的锚定）；那个元素不在了，菜单就收起 */
function menuAnchor(el) { popAnchor('menu', el); }
POPUPS.dialog = function () { return S.dialog ? ENGINE_PARTS.dialog(S.dialog) : ''; };
POP_HOLD.dialog = function () { return !!(S.dialog && S.dialog.pending); };
/* 声明里的一组值整个按绑定取值（'$.x' / 't:…' / { t, args }，嵌套的对象和数组逐层取）；函数原样留着 */
/* 数组里的 { from, item } 按一组数据展开（item 里 @ 是那一项），带 when 的项不成立就不要 */
function pvDeep(x, root, sc) {
  sc = sc || root;
  if (typeof x === 'string') return pv(x, sc, root);
  if (Array.isArray(x)) return [].concat.apply([], x.map(function (y) {
    if (y && typeof y === 'object' && y.from && y.item) return pvList(y.from, sc, root).map(function (z) { return pvDeep(y.item, root, z); });
    if (y && typeof y === 'object' && !Array.isArray(y) && y.when != null && !pvOk(y.when, sc, root)) return [];
    return [pvDeep(y, root, sc)];
  }));
  if (x && typeof x === 'object' && Object.getPrototypeOf(x) === Object.prototype) { if (typeof x.t === 'string' || x.lit != null) return pv(x, sc, root);
    if ('of' in x) { if (!x.map) return pv(x, sc, root); const k = pvOf(x, sc, root); return pvDeep(k != null && k in x.map ? x.map[k] : x.map._, root, sc); }   /* 值的写法 / 值映射：取到的值再整个解析 */
    const o = {}; Object.keys(x).forEach(function (k) { if (k !== 'when') o[k] = pvDeep(x[k], root, sc); }); return o; }
  return x;
}
/* 对话框的字和表单在主题里声明：PDL_VIEWS['dlg.<kind>'] 的 title / help / text / ok / danger / focus / fields / doc / panes / foot / ack / sync / wide / layout / span / rows / noFieldFocus（大小和对话框块一样：wide 加宽，layout viewport 更高 / fill 占满，span full 整宽，rows 正文最多几行；渲染时都不超出页面），
   数据 = 视图的 VM + 打开时的参数（args）；有 blocks 时正文就是这个视图。打开时解析成完整的描述放进 S.dialog（确定、字段同步、分栏都照常走），
   声明里没写的项用打开时给的；确定之后做什么（on）仍由打开它的动作给 */
const DIALOG_KEYS = ['title', 'help', 'text', 'ok', 'danger', 'focus', 'fields', 'doc', 'panes', 'foot', 'ack', 'sync', 'wide', 'layout', 'span', 'rows', 'noFieldFocus'];
function dialogOf(d) {
  const v = d.kind && pdlLoc(PDL_VIEWS['dlg.' + d.kind]); if (!v) return d;
  const root = Object.assign({}, v.vm ? vmRead(v.vm) || {} : {}, d.args || {}), out = Object.assign({}, d);
  DIALOG_KEYS.forEach(function (k) { if (v[k] !== undefined) out[k] = pvDeep(v[k], root); });
  if (v.text && typeof v.text === 'object' && !v.text.t) out.text = { parts: v.text, data: root };   /* 正文写成片段：画的时候按片段画（数据里的字都转义） */
  if (v.blocks) out.body = v.vm ? { type: 'view', id: 'dlg.' + d.kind } : { type: 'view', id: 'dlg.' + d.kind, data: '$.args' };   /* 没有自己的 VM 的对话框视图：数据就是打开时的参数 */
  /* okAct / okArgs：确定就执行这个动作（打开时没给 on 的时候），返回值照 on 处理（false 留着、promise 等着）；
     打开时给了 on 而主题声明了 okArgs（默认名字这类）：确定时把解析好的 okArgs 交给 on */
  const okArgs = function () { const o = pvArgsObj(v.okArgs || {}, root, root); (out.fields || []).forEach(function (f) { if (f.arg) o[f.arg] = val(f.id); }); return o; }, given = d.on;   /* 字段写了 arg 的：确定时按这个名字带上它的值（字段每次打开都是新的） */
  if (v.okAct && !given) out.on = function () { return A[v.okAct](okArgs()); };
  else if (v.okArgs && given) out.on = function () { return given(okArgs()); };
  return out;
}
function overlays() {
  let o = popLayer();
  /* 各模块登记的浮层（待办、Skill / MCP 预览窗……），各自决定现在要不要出现 */
  Object.keys(OVERLAY_OVERRIDE).forEach(function (k) { o += OVERLAY_OVERRIDE[k](); });
  if (S.toast) o += ENGINE_PARTS.toast(S.toast, S.toastAct, { tone: S.toastTone });
  const u = UNDO.cur; if (u) o += ENGINE_PARTS.undo(u.text, (u.acts || []).concat([{ label: tc('common.undo'), act: 'undo' }]));
  return o;
}
/* ───────── 撤销─────────
   能撤回的动作（归档、移出对话组、取消固定、关标签、忽略、移到回收站、封存……）立即执行，再给一条带“撤销”的提示，留 --hold-undo；
   只有撤回不了的（永久删除、卸载、停掉正在跑的、重建索引……）才先确认。动作自己声明怎么撤回：用 undoable 包起来，返回 { text, undo }
   （undo 是撤回的函数；acts 可以再带别的文字操作，比如“查看”），引擎画提示、管保留时间。同一时间只有一条：新的接替旧的（旧的就此生效）。
   保留时间到了只把这条提示从页面上拿掉（局部），不整页重画 */
const UNDO = pdlTrack({ cur: null }, 'UNDO');   /* 现在这一条撤销提示：界面状态 */
let undoTimer = 0;
function undoShow(r) {
  UNDO.cur = { text: r.text, undo: r.undo, acts: r.acts || [] }; clearTimeout(undoTimer);
  undoTimer = setTimeout(function () { UNDO.cur = null; const t = document.querySelector('.toast[data-undo]'); if (t) t.remove(); }, ms('--hold-undo'));
  render(true);
}
function undoable(fn) { return function (d, el) { const r = fn(d, el); if (r && r.undo) undoShow(r); else if (r && r.text) toast(r.text); return r; }; }   /* 没有要撤回的（比如本来就是默认值）：只给一条轻提示 */
function undoDrop() { UNDO.cur = null; clearTimeout(undoTimer); }

/* ───────────── Render ───────────── */
const root = document.getElementById('app');
/* 提示：组件库里唯一的悬停提示。所有组件把提示文字写进 data-tip（不用原生 title）；
   悬停或键盘聚焦 --tip-delay（0.7s）后出现在目标下方（放不下就在上方），离开、按下、滚动、按键立刻消失 */
const TIP = { el: null, t: 0, at: null };
function tipHide() { clearTimeout(TIP.t); TIP.at = null; if (TIP.el) { TIP.el.classList.remove('on'); TIP.el.hidePopover(); } if (typeof ANCHORED !== 'undefined' && ANCHORED.tip) anchorTo('tip', null); }
/* 被截断的字（单行省略、多行截断）悬停看全文：哪里都一样，不靠组件逐个标。从指到的元素往上看几层，第一个字被截断的就是它。
   旁边有展开开关（aria-expanded，折叠的正文）的不算：看全文就是点开关 */
function tipClipped(el) {
  for (let i = 0; el && i < 4 && el !== document.body; i++, el = el.parentElement) {
    if (el.matches('[data-tip], button, a, input, textarea, select')) return null;
    const cs = getComputedStyle(el);
    if (cs.textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth + 1 || cs.webkitLineClamp !== 'none' && el.scrollHeight > el.clientHeight + 1) return el.parentElement.querySelector(':scope > [aria-expanded]') ? null : el;
  }
  return null;
}
function tipShow(el) {
  if (!el.isConnected || !(el.dataset.tip || tipClipped(el) === el)) return;
  if (!TIP.el) { TIP.el = document.createElement('div'); TIP.el.className = 'ui-tip'; TIP.el.setAttribute('role', 'tooltip'); TIP.el.setAttribute('popover', 'manual'); document.body.appendChild(TIP.el); }
  const t = TIP.el, g = el.closest('[data-tip-group]'); t.textContent = el.dataset.tip || el.innerText.trim();   /* 被截断的字：提示就是它自己的全文 */
  t.classList.toggle('side', !!g && g.dataset.tipGroup === 'inline');   /* 竖排的提示组（组件声明 data-tip-group="inline"）：提示放在侧边，不盖住同组的其他项 */
  t.style.setProperty('--u-anchor', anchorTo('tip', el, tipHide)); t.showPopover(); t.classList.add('on');   /* 位置由锚定决定：引用目标自己的锚点名，目标下方，放不下翻到上方（目标同时是别的浮层的锚点也不冲突） */
}
function tipArm(el) { if (el === TIP.at) return; const group = el && el.closest('[data-tip-group]'), continuous = group && TIP.at && group === TIP.at.closest('[data-tip-group]') && TIP.el && TIP.el.classList.contains('on'); if (continuous) { TIP.at = el; tipShow(el); return; } tipHide(); if (!el || !(el.dataset.tip || tipClipped(el) === el) || el.hasAttribute('data-hover') || S.editLayout) return;   /* 悬停会打开东西的元素不再出提示 */   /* 编辑布局时不出提示 */ TIP.at = el; TIP.t = setTimeout(function () { tipShow(el); }, ms('--tip-delay')); }
document.addEventListener('mouseover', function (e) { tipArm(e.target.closest ? e.target.closest('[data-tip]') || tipClipped(e.target) : null); });
document.addEventListener('mouseout', function (e) { if (!TIP.at) return; const group = TIP.at.closest('[data-tip-group]'); if (e.relatedTarget && (TIP.at.contains(e.relatedTarget) || group && group.contains(e.relatedTarget))) return; tipHide(); });
document.addEventListener('focusin', function (e) { const el = e.target.closest && e.target.closest('[data-tip]'); if (el && el.matches(':focus-visible')) tipArm(el); });
['mousedown', 'keydown', 'focusout'].forEach(function (k) { document.addEventListener(k, tipHide, true); });
document.addEventListener('scroll', tipHide, true);
/* 悬停打开（共用的悬停规则）：触发元素声明 data-hover="动作名"（参数和 data-act 一样从 data-* 来），指针停 --tip-delay 后执行这个动作，
   触发元素就是这次动作的来源（ACT_FROM，弹窗按它锚定、记主人）。关掉由弹窗自己声明的 leave 负责（frame.js）。编辑布局时不触发；触屏上点一下走 data-act */
const HOVER = { at: null, t: 0 };
function hoverArm(el) {
  if (el === HOVER.at) return; clearTimeout(HOVER.t); HOVER.at = el; if (!el || S.editLayout) return;
  HOVER.t = setTimeout(function () { const fn = actFn(el.dataset.hover); if (!fn || !el.isConnected || !el.matches(':hover')) return; ACT_FROM = el; try { fn(actionArgs(el), el); } finally { ACT_FROM = null; } }, ms('--tip-delay'));
}
document.addEventListener('mouseover', function (e) { hoverArm(e.target.closest ? e.target.closest('[data-hover]') : null); });
/* 渲染钩子：整页 HTML 写进去之前 / 之后要做的事，各模块登记。
   beforeRender：后登记的先跑；onRender：按登记顺序跑。 */
const RENDER_BEFORE = [], RENDER_AFTER = [];
/* 主题换了 / 主题文档改了之后要重新落到页面上的东西（配色值、字号与动态效果）：各模块登记自己的同步（pdl-doc 的 pdlThemeSync 调用） */
const PDL_THEME_SYNC = [];
function beforeRender(fn) { RENDER_BEFORE.unshift(fn); }
/* 一次渲染画完。读数据只有一条规则，在这个时机做：要读的集合 = 这次投影实际读到的数据来源（不显示的元素判断时也读，算在内）；和上一次比差异——
   新出现的拉一次（周期来源开始按间隔拉），离开的停拉、停收推送、保留最后一份，再出现的先画保留的再拉一次。拉 = 完整状态，推 = 增量；合并按 id 比差异，没变的保持原引用。
   动作打开的目标进了投影，按同一条规则读；没有目标的动作（导出等）是动作自己的请求，不算数据来源。
   不在挂载时全读，不为某个页面加读取清单、定时器或分支。引擎只给时机，不认识数据来源。
   条目附带的数据（每条消息自己的附加记录这类，一条一个请求）不在渲染时读：条目到了可见区附近才读（nearView，frame.js），离开就不再要；读回来同样按 id 合并推进来 */
function onRender(fn) { RENDER_AFTER.push(fn); }

/* 路径的来源（登记表）：文件 / 文件夹的改名、删除走同一套流程（ws-code.js 的 wcRename / wcDelete），数据怎么改由来源自己说——
   { count(p)：连同里面一共几项, text(n)：危险确认框的正文, rename(p, 新名字), remove(p) }。ws：工作区文件；fs：本机文件夹。上游实现分别在 ws-code.js、cafe.js。 */
const PATH_STORES = {};
/* ───────── 节点复用（一套）、局部更新、消息流的滚动 ─────────
   消息（流的直接子项）和孤岛（data-island）是同一种可复用节点：各自记下画出它时的 HTML（就是它的版本），按树键认。
   整页重画时，内容没变的节点换回原来那个 DOM 节点（身份、状态、动画都不变），只有变了的才换新的；嵌套的各自判断。
   流式输出用 streamPatch(mid)：只重画那一条消息，不走整页重画，所以输入框（节点、焦点、光标）完全不受影响。
   停在底部由组件库的 stick-end 负责。往上翻时，下面的滚动锚点保持阅读位置。 */
const NODE_HTML = new WeakMap();
const REUSE_SEL = '[data-island], [data-stream] > [data-mid]';
/* 树键（组件库，唯一一份）：节点的身份 = 它自己和所有带身份的祖先的键串起来。键是 id / data-island / 消息（流 + mid）/ data-id / data-k。
   节点复用（消息、孤岛）、节拍的“同一个位置”都按它认，不按位置、不按签名 */
function nodeId(n) {
  const d = n.dataset || {};
  if (d.island) return 'i:' + d.island;
  if (d.mid && n.parentElement && n.parentElement.hasAttribute('data-stream')) return 'm:' + n.parentElement.dataset.stream + '|' + d.mid;   /* 对话主流和回放剧场里可以是同一条消息，各认各的 */
  return n.id || d.id || d.k || '';
}
function treeKey(el) { const ks = []; for (let n = el; n && n !== document.body; n = n.parentElement) { const k = nodeId(n); if (k) ks.unshift(k); } return ks.join('/'); }
/* 节点的“版本”就是它的 HTML：相位（节拍、轮换起点）从不写进 HTML，由动画诞生时按时间原点对齐 */
function stripAnchorAttr(html) {
  return html.replace(/ data-aname="[^"]*"/g, '').replace(/ style="\s*--u-aname:[^;"]*;?\s*"/g, '').replace(/;\s*--u-aname:[^;"]*/g, '').replace(/--u-aname:[^;"]*;?\s*/g, '');
}
function streamVer(el) { return stripAnchorAttr(el.outerHTML); }   /* 锚点名（anchor.js）是插进页面后按身份写上的，不算内容 */
/* 本地更新之后（只改了某个节点里的属性 / 一小块）：把所在消息节点、各层孤岛记下的版本更新成现在的样子，
   下次整页重画时它们照样被复用（前提：本地更新出来的 HTML 和重画出来的一样） */
/* 组件在页面上写的测量结果（CSS 变量、data-foldable、按测量改的提示文字）不算内容：记版本前由各组件把副本还原成“刚画出来”的样子 */
const LOCAL_NORM = [];
function localVer(n) { const c = n.cloneNode(true); LOCAL_NORM.forEach(function (f) { f(c); }); return streamVer(c); }
function localSync(el) {
  for (let n = el; n && n !== document.body; n = n.parentElement) {
    if (n.matches && n.matches(REUSE_SEL)) NODE_HTML.set(n, localVer(n));
  }
}
/* 本地开合（组件库通用）：开关只改开合目标的 data-open 和开关的 aria-expanded；内容一直画着，收起时由样式藏起来。
   需要在开合时做事的组件（滚到底、量高度）在这里登记一次：onOpenToggle(选择器, 函数(el, open))——不在各个开关里各写一遍。
   改完记版本（localSync），下次整页重画时这条消息 / 孤岛照样复用 */
const OPEN_HOOKS = [];
function onOpenToggle(sel, fn) { OPEN_HOOKS.push([sel, fn]); }
function localOpen(box, open, tg) {
  box.setAttribute('data-open', String(open));
  if (tg) tg.setAttribute('aria-expanded', String(open));
  OPEN_HOOKS.forEach(function (x) { if (box.matches(x[0])) x[1](box, open); });
  localSync(box);
}
/* FLIP 移动：改动 DOM 顺序前后各量一次位置，让留下来的兄弟节点从旧位置平滑移到新位置（拖动排序时让出空位用） */
const FLIP_RUNS = new WeakMap();
function dragMotion() { return !motionOff() && !matchMedia('(prefers-reduced-motion: reduce)').matches; }
function flipMove(container, mutate, skip) {
  const kids = Array.from(container.children).filter(function (k) { return k !== skip; });
  const animate = dragMotion();
  const before = animate && kids.map(function (k) { return k.getBoundingClientRect(); });
  // 先量屏幕上的位置，再去除上次动画的偏移，量新的布局位置。
  kids.forEach(function (k) { FLIP_RUNS.get(k)?.cancel(); });
  mutate();
  if (!animate) return;
  kids.forEach(function (k, i) {
    const r = k.getBoundingClientRect(), dx = before[i].left - r.left, dy = before[i].top - r.top;
    if (dx || dy) FLIP_RUNS.set(k, k.animate([{ transform: 'translate(' + dx + 'px,' + dy + 'px)' }, { transform: 'none' }], { duration: ms('--dur-fast'), easing: 'ease-out' }));
  });
}
/* 原地过渡的节点：组件在节点上原地改了状态、过渡正在跑（开关的开 / 关），登记 reuseHold(el)；--dur-fast 之内的整页重画留住它：
   画之前把它原样挪到文档里的一边（moveBefore：节点不离开文档，过渡不断），原位置放一个副本。副本可能被原地更新，移除时才按树键 + 签名 + 第几个找新节点。
   里面的内容一样就换回原节点、属性按新画的补齐（状态以重画为准：和原地改的一样，过渡接着跑；
   不一样，就从当前位置过渡回去），里面的内容变了就用新画的 */
const REUSE_HOLD = [];
function holdSig(el) { return treeKey(el) + '|' + el.tagName + '.' + el.classList[0]; }
function holdKey(el, skip) {
  const sig = holdSig(el), same = Array.prototype.filter.call(document.querySelectorAll(el.tagName + '.' + el.classList[0]), function (x) { return x !== skip && holdSig(x) === sig; });
  return sig + '#' + same.indexOf(el);
}
function reuseHold(el) { if (!document.body.moveBefore || !ms('--dur-fast')) return; REUSE_HOLD.push({ el: el, key: holdKey(el), until: performance.now() + ms('--dur-fast') }); }   /* 不能原样挪动节点或减少动态效果时，照旧由重画画出终态 */
function holdPark() {
  const now = performance.now();
  for (let i = REUSE_HOLD.length - 1; i >= 0; i--) {
    const o = REUSE_HOLD[i]; o.ph = null;
    if (now > o.until || !o.el.isConnected || o.el.closest('.layer-covered')) { REUSE_HOLD.splice(i, 1); continue; }
    o.ph = o.el.cloneNode(true); o.el.parentNode.insertBefore(o.ph, o.el); document.body.moveBefore(o.el, null);
  }
}
function holdPlace() {
  REUSE_HOLD.forEach(function (o) {
    if (!o.ph) return; const ph = o.ph; o.ph = null;
    const nu = ph.isConnected ? ph : Array.prototype.find.call(document.querySelectorAll(o.el.tagName + '.' + o.el.classList[0]), function (x) { return x !== o.el && holdKey(x, o.el) === o.key; });
    if (!nu || nu.innerHTML !== o.el.innerHTML) { o.el.remove(); return; }
    syncAttrs(o.el, nu);
    getComputedStyle(nu).display; nu.parentNode.moveBefore(o.el, nu); nu.remove();   /* 目标处先有样式再挪进去（挪进还没算过样式的新子树时浏览器会丢掉正在跑的过渡） */
  });
  for (let i = REUSE_HOLD.length - 1; i >= 0; i--) if (!REUSE_HOLD[i].el.isConnected) REUSE_HOLD.splice(i, 1);
}
/* 画之前记下现有的可复用节点（按树键）；带 data-flip 的顺便记下位置 */
/* 被盖住 / 切走的层（.layer-covered）不是这次画的东西：它们由投影原样放回（navPlace），不参加复用，也不改它们记下的版本 */
function reuseNodes() { holdPark(); const out = {}; document.querySelectorAll(REUSE_SEL).forEach(function (el) { if (el.closest('.layer-covered')) return; out[treeKey(el)] = { el: el, r: el.hasAttribute('data-flip') ? el.getBoundingClientRect() : null }; }); return out; }
/* 画之后：版本相同的换回原节点。带 data-flip 的节点重画前后位置变了，从旧位置平滑移到新位置；新插进页面的节点没有“旧位置”，从不做过渡。
   到达动效：一条流里新出现的消息（这条流画之前就有、至少一条消息还在）加 arrive，放在那条消息节点上；整条流是新的（刚打开、换了对话）就不动。
   正在回复的那条用的是占位 id（typing），不算“还在”；占位出现时到达一次，正式消息接替它时不再到达 */
function reuseApply(old) {
  const msgOf = function (k) { const m = /(?:^|\/)m:([^|/]*)\|([^/]*)$/.exec(k); return m ? { stream: m[1], mid: m[2] } : null; };
  const els = Array.prototype.slice.call(document.querySelectorAll(REUSE_SEL)), keys = els.map(treeKey), had = {}, kept = [];
  keys.forEach(function (k) { const m = msgOf(k); if (m && m.mid !== 'typing' && old[k]) had[m.stream] = 1; });
  els.forEach(function (el, i) {
    if (!el.isConnected || NODE_HTML.has(el)) return;   /* 外层换回了原节点，里面这个新节点已经不在页面上；已经有版本的是投影放回的原节点（被盖住的、重新露出来的层），不是这次画的 */
    const k = keys[i], o = old[k], v = streamVer(el);
    if (o && o.el === el) return;   /* 局部重画：这个容器整个没换，节点就是上一次的那个，不用（也不能）自己换自己 */
    if (o && NODE_HTML.get(o.el) === v) { if (o.el.classList.contains('arrive')) o.el.classList.remove('arrive'); el.replaceWith(o.el); if (o.r) kept.push(o); return; }
    NODE_HTML.set(el, v);
    const m = msgOf(k); if (!o && m && had[m.stream] && (m.mid === 'typing' || !old[k.replace(/\|[^|/]*$/, '|typing')])) el.classList.add('arrive');   /* 占位出现时到达一次；正式消息接替占位不再到达 */
  });
  holdPlace();
  const dur = ms('--dur-med'); if (!dur) return;   /* 减少动态效果：不做位置过渡 */
  kept.forEach(function (o) {
    if (o.el.hidden) return;
    const r = o.el.getBoundingClientRect(), dx = o.r.left - r.left, dy = o.r.top - r.top;
    if ((dx || dy) && o.r.width && r.width) o.el.animate([{ translate: dx + 'px ' + dy + 'px' }, { translate: '0 0' }], { duration: dur, easing: 'ease-out' });
  });
}
/* 滚动区的锚点（唯一一份）：窗口是固定的，内容里有变化（一张卡片变长变短、插入、删除、流式输出、展开收起、图片读完）时，
   只有变了的那一块自己重画，其余的按窗口的锚点往能伸展的方向挪，不跳。锚点由窗口的状态决定（用户点的那一下例外，见 anchorPin）：
   · 贴底的区（stick-end）停在底部：锚点是底，内容增长或容器变矮时由同一写入者把 scrollTop 推回最底；普通的区停在顶上：锚点是顶，变化往下长；
   · 否则：锚点是窗口里第一张完整可见的单位（带身份的最外层节点：消息、行……）的上沿，它不动，变化都往它下面长；
     它被删掉了，就由紧挨着它的下一张接到它原来的位置；
   · 窗口里没有完整可见的单位（一张卡比一屏还高）：用第一张部分可见的单位保持阅读位置。
   用户（或 streamScrollTo / scrollToMessage）滚动后重新取锚点；尺寸变化和增删由一个观察器统一还原。滚动位置只有这一个写入者（浏览器的原生锚定关掉）。
   单位锚点量的是它在内容里的位置（取锚点时的视口偏移 y + 当时的 scrollTop）：滚动只改 scrollTop、不改内容位置，还原时只补内容自己的位移。
   iOS 的惯性滚动是异步的，scrollTop 先变、滚动事件晚一帧才到；这期间来的尺寸变化照样按内容位置还原，也不会把用户这一帧的滚动退回去 */
const KEYED_SEL = '[id], [data-island], [data-mid], [data-id], [data-k]';
const ANCHOR = new WeakMap();
/* 节点身份所在的那个属性（找同身份的节点时只按它原生查找，再比身份和所在的树） */
function keySel(n) { const d = n.dataset; return d.island ? '[data-island="' + CSS.escape(d.island) + '"]' : nodeId(n).indexOf('m:') === 0 ? '[data-mid="' + CSS.escape(d.mid) + '"]' : n.id ? '#' + CSS.escape(n.id) : d.id ? '[data-id="' + CSS.escape(d.id) + '"]' : '[data-k="' + CSS.escape(d.k) + '"]'; }
function keyedIn(sc, ref) { return Array.prototype.filter.call(sc.querySelectorAll(ref.sel), function (x) { return nodeId(x) === ref.id && treeKey(x) === ref.key; }); }
/* 从第一张完整可见的单位起取 max 张。找不到完整可见的就用视口内可见高度最大的那张部分可见单位。单位是带身份的最外层节点。 */
function anchorUnits(sc, r, max, accept = nodeId) {
  const out = [];
  let clipped, clippedVis = 0;
  (function walk(p) {
    for (let n = p.firstElementChild; n && out.length < max; n = n.nextElementSibling) {
      const q = n.getBoundingClientRect();
      if (n.matches(KEYED_SEL)) {
        if (accept(n) && q.height) {
          if (out.length || (q.top >= r.top - 0.5 && q.bottom <= r.bottom + 0.5)) out.push(n);
          else if (q.bottom > r.top && q.top < r.bottom) {
            const vis = Math.min(q.bottom, r.bottom) - Math.max(q.top, r.top);
            if (!clipped || vis > clippedVis) { clipped = n; clippedVis = vis; }
          }
        }
        continue;
      }
      if (out.length || !q.height || (q.bottom > r.top && q.top < r.bottom)) walk(n);
    }
  })(sc);
  return out.length || !clipped ? out : [clipped];
}
function anchorRef(sc, n) { const ref = { el: n, id: nodeId(n), key: treeKey(n), sel: keySel(n) }; ref.i = keyedIn(sc, ref).indexOf(n); return ref; }
function scrollMax(sc) { return Math.max(0, (sc.scrollHeight || 0) - (sc.clientHeight || 0)); }
function scrollAtBottom(sc) { return scrollMax(sc) - sc.scrollTop <= 1.5; }
function anchorTake(sc) {
  const st = sc.scrollTop;
  if (sc.classList.contains('stick-end') && scrollAtBottom(sc)) return { bottom: true, st: st };
  if (!sc.classList.contains('stick-end') && st <= 1) return { top: true, st: st };   /* 普通的区停在顶上：锚点是顶，变化往下长 */
  const r = sc.getBoundingClientRect(), units = anchorUnits(sc, r, 3, sc.id === 'stream' ? streamRowId : nodeId);
  if (!units.length) return { window: true, st: st };
  return { st: st, y: units[0].getBoundingClientRect().top - r.top, refs: units.map(function (n) { return anchorRef(sc, n); }) };
}
/* 节点还在（只是挪了）就是它；被换成了新节点再按身份找 */
function anchorFind(sc, ref) { return ref.el.isConnected && sc.contains(ref.el) ? ref.el : keyedIn(sc, ref)[ref.i] || null; }
function anchorMeasure(sc, a) {
  if (!a || !sc.isConnected) return null;
  if (a.bottom) {
    const top = anchorNow(sc), target = scrollMax(sc);
    return { scroll: sc, anchor: a, top: top, delta: target - top };
  }
  if (!a.refs) return null;
  for (let i = 0; i < a.refs.length; i++) {
    const ref = a.refs[i], n = anchorFind(sc, ref), r = n?.getBoundingClientRect();
    if (!r?.height) continue;
    const d = r.top - sc.getBoundingClientRect().top - (ref.y ?? a.y) + (sc.scrollTop - a.st);   /* 内容位置的变化：视口偏移的变化减去期间滚过的距离 */
    ref.el = n;
    if (i) a.refs = a.refs.slice(i);
    return { scroll: sc, anchor: a, top: anchorNow(sc), delta: d };   /* 从现在的位置补：引擎刚写下、还没落地的位置算现在的 */
  }
  return null;
}
/* 引擎自己写下的滚动位置（每个滚动区一串，按写入顺序，连同写之前的位置）：滚动事件报回的是其中一个就是引擎自己的，不当成用户的滚动。
   触屏滚动时（iOS）滚动在另一个进程里：脚本写下的位置要等这一轮排版画完才交过去，落地后再被报回来，按写入的先后到；交过去之前那边还在惯性滚，
   照样报它自己的位置（接着写之前的位置往下走），盖掉脚本刚写的值。读完一页更早的消息要连着补几次（一批、再一批），中间隔着排版的长任务：
   把这些晚到的报告当成现在的位置，下一次补偿就从错的位置算起，一下跳掉一页。所以触屏滚动时：
   · 最新那次还没落地，读到紧挨着写之前的位置（在这次写入挪动距离的四分之一以内）= 落地之前的报告：现在的位置按最新写下的算（anchorNow），滚动事件里放回去；
   · 报回更早的某次（迟到的回声）：放回最新的。
   报回最新的那次 = 都落地了（更早的回声已经到过）；都不是 = 用户的滚动。滚轮、键盘、拖滚动条时浏览器报的都是在写下的位置上接着滚，
   这两条不用（一格滚轮常和一次补偿差不多大，会把用户这一格退回去）。等不到回声的（浏览器不报、用户接着滚了）过几次滚动事件就作废 */
const ANCHOR_SELF = new WeakMap();
let ANCHOR_TOUCH = false;   /* 最近一次滚动输入是触摸 */
document.addEventListener('pointerdown', function (e) { ANCHOR_TOUCH = e.pointerType === 'touch'; }, { capture: true, passive: true });
['wheel', 'keydown'].forEach(function (type) { document.addEventListener(type, function () { ANCHOR_TOUCH = false; }, { capture: true, passive: true }); });
function anchorWrote(sc, from) {
  const own = ANCHOR_SELF.get(sc) || [];
  own.push({ st: sc.scrollTop, from: from, left: 3 });
  ANCHOR_SELF.set(sc, own);
}
function anchorPending(sc) {   /* 触屏滚动时，现在读到的是某次还没落地的写入之前的报告：返回最新写下的那次 */
  const own = ANCHOR_TOUCH && ANCHOR_SELF.get(sc), st = sc.scrollTop;
  return own && own.some(function (w) { return w.from != null && Math.abs(st - w.from) * 4 < Math.abs(w.st - w.from); }) ? own[own.length - 1] : null;
}
function anchorNow(sc) { const w = anchorPending(sc); return w ? w.st : sc.scrollTop; }
function anchorEcho(sc) {
  const own = ANCHOR_SELF.get(sc); if (!own) return false;
  const st = sc.scrollTop, last = own[own.length - 1];
  let i = own.length; while (i-- && Math.abs(st - own[i].st) > 1);   /* 报回的是第几次（同一个位置写过几次的，认最后一次） */
  if (i === own.length - 1) { last.from = null; if (own.length > 1) ANCHOR_SELF.set(sc, [last]); return true; }
  if (ANCHOR_TOUCH && i >= 0) own.slice(0, i + 1).forEach(function (w) { w.from = null; });   /* 这次和更早的都落地了 */
  else if (anchorPending(sc)) { if (!--last.left) own.forEach(function (w) { w.from = null; }); }
  else {
    const rest = own.filter(function (w) { return --w.left > 0; });
    if (rest.length) ANCHOR_SELF.set(sc, rest); else ANCHOR_SELF.delete(sc);
    return false;
  }
  sc.scrollTop = last.st;
  return true;
}
function anchorCommit(plans) {
  plans.forEach(function (p) { if (Math.abs(p.top + p.delta - p.scroll.scrollTop) >= 0.5) p.scroll.scrollTop = p.top + p.delta; });
  plans.forEach(function (p) {
    const a = p.anchor, st = p.scroll.scrollTop, moved = a.st - p.top;
    if (a.refs) {
      if (moved) {   /* 取锚点之后、还没取到的那段滚动：视口偏移换算到现在的 scrollTop 上，内容位置不变 */
        if (a.y != null) a.y += moved;
        a.refs.forEach(function (ref) { if (ref.y != null) ref.y += moved; });
      }
      a.slack = p.top + p.delta - st;   /* 滚到头没能补上的那一截：之后的尺寸变化接着补，滚动事件里不追 */
    }
    a.st = st;
    if (st !== p.top) anchorWrote(p.scroll, p.top);
  });
}
function anchorApply(sc, a) {
  const plan = anchorMeasure(sc, a);
  if (!plan) return false;
  anchorCommit([plan]);
  return true;
}
/* 内容变了（进树、尺寸变化：引擎唯一的进树通知 treeMatch 交过来）：按变化前取的锚点还原。
   一次布局的多个尺寸通知沿用同一个锚点；滚动之后才换到另一个单位。
   底和顶是按滚动位置定的锚点：取锚点之后滚动位置被改过（用户的惯性滚动、脚本滚动还没来得及取），那是新的位置，不按旧锚点挪，重新取；
   单位锚点量的是内容位置，期间的滚动不影响它，照样还原 */
function anchorKeepAll(scrolls, previous = function (sc) {
  const a = ANCHOR.get(sc);
  return a && (a.refs || anchorNow(sc) === a.st) ? a : undefined;
}) {
  const plans = [];
  scrolls.forEach(function (sc) {
    if (!sc || !sc.isConnected || (JUMP_WAIT && JUMP_WAIT.stream === sc)) return;
    const old = previous(sc), plan = anchorMeasure(sc, old);
    if (plan) plans.push(plan);
    ANCHOR.set(sc, plan ? old : anchorTake(sc));
  });
  anchorCommit(plans);
}
function anchorKeep(sc) { anchorKeepAll([sc]); }
/* 主动回到顶部的滚动区（翻页、筛选变化）：清掉滞留回声并重置顶部锚点，保留外页和其他滚动区 */
const SCROLL_RESET = new Set();
function scrollResetTop(el) {
  if (!el || !el.isConnected) return;
  const from = el.scrollTop;
  ANCHOR_SELF.delete(el);
  if (from) { el.scrollTop = 0; anchorWrote(el, from); }
  ANCHOR.set(el, { top: true, st: 0 });
  SCROLL_RESET.add(el);
}
/* 本帧渲染中由自管列表在重排前改写的锚点（如旧楼插队时松开 stick-end 或切到主视口楼层）：避免 renderAll 用重绘前快照覆盖它 */
const ANCHOR_OVERRIDDEN = new Set();
function anchorOverride(sc, a) {
  if (!sc || !sc.isConnected || !a) return;
  ANCHOR.set(sc, a);
  ANCHOR_OVERRIDDEN.add(sc);
}
/* stick-end 首次挂载即落在底部并建立底部锚点；容器自身尺寸变化（如输入框变高）时沿同一锚点还原。 */
function stickEndSync(els) {
  const keep = [];
  els.forEach(function (sc) {
    if (!sc || !sc.isConnected || (JUMP_WAIT && JUMP_WAIT.stream === sc)) return;
    if (!ANCHOR.has(sc)) {
      const target = scrollMax(sc);
      if (target > 0 && sc.scrollTop !== target) {
        const from = sc.scrollTop;
        sc.scrollTop = target;
        anchorWrote(sc, from);
      }
      ANCHOR.set(sc, { bottom: true, st: sc.scrollTop });
      return;
    }
    keep.push(sc);
  });
  if (keep.length) anchorKeepAll(keep);
}
/* 用户点了一个东西（展开、打开、收起……）就是用户在操作这个区：和用户滚动一样，贴底的区不再跟着往下走，被点的节点是锚点——它不动，变化往它下面长。
   锚点是它所在滚动区里它和它带身份的祖先（它没了就由祖先接着）；用户再滚动时重新按窗口取（滚回底部就又跟着往下） */
/* 跟在 n 后面、看得见的第一个带身份的单位 */
function anchorNextUnit(sc, n) {
  for (let x = n.nextElementSibling; x; x = x.nextElementSibling) {
    const unit = x.matches(KEYED_SEL) ? x : x.querySelector(KEYED_SEL);
    if (unit && sc.contains(unit) && nodeId(unit) && unit.getBoundingClientRect().height) return unit;
  }
  return null;
}
/* 控件声明 data-anchor="next"（往上展开更早的内容，如「省略 N 条」）：锚点是紧跟在它所在单位后面的那个单位，新内容在上方长出来，
   用户正看着的东西不动，要看就自己往上滚 */
function anchorPin(el) {
  const after = el.closest('[data-anchor]')?.dataset.anchor === 'next';
  for (let sc = el.closest('.scroll'); sc; sc = sc.parentElement && sc.parentElement.closest('.scroll')) {
    const refs = []; for (let n = el.closest(KEYED_SEL); n && sc.contains(n) && n !== sc; n = n.parentElement && n.parentElement.closest(KEYED_SEL)) {
      if (!nodeId(n)) continue;
      const next = after && !refs.length ? anchorNextUnit(sc, n) : null;
      if (next) refs.push(anchorRef(sc, next));
      refs.push(anchorRef(sc, n));
    }
    if (!refs.length) continue;
    const r = sc.getBoundingClientRect();
    refs.forEach(function (ref) { ref.y = ref.el.getBoundingClientRect().top - r.top; });
    ANCHOR.set(sc, { st: sc.scrollTop, y: refs[0].y, refs: refs });
  }
}
/* 滚动后立刻重新取锚点；引擎自己为了还原而改的那一下不算。取之前先按旧锚点还原内容自己的位移：
   排版变化和滚动事件谁先到因浏览器而异（WebKit 的滚动事件常常排在尺寸通知前面），没还原的位移不能当成新的阅读位置收下 */
function anchorScrolled(sc) {
  if (JUMP_WAIT && JUMP_WAIT.stream === sc) return;
  if (anchorEcho(sc)) return;
  const a = ANCHOR.get(sc), plan = a && a.refs && anchorMeasure(sc, a);
  if (plan) { plan.delta -= a.slack || 0; anchorCommit([plan]); }
  ANCHOR.set(sc, anchorTake(sc));
}
document.addEventListener('scroll', function (e) { const sc = e.target; if (sc.classList && sc.classList.contains('scroll')) anchorScrolled(sc); }, true);
/* 把消息流放到某个位置（null = 到底）：到最新、从查找返回、返回原处都走这里，和 scrollToMessage 一起是唯一主动改 #stream 位置的地方；之后的锚点由上面的规则重新取。
   消息流是 stick-end：正向坐标 scrollTop ∈ [0, max]，scrollMax(s) 就是底 */
function streamRoot() { return document.querySelector('#stream:not(:is([hidden], [inert], .layer-covered) *)'); }
function streamMessage(s, mid) {
  const key = CSS.escape(mid);
  return s.querySelector('[data-stream] > :is([data-mid="' + key + '"], [data-run="' + key + '"])');
}
function streamRowId(el) {
  const mid = el.dataset.run || el.dataset.mid;
  return el.parentElement?.hasAttribute('data-stream') && /^msg_[\w-]+$/.test(mid) ? mid : '';
}
function streamReadingPosition(s) {
  /* 离开页面时浏览器可能已把正文收回占位高度，保存滚动时记下的锚点。 */
  const a = ANCHOR.get(s) || anchorTake(s);
  if (a.bottom) return null;
  for (const ref of a.refs || []) {
    const mid = streamRowId(ref.el);
    if (mid) return { mid: mid, off: ref.y ?? a.y };
  }
}
/* 先让目标按实际高度排版，结束进场位移后再量它的坐标。 */
function streamPrepareTarget(el) {
  el.classList.remove('arrive');
  if (el.dataset?.measure == null) el.setAttribute('data-scroll-target', '');
}
function streamAnchorAt(s, el, y, restore) {
  const from = s.scrollTop, a = { st: from, y: y, refs: [anchorRef(s, el)] };
  anchorApply(s, a);
  if (restore) el.removeAttribute('data-scroll-target');
  // scrollIntoView also queues a scroll event when the target was already centered before the correction.
  a.st = s.scrollTop;
  anchorWrote(s, from);
  // A jumped or restored target may be clamped at the end while surrounding rows still have placeholder heights.
  // Always keep the requested row as the anchor rather than degrading stick-end to { bottom: true }.
  ANCHOR.set(s, a);
}
function streamScrollTo(top) {
  /* top：数字 = scrollTop；null = 到底；{ mid, off } = 让这条消息离视口顶 off */
  const s = streamRoot(); if (!s) return;
  const el = top && typeof top === 'object' ? streamMessage(s, top.mid) : null;
  if (el) {
    streamPrepareTarget(el);
    streamAnchorAt(s, el, top.off, true);
    return;
  }
  const atEnd = top == null && s.classList.contains('stick-end'), from = s.scrollTop;
  s.scrollTop = atEnd ? scrollMax(s) : top == null ? 0 : typeof top === 'object' ? top.top : top;
  anchorWrote(s, from);
  ANCHOR.set(s, atEnd ? { bottom: true, st: s.scrollTop } : anchorTake(s));
}
/* 跳到某条消息（跳到原文、点引用、补充消息的跳到原文、跨对话落点、查找命中……都走这一个）：
   附近的目标用浏览器原生的平滑滚动，远处直接落点，避免沿路排版。停下来之后（scrollend）才回调，强调从这时开始；
   目标还没加载（更早的消息）时先加载再滚。仍然是消息流唯一的滚动所有者：只有这里和 streamScrollTo 改 #stream 的位置 */
const STREAM_OLDER = { load: null };   /* 对话区登记“加载更早的消息”（返回 false 表示已经没有更早的了） */
/* 落点强调：跳转 / 定位停下来之后，目标闪一下（--dur-emph）。节点上直接加类；期间重画时组件按 landed(key) 照样画上，到时清掉 */
const LANDED = {};
function landed(key) { return !!LANDED[key]; }
function land(el, key, cls) {
  Object.keys(LANDED).forEach(function (k) {
    if (LANDED[k].cls !== cls) return;
    clearTimeout(LANDED[k].t);
    delete LANDED[k];
  });
  document.querySelectorAll('.' + cls).forEach(function (x) {
    x.classList.remove(cls);
    if (x !== el) localSync(x);
  });
  void el.offsetWidth;
  el.classList.add(cls);
  localSync(el);
  const entry = { cls: cls, t: 0 };
  entry.t = setTimeout(function () {
    if (LANDED[key] !== entry) return;
    delete LANDED[key];
    document.querySelectorAll('.' + cls).forEach(function (x) {
      x.classList.remove(cls);
      localSync(x);
    });
  }, ms('--dur-emph'));
  LANDED[key] = entry;
}
/* 定位一个节点：滚进视口，落点强调（行用 emph-ring）。app 只给属性名和值（data-<attr>="<value>"），不碰页面；at = 'center'（默认）| 'start'，ring: false 只滚不闪 */
function locateNode(attr, value, o) {
  o = o || {};
  const el = document.querySelector('[data-' + attr + '="' + CSS.escape(String(value)) + '"]:not(.layer-covered *, [inert] *)');
  if (!el) return false;
  el.scrollIntoView({ block: o.at || 'center' });
  if (o.ring !== false) land(el, attr + ':' + value, 'emph-ring');
  return true;
}
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
function isScrollKey(e) {
  return SCROLL_KEYS.has(e.key) && !e.target?.closest?.('input, textarea, select, [contenteditable]');
}
let JUMP_WAIT = null;   /* 正在滚向的那次跳转：重画后看一眼流 / 目标还在不在 */
function cancelMessageScroll() {
  const wait = JUMP_WAIT;
  JUMP_WAIT = null;
  if (wait) wait.drop();
}
function scrollToMessage(mid, done, tries, opts) {
  cancelMessageScroll();
  const s = streamRoot(); done = done || function () {};
  if (s && ENGINE_PARTS.unitsAll && ENGINE_PARTS.unitsAll()) { scrollToMessage(mid, done, tries, opts); return; }   /* 长列表还有未画出的早期消息时先全画齐，避免滚动途中补画把视口顶偏 */
  /* 只认消息节点（流的直接子项）：按钮、引用这类也带 data-mid，不能当成落点；正在输出的那条用 data-run 标它的消息号 */
  const el = s && streamMessage(s, mid);
  if (!el) { if (opts?.off == null && (tries || 0) < 3 && STREAM_OLDER.load && STREAM_OLDER.load(function () { scrollToMessage(mid, done, (tries || 0) + 1, opts); }) !== false) return; done(false); return; }
  if (opts?.off != null) { streamScrollTo({ mid: mid, off: opts.off }); done(true, el); return; }
  streamPrepareTarget(el);
  const listener = new AbortController();
  let idle = 0, cap = 0, frame = 0, ro = null, lastTop = s.scrollTop;
  const stop = function () {
    clearTimeout(idle); clearTimeout(cap);
    if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
    frame = 0;
    if (ro) { ro.disconnect(); ro = null; }
    listener.abort();
    JUMP_WAIT = null;
    el.removeAttribute('data-scroll-target');
  };
  const centerOffset = function (sr, r) {
    const m = getComputedStyle(el);
    return (sr.height - r.height + parseFloat(m.scrollMarginTop) - parseFloat(m.scrollMarginBottom)) / 2;
  };
  const anchorTarget = function () {
    streamAnchorAt(s, el, centerOffset(s.getBoundingClientRect(), el.getBoundingClientRect()));
  };
  const fin = function () {
    anchorTarget();
    stop(); land(el, mid, 'emph'); done(true, el);
  };
  /* 滚动途中整页重画换掉了消息流（或目标节点）：旧节点上的 scrollend 不会再来，按 mid 重新找一次再滚 */
  const again = function () { stop(); scrollToMessage(mid, done, tries, opts); };
  /* 已经在位（或滚不动）时不会有 scrollend：读一下目标和当前的差（只读，不用来定位）。
     之前的滚动留下的 scrollend 可能晚一拍才到：到了还没在位、也还滚得动，就接着等下一个 */
  /* 居中算的是连同滚动外边距（scroll-margin）的那一块：浏览器就是这样居中的，不算的话带外边距的消息永远差几像素“不在位” */
  const away = function () { const sr = s.getBoundingClientRect(), r = el.getBoundingClientRect(), d = r.top - sr.top - centerOffset(sr, r), room = d > 0 ? Math.max(0, scrollMax(s) - s.scrollTop) : Math.max(0, s.scrollTop);   /* 正向坐标：往下（朝底）还能滚 max - scrollTop，往上还能滚到 0 */ return Math.abs(d) >= 2 && room >= 2; };
  const watchUser = function (haltSmooth) {
    const yieldToUser = function (e) {
      if (e.type === 'keydown' && !isScrollKey(e)) return;
      stop();
      ANCHOR_SELF.delete(s);
      if (s.isConnected) {
        if (haltSmooth) s.scrollTo?.({ top: s.scrollTop, behavior: 'instant' });
        ANCHOR.set(s, anchorTake(s));
      }
      done(true, el);
    };
    ['wheel', 'touchstart', 'pointerdown'].forEach(function (type) {
      s.addEventListener?.(type, yieldToUser, { capture: true, passive: true, signal: listener.signal });
    });
    document.addEventListener('keydown', yieldToUser, { capture: true, passive: true, signal: listener.signal });
  };
  const frameRect = s.getBoundingClientRect(), targetRect = el.getBoundingClientRect();
  const distant = targetRect.bottom < frameRect.top - frameRect.height || targetRect.top > frameRect.bottom + frameRect.height;
  if (!opts?.instant && !distant && !away()) {
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    fin();
    return;
  }
  if (opts?.instant || distant || motionOff()) {
    const align = function () {
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      anchorTarget();
    };
    align();
    const settle = function () {
      if (!s.isConnected || !el.isConnected) { again(); return; }
      if (away()) align();
      fin();
    };
    const armSettle = function () {
      clearTimeout(idle);
      idle = setTimeout(settle, 180);
    };
    let rafLeft = 3;
    const scheduleFrame = function () {
      if (frame || typeof requestAnimationFrame !== 'function') return;
      frame = requestAnimationFrame(function () {
        frame = 0;
        if (!JUMP_WAIT || JUMP_WAIT.stream !== s) return;
        if (!s.isConnected || !el.isConnected) { again(); return; }
        if (away()) {
          align();
          armSettle();
          rafLeft = 2;
          scheduleFrame();
        } else if (--rafLeft > 0) {
          scheduleFrame();
        }
      });
    };
    const check = function () {
      if (!s.isConnected || !el.isConnected) { again(); return; }
      if (away()) {
        align();
        armSettle();
        scheduleFrame();
      }
    };
    JUMP_WAIT = { stream: s, check: check, drop: function () { stop(); } };
    watchUser(false);
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(function () {
        if (!JUMP_WAIT || JUMP_WAIT.stream !== s) return;
        check();
      });
      ro.observe(s);
      if (s.firstElementChild) ro.observe(s.firstElementChild);
      ro.observe(el);
    }
    cap = setTimeout(settle, 700);
    armSettle();
    scheduleFrame();
    return;
  }
  const armIdle = function () {
    clearTimeout(idle);
    idle = setTimeout(function () {
      if (!s.isConnected || !el.isConnected) { again(); return; }
      if (away()) el.scrollIntoView({ block: 'center', behavior: 'instant' });
      fin();
    }, 250);
  };
  JUMP_WAIT = { stream: s, check: function () { if (!s.isConnected || !el.isConnected) again(); }, drop: function () {
    stop();
    if (s.isConnected) s.scrollTo?.({ top: s.scrollTop, behavior: 'instant' });
  } };
  watchUser(true);
  s.addEventListener('scroll', function () { armIdle(); }, { passive: true, signal: listener.signal });
  /* 在文档上（捕获）等 scrollend：流被换掉时也收得到 */
  const wait = function () { document.addEventListener('scrollend', function (e) {
    if (!s.isConnected || !el.isConnected) { again(); return; }
    if (e.target !== s) { wait(); return; }
    if (away() && Math.abs(s.scrollTop - lastTop) >= 2) { lastTop = s.scrollTop; wait(); armIdle(); el.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
    else { if (away()) el.scrollIntoView({ block: 'center', behavior: 'instant' }); fin(); } }, { once: true, capture: true, signal: listener.signal }); };
  wait();
  armIdle();
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
}
function jumpCheck() { if (JUMP_WAIT) JUMP_WAIT.check(); }
onRender(jumpCheck);
/* 触发元素：点击分发（见下面的 click 分发）在执行动作时记在 ACT_FROM，动作结束就清掉——不另外监听点击。投影引擎（proj.js）从它推出容器链 */
let ACT_FROM = null;
let ACT_CLICK_AT = null;
/* 用户最后点的是哪一个（锚点名）：菜单里的一项算打开这个菜单的那个按钮。打开对话框的动作常常先读一份数据再开（中间 ACT_FROM 已经清掉），对话框按它认触发者 */
let ACT_TRIGGER = null;
function actTrigger(el) { const pop = el.closest('[data-pop]'), a = pop && ANCHORED[pop.dataset.pop]; return a ? a.name : anchorOf(el); }
/* 路由是不是空间的页面（入口打开的页、空间的主页 / 对话页 / 列出的路由）；不是的就是详情（入口声明的 also：成员详情、作品、插件详情……）。
   页面换的是页面容器（从外面切换，没有返回）；详情是“打开内容”，开到默认层级（身体），盖住了触发处就有返回 */
function navIsPage(r) {
  if (ENGINE_PARTS.pluginRoute?.(r)) return true;
  if (pdlEntryIds().some(function (k) { return (pdlEntry(k).open || {}).page === r; })) return true;
  if (Object.keys(PDL_SPACES).some(function (k) { const s = PDL_SPACES[k]; return s.home === r || (s.routes || []).indexOf(r) >= 0 || (s.prefix && r.indexOf(s.prefix) === 0); })) return true;
  return false;
}
/* 地址栏保存页面容器的底层路由及参数（底层是 keep 的页面、上面盖着一页时是那一页）；临时叠加内容不覆盖可恢复的地址。盖在上面、自己声明了路由的帧（从地址打开的那一层）例外，地址是它 */
function navHash() { const fc = navCovers().find(function (c) { const l = navStack(c)[0]; return l && String(l.f).indexOf('node:') === 0 && navRouteOf(l); }), st = navStack(fc || ctPages()), base = st[navKeptLayer(st[0].f) && st[1] ? 1 : 0], r = navRouteOf(base), p = base.a.p; const item = ENGINE_PARTS.pluginRoute?.(r)?.item || PDL_PAGES[r]?.routeItem; try { history.replaceState(null, '', '#' + (ENGINE_PARTS.addressOf(r) ?? (p != null ? r + (item ? '/' + encodeURIComponent(p) : '-' + p) : r))); } catch (e) { /* 某些环境不允许改地址 */ } }
/* 去一个路由（页面或详情，见 navIsPage）：
   - 触发处在投影的某一层里、去的是详情 → 打开（proj.js 的 navOpen：默认层级，盖住了触发处就压栈、有返回）；分栏的列表里选一项 → 分栏声明的 data-into（并排时换掉详情，不压栈；收起时压栈）；
   - 程序里去一个详情（没有触发元素）→ 换掉焦点那一层；
   - 去一个页面 → 切换页面容器（盖着它的层都离开） */
function go(to, o) {
  let route = to, param = null;
  const m = !PAGES[to] && /^([a-zA-Z]+)-(.+)$/.exec(to);   /* 详情页：页名-参数 */
  if (m && PAGES[m[1]]) { route = m[1]; param = m[2]; }
  /* 帧的路由：地址写得出来（navRouteOf），也要读得回去——打开那个帧，地址里的参数交给它 */
  const fk = !PAGES[route] && Object.keys(PDL_VIEWS).find(function (k) { const r = PDL_VIEWS[k].route; return r && !PAGES[r] && (to === r || to.indexOf(r + '-') === 0); });
  if (fk) { const fr = PDL_VIEWS[fk], f = pdlNodeOpen(fk); navReset(); navReplace(f.target || ctPages(), 'node:' + fk, to === fr.route ? {} : { p: to.slice(fr.route.length + 1) }); navAfter(); return; }   /* 开到哪：打开它的入口（引用）说了算 */   /* 从地址进来就是这一层本身（换掉，不压栈） */
  const args = param != null ? { p: param } : {}, decl = pdlPageDecl(route);
  if (decl) { const d = pdlOpenOf(decl); if (d && d.target && d.target !== ctPages()) { pdlOpenNode(Object.assign({}, d, { args: Object.assign({}, d.args, args), address: o && o.address, after: o && o.after }), ACT_FROM, decl); return; } }   /* 程序里的打开也是引用：真声明开在别处时照它开 */
  pagesOpen(route, args, ACT_FROM, o);
}
/* 完整页面地址切换空间和主区。局部打开仍按声明和触发位置决定去处，o.exit 声明覆盖在原处的关闭方式。 */
function pagesOpen(route, a, t, o) {
  return span('route.change', { route: route }, () => openPageRoute(route, a, t, o));
}
function openPageRoute(route, a, t, o) {
  o = o || {}; let param = a.p != null ? a.p : null;
  if (!PAGES[route]) { route = startRoute(); param = null; a = {}; }
  const sp0 = PDL_SPACES[routeSpace(route)] || {};
  if (sp0.prefix && route.indexOf(sp0.prefix) === 0 && !plugOn(route.slice(sp0.prefix.length))) route = PDL_SPACES[Object.keys(PDL_SPACES).find(function (k) { return PDL_SPACES[k].fallback; })].home;   /* 插件页面：插件没开就回到兜底空间的主页 */
  const page = navIsPage(route), address = o.address && (page || PDL_PAGES[route]?.backTo), c = ctPages();
  const rs = routeSpace(route), currentSpace = space();
  const sp = rs !== currentSpace && (address || (page && (PDL_SPACES[rs].own || PDL_SPACES[currentSpace].own || PDL_SPACES[rs].threadView === route))) ? rs : null;
  const cur = navRouteLayer(), to = param != null ? route + '-' + param : route;
  const after = function () {
    const anchor = ROUTE_ANCHOR[to] && document.getElementById(ROUTE_ANCHOR[to]);   /* 有些路由是一页里的某一节（比如 通知 → 系统配置的通知小节）：滚到那一节 */
    if (anchor) anchor.scrollIntoView({ block: 'start', behavior: 'instant' });
    if (o.after) o.after();
  };
  if (o.exit) { navOpen({ f: route, a: a, into: o.into, exit: o.exit, after: after }, t); return; }
  if (!sp && (!address || cur === navStack(c)[0]) && navRouteOf(cur) === route && (cur.a.p == null ? null : String(cur.a.p)) === (param == null ? null : String(param))) {   /* 已经在这儿：重画，回到顶（keep 表示同路由切内容，保留局部更新与滚动） */
    navReset(); navHash(); render(!!o.keep); if (!o.keep) document.querySelectorAll('.main, .main-col').forEach(function (el) { el.scrollTop = 0; }); after(); return;
  }
  if (address) { navSwitchC(c, route, a, { address: true, space: sp, after: after }); return; }
  navReset();
  const tc0 = trigChain(t);
  if (o.replace) {
    const target = tc0.lc || navFocusC();
    navLeave(navIdsFrom(target, navDepth(target) - 1).concat(navCoveringIds(target)), function () {
      navUncover(target);
      navReplace(target, route, a);
      navAfter();
      after();
    });
    return;
  }
  const pane = t && t.closest && tc0.lc && t.closest('[data-ct="pane-l"]'), split = pane && pane.closest('[data-ct="split"]');
  if (split) { if (split.dataset.into === 'split') navOpen({ f: route, a: a, into: '.' }, t); else { navReplace(tc0.lc, route, a); navAfter(); } after(); return; }
  if (tc0.lc && !page) { navOpen({ f: route, a: a }, t); after(); return; }
  if (!t && !page) { navReplace(navFocusC(), route, a); navAfter(); after(); return; }
  if (tc0.lc && page && tc0.chain.indexOf(ctParent(c)) >= 0) { navOpen({ f: route, a: a, push: true }, t); after(); return; }
  navSwitchC(c, route, a, { space: sp, after: after, force: !t && !o.ask });   /* 程序里的跳转不问；动作（导航）总要过离开检查 */
}
const ROUTE_ANCHOR = {};
/* 时长 token（毫秒）：组件和交互里用到的等待都从 CSS 的时长 token 读，不在脚本里写数字 */
const MS_CACHE = {};
function ms(name) { if (MS_CACHE[name] == null) { const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim(); if (!v) return 0;   /* 样式表在脚本之前加载（脚本等样式表），这里总能读到 */ MS_CACHE[name] = (parseFloat(v) || 0) * (/ms$/.test(v) ? 1 : 1000); } return MS_CACHE[name]; }
let toastTimer = null;
/* 提示条；act 可选：一个文字操作（比如转发后的“查看”） */
/* 复制：唯一的一处。真的写进剪贴板（不可用时静默），不弹提示：点的那个图标原地变成勾，--hold-copied 后变回（菜单里的复制项随菜单关掉，闪的是打开菜单的 ⋯） */
function copyText(text, el) {
  PLATFORM.clipboard(String(text == null ? '' : text));   /* 平台口（engine/platform.js）：剪贴板不可用时静默 */
  el = el && el.nodeType ? el : ACT_FROM;
  const host = el && el.closest && el.closest(POP_SEL), closes = host && popExits(host.dataset.pop, 'pick') && !el.closest('[data-stay]');   /* 只有选了就关的弹窗才闪它的触发元素 */
  const trig = closes && POP_TRIG[host.dataset.pop] ? anchorEl(POP_TRIG[host.dataset.pop]) : null;
  ENGINE_PARTS.copied(trig || el);
}
/* 弹过的提示条按顺序记下（检查用：代表性的操作之后这里不该有新的） */
const TOAST_LOG = [];
function toast(msg, act, tone) { TOAST_LOG.push(String(msg)); S.toast = msg; S.toastAct = act || null; S.toastTone = tone || null; render(true); clearTimeout(toastTimer); toastTimer = setTimeout(function () { S.toast = null; const t = document.querySelector('.toast'); if (t) t.remove(); }, ms('--hold-toast')); }
/* 边缘拖动：组件库里唯一的拖动机制。鼠标移到元素边缘 6px 显示移动光标，按住拖动；元素中间照常点击。
   谁能被拖由登记的提供者决定（EDGE_DRAG）：find(目标) → 可拖的元素（或 { el, whole } 整块都算边缘）；start(元素, 事件) → 会话 { move(e), end(e, moved) }。
   弹窗框架（下面）和编辑布局里可编辑的节点（pdl.js）都登记在这里，用户只学一个手势。拖过之后紧跟的那次点击会被吃掉，免得拖完误触发 */
const EDGE_DRAG = [];
/* 一次手势（拖动、框选、长按）在松手时结束：紧跟着的那一下 click 不是点击，吃掉（在点外面关弹窗之前；rows.js 的 TAP_HOST 先检查 CLICK_EAT 以免抢先落 tap-on，同时保持 web.js 的 window 捕获隔离不受影响），下一个任务就不再吃。拖动和组件自己的指针手势共用这一处 */
let CLICK_EAT = false;
function clickEat() { CLICK_EAT = true; setTimeout(function () { CLICK_EAT = false; }, 0); }
document.addEventListener('click', function (e) { if (CLICK_EAT) { e.stopImmediatePropagation(); e.preventDefault(); CLICK_EAT = false; } }, true);
let MENU_EAT = false, MENU_EAT_TIMER = 0;
function menuEat() {
  MENU_EAT = true;
  clearTimeout(MENU_EAT_TIMER);
  MENU_EAT_TIMER = setTimeout(function () { MENU_EAT = false; MENU_EAT_TIMER = 0; }, 450);
}
window.addEventListener('contextmenu', function (e) { if (MENU_EAT) { e.stopImmediatePropagation(); e.preventDefault(); MENU_EAT = false; clearTimeout(MENU_EAT_TIMER); MENU_EAT_TIMER = 0; } }, true);
(function () {
  const EDGE = 6; let sess = null, cur = null;
  const onEdge = function (el, e) { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && (e.clientX - r.left < EDGE || r.right - e.clientX < EDGE || e.clientY - r.top < EDGE || r.bottom - e.clientY < EDGE); };
  /* 嵌套拖动按命中层级取最近的可抓元素；外层窗口不能先截走里面的入口。 */
  const hit = function (t, e) {
    let found = null;
    for (const pr of EDGE_DRAG) {
      const x = pr.find(t); if (!x) continue;
      const el = x.el || x; if (!x.whole && !onEdge(el, e)) continue;
      if (!found || found.el !== el && found.el.contains(el)) {
        found = {
          pr: pr, el: el, distance: x.distance || 0, hold: x.hold || 0, holdTouch: x.holdTouch || 0,
          touchSlop: x.touchSlop || 8, cursor: x.cursor !== false,
        };
      }
    }
    return found;
  };
  function start(s) {
    s.drag = s.hit.pr.start(s.hit.el, s.down);
    if (!s.drag) { sess = null; return false; }
    s.activated = true;
    document.body.classList.add('edge-drag-active');
    return true;
  }
  function clearHold(s) {
    if (s && s.timer) { clearTimeout(s.timer); s.timer = 0; }
  }
  document.addEventListener('pointerdown', function (e) {
    if (e.button !== 0 || e.isPrimary === false || sess) return;
    const x = hit(e.target, e); if (!x) return;
    const isTouch = e.pointerType === 'touch';
    const s = sess = { id: e.pointerId, down: e, hit: x, moved: false, activated: false, touch: isTouch, timer: 0 };
    if (isTouch && x.holdTouch) {
      s.timer = setTimeout(function () {
        if (sess !== s || s.drag || s.canceled) return;
        s.timer = 0;
        if (!s.hit.el.isConnected) { sess = null; return; }
        if (!start(s)) return;
        menuEat();
        try { document.documentElement.setPointerCapture(s.id); } catch (_) {}
      }, x.holdTouch);
      return;
    }
    if (!x.distance && !x.hold) {
      if (start(s)) e.preventDefault();
      return;
    }
    if (!isTouch && x.hold) {
      s.timer = setTimeout(function () {
        if (sess !== s || s.drag || s.canceled) return;
        s.timer = 0;
        if (!s.hit.el.isConnected) { sess = null; return; }
        if (!start(s)) return;
        try { document.documentElement.setPointerCapture(s.id); } catch (_) {}
      }, x.hold);
    }
  }, true);
  document.addEventListener('touchmove', function (e) {
    if (sess && sess.drag && sess.touch && e.cancelable) e.preventDefault();
  }, { capture: true, passive: false });
  document.addEventListener('pointermove', function (e) {
    if (sess) {
      const s = sess;
      if (e.pointerId !== s.id || s.canceled) return;
      if (!s.drag) {
        const dist = Math.hypot(e.clientX - s.down.clientX, e.clientY - s.down.clientY);
        if (s.touch && s.hit.holdTouch) {
          if (dist >= s.hit.touchSlop) { clearHold(s); sess = null; }
          return;
        }
        if (dist < (s.hit.distance || 6)) return;
        clearHold(s);
        if (!s.hit.el.isConnected) { sess = null; return; }
        if (!start(s)) return;
        // 排序时原抓手可能换位，用固定节点续收同一根指针。
        try { document.documentElement.setPointerCapture(e.pointerId); } catch (_) {}
      }
      if (s.touch && e.cancelable) e.preventDefault();
      s.moved = true; s.drag.move(e); return;
    }
    if (e.pointerType === 'touch') return;
    const x = hit(e.target, e), el = x && x.cursor ? x.el : null;
    if (cur && cur !== el) cur.style.cursor = '';
    if (el) el.style.cursor = 'move';
    cur = el;
  });
  function finish(e, cancel) {
    const s = sess; if (!s || (e.pointerId != null && e.pointerId !== s.id)) return;
    sess = null;
    clearHold(s);
    try { if (document.documentElement.hasPointerCapture?.(s.id)) document.documentElement.releasePointerCapture(s.id); } catch (_) {}
    document.body.classList.remove('edge-drag-active');
    if (s.moved || (s.activated && (s.hit.hold || s.hit.holdTouch))) {
      clickEat();
      if (s.touch) menuEat();
    }
    if (s.drag && !s.canceled) s.drag.end(e, s.moved && !cancel);
  }
  document.addEventListener('pointerup', function (e) { finish(e, false); });
  document.addEventListener('pointercancel', function (e) { finish(e, true); });
  window.addEventListener('blur', function () { if (sess) finish(sess.down, true); });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || !sess || sess.canceled) return;
    if (!sess.drag) {
      if (sess.timer) { clearHold(sess); sess = null; }
      return;
    }
    if (!(sess.hit.distance || sess.hit.hold || sess.hit.holdTouch)) return;
    e.preventDefault(); e.stopImmediatePropagation();
    clearHold(sess);
    sess.canceled = true;
    sess.drag.end(sess.down, false);
    document.body.classList.remove('edge-drag-active');
  }, true);
})();
/* 弹窗拖动：弹窗框架（跳过 display:contents 的 .vw-view 壳，取实际可见框架）能不能拖只看 PDL_POPUPS 的 drag 声明，不逐个开启。拖动是相对初始位置（at）的偏移，只在这次打开期间有效：关掉再打开回到初始位置 */
S.dragPos = {};
function popFrameEl(host) {
  let f = host && host.firstElementChild;
  while (f && f.classList && f.classList.contains('vw-view') && !f.classList.contains('page') && f.firstElementChild) f = f.firstElementChild;
  return f || null;
}
EDGE_DRAG.push({ find: function (t) {
  const el = popFrameOf(t);
  if (!el || t.closest('button, input, textarea, select, a, [contenteditable], [data-act]')) return null;
  return { el: el, whole: !!t.closest('[data-pop-handle]') };
}, start: function (el, e0) {
  const host = el.closest && el.closest(POP_SEL), k = host && host.dataset.pop;
  if (!k) return null;
  const q = S.dragPos[k] || { x: 0, y: 0 }, sx = e0.clientX, sy = e0.clientY;
  return { move: function (e) { const p = S.dragPos[k] = { x: q.x + e.clientX - sx, y: q.y + e.clientY - sy }; dragOffset(el, p); }, end: function () {} };
} });
/* 把偏移交给框架（组件库按弹窗的身决定怎么挪：一般用 translate；page 层的身用相对定位，因为带变换时按视口铺的底图会失效） */
function dragOffset(el, p) { el.setAttribute('data-dragged', ''); el.style.setProperty('--drag-x', p.x + 'px'); el.style.setProperty('--drag-y', p.y + 'px'); }
/* 鼠标下面的弹窗框架：跳过非页面的 .vw-view 包装层；没声明 drag 的不拖 */
function popFrameOf(t) { const host = t && t.closest && t.closest(POP_SEL), pp = host && PDL_POPUPS[host.dataset.pop]; if (!pp || !pp.drag) return null; const f = popFrameEl(host); return f && !f.hasAttribute('data-fixed') && f.contains(t) ? f : null; }
function restoreDragPos() {
  const seen = {};
  document.querySelectorAll(POP_SEL).forEach(function (host) {
    const el = popFrameEl(host); if (!el) return;
    const k = host.dataset.pop, q = S.dragPos[k]; seen[k] = 1;
    if (el.hasAttribute('data-fixed')) {
      el.removeAttribute('data-dragged'); el.style.removeProperty('--drag-x'); el.style.removeProperty('--drag-y'); delete S.dragPos[k];
      return;
    }
    if (q && !el.hasAttribute('data-dragged')) dragOffset(el, q);
  });
  Object.keys(S.dragPos).forEach(function (k) { if (!seen[k]) delete S.dragPos[k]; });
}
onRender(restoreDragPos);
/* One opened out of another has fields of its own: what counts as changed, and where the cursor goes, starts again. */
function dialog(d) { S.dialog = dialogOf(d); S.dialog.from = ACT_TRIGGER; delete POP_SNAP.dialog; render(true); }   /* 焦点、Esc、×、和打开它的菜单的关系（pick 交给菜单的主人）由弹窗框架给（frame.js） */
function val(id, raw) { const el = document.getElementById(id); return el ? (raw ? el.value : el.value.trim()) : ''; }   /* raw：原样（不去两头空白） */
function fileOf(id) { const el = document.getElementById(id); return el && el.files && el.files[0] || null; }   /* 文件字段选中的文件 */
function liveVar(name, value) { const app = document.querySelector('.app'); if (app) app.style.setProperty(name, value); }   /* 拖动中先把一个外壳变量直接写上（松手后的重画按状态再写一遍） */
function picked(name) { const el = document.querySelector('input[name="' + name + '"]:checked'); return el ? el.value : ''; }   /* 单选组选中的值 */
function ticked(id) { const el = document.getElementById(id); return !!(el && el.checked); }   /* 勾选框 */
function hm(ms) { const d = ms == null ? new Date() : new Date(ms); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); }
function now() { return hm(); }
/* 时长的两种写法，各只有一处：clockText = 计时器（m:ss，满一小时 h:mm:ss），durText = 一段话里的时长（x 分 y 秒） */
function durText(sec) { return ENGINE_PARTS.duration(sec); }
function clockText(sec, hours) { sec = Math.max(0, Math.round(sec)); const p2 = function (n) { return String(n).padStart(2, '0'); }; return hours || sec >= 3600 ? Math.floor(sec / 3600) + ':' + p2(Math.floor(sec % 3600 / 60)) + ':' + p2(sec % 60) : Math.floor(sec / 60) + ':' + p2(sec % 60); }
/* 改没改过：不另存标记，从“草稿 vs 原值”推出来。有草稿的表单登记一次 formDraft(表单名, { dirty, drop })：
   dirty() 草稿和原值不同；drop() 离开时丢掉草稿。表单在不在某个容器里看页面上的 form[data-form]，离开检查（frame.js 的 leave）只认这个。
   输入时先把页面上的值收进草稿（DIRTY_PULL），再按推出来的结果显隐保存栏 */
const DIRTY = [], DIRTY_PULL = [];
function formDraft(form, o) { DIRTY.push({ form: form, dirty: o.dirty, drop: o.drop }); }
Object.defineProperty(S, 'dirty', { configurable: true, get: function () { return DIRTY.some(function (x) { return x.dirty() && !!document.querySelector('form[data-form="' + x.form + '"]'); }); } });
function markDirty() { DIRTY_PULL.forEach(function (f) { f(); }); const b = document.getElementById('savebar'); if (b) b.hidden = !S.dirty; }

/* ───────────── Actions ───────────── */
const A = {
  /* 提示条：只剩看不见结果的那几类（下载、导出到别处……） */
  toast: function (d) { toast(d.msg); },
  undo: function () { const u = UNDO.cur; undoDrop(); if (u) u.undo(); render(true); },   /* 撤销提示上的“撤销”：执行动作声明的撤回 */
  /* 所有 ⋯ / 下拉菜单都走这一个动作：菜单作用的对象（d.k）记在 S.menuTarget，菜单项的动作从这里读 */
  menu: function (d, el) {
    S.menuTarget = d.k;
    S.menu = { items: menuItems(d.menu, d), k: d.k }; menuAnchor(el);
    render(true);
  }
};
/* ───────── 通用动作（引擎）─────────
   界面上的动作只有一小组通用动词，参数是数据：要改哪个状态（路径）、哪个实体、哪个 id。引擎不认具体的路径和实体名，它们由功能模块登记：
     STATE_ROOTS[根] = function () → 对象          路径的第一段（'s.memberFilter' → S.memberFilter）；路径里的 {名} 换成参数里的同名值（'s.notify.{k}'）
     SET_AFTER[路径模板] = function (值, 参数)     改完之后的连带（换了视图回到第一页这类），按声明时的模板原样查
     ENT[实体] = { get(id), coll(), name, title, make(值), fields, confirm(x), undo, undoText(动作, x, 值), after(x, 字段, 新, 旧), remove(x), add(值) }
     RESETS[范围] = { get(), set(值), def() }        恢复默认：引擎记下原值，给撤销
     DIALOGS[种类] = function (参数) → 对话框描述    打开一种对话框
   动词：set toggle pick fold open menu dialog close back forward copy rename remove add listOp setStatus insert reset refresh tab rail（tab / rail 在 frame.js / pdl.js）。
   参数从 data-* 来，都是字；按目标现在的类型转（数字、真假），也可以写 cast: num | bool | null（空字 → null）。 */
/* 每个名字只能登记一次：两个模块登记同一个实体 / 种类时报错（后登记的会悄悄盖掉前一个） */
function actRegistry(what) { return new Proxy({}, { set: function (o, k, v) { if (k in o) console.error('duplicate ' + what + ' ' + String(k)); o[k] = v; return true; } }); }
const STATE_ROOTS = actRegistry('state root'), SET_AFTER = actRegistry('SET_AFTER'), ENT = actRegistry('entity'), RESETS = actRegistry('reset scope'), DIALOGS = actRegistry('dialog');
function pathRef(path, d, make) {
  const segs = String(path).split('.').map(function (s) { return s.replace(/\{(\w+)\}/g, function (_, k) { return d && d[k] != null ? d[k] : ''; }); });
  const root = STATE_ROOTS[segs[0]]; if (!root) throw new Error('state root ' + segs[0]);
  let o = root();
  for (let i = 1; i < segs.length - 1; i++) { if (o[segs[i]] == null) { if (!make) return { o: {}, k: segs[segs.length - 1], miss: true }; o[segs[i]] = {}; } o = o[segs[i]]; }
  return { o: o, k: segs[segs.length - 1] };
}
function pathGet(path, d) { const r = pathRef(path, d); return r.miss ? undefined : r.o[r.k]; }
function castTo(v, cur, how) {
  if (how === 'num' || (how == null && typeof cur === 'number')) return v === '' || v == null ? null : +v;
  if (how === 'bool' || (how == null && typeof cur === 'boolean')) return v === true || v === 'true' || v === '1';
  if (how === 'null') return v === '' || v == null ? null : v;
  return v;
}
function pathSet(path, v, d) { const r = pathRef(path, d, true), nv = castTo(v, r.o[r.k], d && d.cast); r.o[r.k] = nv; if (SET_AFTER[path]) SET_AFTER[path](nv, d || {}); return nv; }
function entOf(d) { const e = ENT[d.entity]; if (!e) throw new Error('entity ' + d.entity); return e; }
function entGet(e, id) { return e.get ? e.get(id) : (e.coll() || []).find(function (x) { return String(x.id) === String(id); }); }
/* 实体的一次改动：能撤回的（实体声明了 undo，或者 undo 列出了这个状态值）直接做、给撤销提示；不能撤回又声明了 confirm 的先确认 */
function entChange(e, op, x, v, doIt) {
  const undo = e.undo === true || (Array.isArray(e.undo) && e.undo.indexOf(op === 'remove' ? 'remove' : String(v)) >= 0);
  const cf = !undo && e.confirm && (op === 'remove' || (e.confirmOn || []).indexOf(String(v)) >= 0) ? e.confirm(x, op, v) : null;
  /* doIt 可以返回撤销函数，或者等后端的 promise（兑现成撤销函数）；确认框跟着这个 promise 进行中 / 失败留下 */
  const done = function (back) { if (e.after) e.after(x, op, v); if (undo && back) undoShow({ text: e.undoText ? e.undoText(op, x, v) : tc('common.done'), undo: back }); else render(true); };
  const run = function () { const back = doIt(); return back && typeof back.then === 'function' ? back.then(done) : done(back); };
  if (cf) dialog({ kind: cf.kind, args: cf.args, title: cf.title, text: cf.text, ok: cf.ok || tc('common.delete'), danger: cf.danger !== false, fields: cf.fields, on: function () { if (cf.check && !cf.check()) return; return run(); } }); else return run();   /* 确认的字可以在主题里声明（cf.kind → dlg.<kind>） */
}
/* 表单字段的值：实体声明 fields: [{ id, key, req, unique }]；必填 / 重复的错误写在字段上（fieldErr），不弹提示 */
function entFields(e, d) {
  const vals = {}, bad = [];
  (e.fields || []).forEach(function (f) {
    const v = d.vals && f.i != null ? d.vals[f.i] : f.id ? val(f.id) : d[f.key];
    vals[f.key] = v == null ? '' : String(v).trim();
    if (f.req && !vals[f.key]) bad.push([f.id, tc('common.required')]);
    else if (f.unique && (e.coll() || []).some(function (x) { return String(x[f.key]).toLowerCase() === vals[f.key].toLowerCase(); })) bad.push([f.id, tc('common.exists')]);
  });
  bad.forEach(function (b) { if (b[0]) fieldErr(b[0], b[1]); });
  return bad.length ? null : vals;
}
Object.assign(A, {
  set: function (d) {
    const ps = String(d.path).split('|'), vs = d.v == null ? [] : String(d.v).split('|');
    ps.forEach(function (p, i) { pathSet(p, d.add != null ? (+pathGet(p, d) || 0) + (+d.add) : (vs.length > 1 ? vs[i] : d.v), d); });
    render(true);
  },
  toggle: function (d) {
    const cur = pathGet(d.path, d);
    if (d.values) { const l = String(d.values).split('|'), i = l.indexOf(String(cur)); pathSet(d.path, l[(i + 1) % l.length], d); } else pathSet(d.path, !cur, Object.assign({}, d, { cast: 'bool' }));
    render(true);
  },
  /* 集合里加入 / 拿掉一个 id（数组按成员，对象按 id → true）；none 清空，all 是逗号分隔的 id */
  pick: function (d) {
    const r = pathRef(d.path, d, true); let c = r.o[r.k];
    if (d.none != null) c = Array.isArray(c) ? [] : {};
    else if (d.all != null) { c = Array.isArray(c) ? c : (c || {}); String(d.all).split(',').filter(Boolean).forEach(function (id) { if (Array.isArray(c)) { if (c.indexOf(id) < 0) c.push(id); } else c[id] = true; }); }
    else if (Array.isArray(c)) { const i = c.indexOf(d.id); if (i >= 0) c.splice(i, 1); else c.push(d.id); }
    else { c = c || {}; if (c[d.id]) delete c[d.id]; else c[d.id] = d.v != null ? d.v : true; }
    r.o[r.k] = c; if (SET_AFTER[d.path]) SET_AFTER[d.path](c, d);
    render(true);
  },
  /* 打开：节点上的打开声明就是这个动作的参数——ref 引用真声明的触发者（被打开的节点、as、位置跟着它），或者自己写 page / view / frame + anchor / depth / as；
     其余的键是交给被打开节点的参数（args）。path / v：打开前先定好一个状态（带着查询词去插件页这类） */
  open: function (d, el) {
    if (d.path) pathSet(d.path, d.v, d);
    pdlOpenSpec(d, el);
  },
  dialog: function (d) { const x = DIALOGS[d.kind] ? DIALOGS[d.kind](d) : { kind: d.kind, args: d }; if (x) dialog(x); },   /* 主题里声明了的对话框（dlg.<kind>）不用再登记 */
  /* 关掉一样东西：弹窗按名字（离开检查在弹窗框架里），状态路径回到“没开”（真假 → false，其余 → null） */
  close: function (d) {
    if (d.popup) return popClose(d.popup);
    if (d.beside) { Object.keys(NAV.on).forEach(function (c) { NAV.on[c] = NAV.on[c].filter(function (f) { return f !== d.beside && f !== 'node:' + d.beside; }); }); render(true); return; }   /* 并排打开的（beside）：它自己声明的关闭 */
    if (d.node) return nodeClose(d.node);
    const r = pathRef(d.path, d); if (r.miss || r.o[r.k] == null || r.o[r.k] === false) return;
    r.o[r.k] = typeof r.o[r.k] === 'boolean' ? false : null; if (SET_AFTER[d.path]) SET_AFTER[d.path](r.o[r.k], d);
    render(true);
  },
  back: function (d) { navBack(d.c, d.toLayer); },
  forward: function (d) { navForward(d.c); },
  copy: function (d, el) { copyText(d.v, el); },
  download: function (d) { PLATFORM.download(d.name, d.text != null ? d.text : { url: d.source }); },   /* 下载 / 导出：唯一的一处。source 是视图模型给的真实地址，或 text 是要导出的内容；name 是保存的文件名；怎么存由平台层决定 */
  /* 改名：实体声明 name（字段名，默认 name）和 title（对话框标题）；inlineEdit 走组件库原地编辑，提交带 v */
  rename: function (d) {
    const e = entOf(d), x = entGet(e, d.id), k = e.name || 'name';
    if (d.v != null) { const v = String(d.v).trim(); if (v && x) { const r = e.rename ? e.rename(x, v) : (x[k] = v, null); if (r && typeof r.then === 'function') return r.then(function () { render(true); }); } render(true); return; }
    if (e.inlineEdit && typeof inlineEditOpen === 'function') {
      const key = typeof e.inlineEdit === 'function' ? e.inlineEdit(x, d) : e.inlineEdit + ':' + String(d.id);
      if (key && inlineEditOpen(key)) return;
    }
    const t = e.title ? e.title(x) : null;   /* title 给字，或给 { kind, args }：对话框的字在主题 dlg.<kind> 里 */
    dialog(Object.assign(t && typeof t === 'object' ? t : { title: t || tc('common.rename') }, { fields: [{ id: 'dlg-in', label: tc('common.name'), value: x[k], max: '120' }], ok: tc('common.save'), on: function () { const v = val('dlg-in'); const r = v && e.rename ? e.rename(x, v) : (v && (x[k] = v), null); if (r && typeof r.then === 'function') return r.then(function () { render(true); }); render(true); } }));
  },
  remove: function (d) {
    const e = entOf(d);
    if (d.all != null) { const c = e.coll(); if (!c.length) return; return entChange(e, 'remove', null, null, function () { const was = c.splice(0, c.length); return function () { c.push.apply(c, was); }; }); }
    const x = entGet(e, d.id); if (!x) return;
    return entChange(e, 'remove', x, null, function () {
      if (e.remove) return e.remove(x);
      const c = e.coll(), i = c.indexOf(x); c.splice(i, 1);
      return function () { c.splice(Math.min(i, c.length), 0, x); };
    });
  },
  add: function (d, el) {
    const e = entOf(d), vals = e.fields ? entFields(e, d) : { v: (d.v || '').trim() };
    if (!vals) return false;
    if (!e.fields && !vals.v) { if (el && el.focus) el.focus(); return false; }
    const x = e.add ? e.add(vals, d) : (function () { const n = e.make ? e.make(vals, d) : vals; e.coll().push(n); return n; })();
    (e.fields || []).forEach(function (f) { if (f.id && f.keep !== true) { const i = document.getElementById(f.id); if (i) i.value = ''; } });
    if (x !== false) render(true);
    return x;
  },
  /* 草稿里的一列（键值对、行）：op add | del | move */
  listOp: function (d) {
    const r = pathRef(d.path, d, true), l = r.o[r.k] || (r.o[r.k] = []), i = +d.i;
    if (d.op === 'add') l.push(d.v != null ? d.v : (d.shape === 'pair' ? ['', ''] : d.shape === 'obj' ? {} : ''));
    else if (d.op === 'del') l.splice(i, 1);
    else if (d.op === 'move') { const x = l.splice(i, 1)[0]; l.splice(Math.max(0, Math.min(l.length, i + (+d.by || 0))), 0, x); }
    if (SET_AFTER[d.path]) SET_AFTER[d.path](l, d);
    render(true);
  },
  /* 实体的状态 / 开关：field 默认是实体声明的 status（再默认 st）；没给 v 就是开关（真假翻转） */
  setStatus: function (d) {
    const e = entOf(d), x = entGet(e, d.id); if (!x) return;
    const f = d.field || e.status || 'st', old = x[f], v = d.v == null ? !old : castTo(d.v, old, d.cast);
    /* 实体的 set 可以同步改，也可以等后端（返回 promise）；返回 / 兑现成 false 就是没改成，不给撤销 */
    entChange(e, 'status', x, v, function () { const r = e.set ? e.set(x, f, v, old) : void (x[f] = v); return Promise.resolve(r).then(function (ok) { return ok === false ? null : function () { if (e.set) e.set(x, f, old, v); else x[f] = old; }; }); });
  },
  /* 往输入框里写（引用、@、历史、补全）：into 是输入框 id，mode = append（默认）| replace；写完焦点放回去，输入事件照常发出（草稿由输入框自己的处理收下） */
  insert: function (d) {
    const i = document.getElementById(d.into); if (!i) return;
    i.value = d.mode === 'replace' ? d.text : i.value + (i.value && d.mode !== 'raw' && !/\s$/.test(i.value) ? ' ' : '') + d.text;
    i.dispatchEvent(new Event('input', { bubbles: true }));
    focusField(d.into, i.value.length);
  },
  reset: function (d) {
    const r = RESETS[d.scope], before = JSON.stringify(r.get());
    r.set(r.def()); const changed = JSON.stringify(r.get()) !== before;
    if (changed) undoShow({ text: r.text ? r.text() : tc('common.resetDone'), undo: function () { r.set(JSON.parse(before)); } }); else render(true);
  },
  /* 重新读一份数据：按钮自己转（aria-busy），读完停下；列表重画本身就是反馈，不弹提示（读取由接口层负责） */
  refresh: function (d) { BUSY[d.k] = true; busySync(); ioSend('refresh', { k: d.k }); }
});
/* 进行中的状态（引擎）：BUSY[键] = true 时，画出来的同一个按钮（data-act="refresh" data-k=键）带 aria-busy；接口推 refreshed 时停下 */
const BUSY = {};
function busySet(b, on) { if (on !== (b.getAttribute('aria-busy') === 'true')) { if (on) b.setAttribute('aria-busy', 'true'); else b.removeAttribute('aria-busy'); } }
function busySync() {
  document.querySelectorAll('[data-act="refresh"][data-k]').forEach(function (b) { busySet(b, !!BUSY[b.dataset.k]); });
}
onRender(busySync);
ioOn('refreshed', function (e) { delete BUSY[e.k]; render(true); });
/* 动作的查找：先查界面的动作表，再查应用接上的后备（经接口门面 api.act） */
function actFn(name) { return A[name] || (IO.port && IO.port.act && IO.port.act(name)) || null; }
/* ───────── 公共部分登记的数据（通用动作用）───────── */
STATE_ROOTS.s = function () { return S; };
A.anchorScroll = function (d) { const el = document.getElementById(d.id); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
document.addEventListener('click', function (e) {
  const el = e.target.closest('[data-act]');   /* 点外面关弹窗是弹窗框架的事（frame.js，按 PDL_POPUPS 的声明） */
  if (!el) return;
  if (el.getAttribute('aria-busy') === 'true') { e.preventDefault(); return; }
  if (el.dataset.act === 'closeDialog' && e.target.closest('[data-stop]') && !e.target.closest('button')) return;
  if (el.closest('[data-act]') !== el) return;
  const inner = e.target.closest('button, .switch, select, input, textarea, a');
  if (inner && inner !== el && el.contains(inner) && !inner.dataset.act) return;
  const fn = actFn(el.dataset.act);
  if (fn) {
    e.preventDefault(); e.stopPropagation(); anchorPin(el);
    ACT_FROM = el; ACT_TRIGGER = actTrigger(el); ACT_CLICK_AT = e.timeStamp;
    try { fn(actionArgs(el), el, e); } finally { ACT_FROM = ACT_CLICK_AT = null; }
  }
});
document.addEventListener('keydown', function (e) {
  if (e.key === 'Escape' && !e.isComposing && popEsc()) { e.preventDefault(); e.stopImmediatePropagation(); return; }   /* 弹窗框架：Esc 关最上面一个 */
  for (let i = 0; i < KEY_FNS.length; i++) if (KEY_FNS[i](e)) return;
  if (S.menu && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    const items = Array.prototype.slice.call(document.querySelectorAll('#menu button')), k = keyStep(e, items.indexOf(document.activeElement), items.length, { wrap: true });
    if (k != null) { e.preventDefault(); items[k].focus({ preventScroll: true }); keySelShow(items[k]); }
    return;
  }
  if (e.key === 'Escape') { keyDeclared(e); return; }   /* 弹窗的 Esc 在上面的 popEsc；控件自己声明的 esc（data-on-esc）在这里；别的（抽屉等）由各自登记在 KEY_FNS 里 */
  const el = e.target;
  if ((e.key === 'Enter' || e.key === ' ') && el.matches && el.matches('[role="button"][data-act], tr[data-act], .opt[data-act]')) {
    e.preventDefault();
    if (typeof el.click === 'function') el.click();
    else el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  }
  keyDeclared(e);   /* 控件自己声明的按键（data-on-enter 等，见组件库 inputs.js） */
});
/* 把焦点放进一个（新出现的）输入框：唯一的一处。pos 是光标位置，'all' 全选。重绘时保住焦点和选区是 render() 自己的事，输入处理不用再补 */
/* 表单里第一个标了错的字段：聚焦并滚进视口（错误标在外框上时聚焦它里面的输入框） */
function focusField(id, pos) { const i = document.getElementById(id); if (!i) return; i.focus(); if (pos === 'all') { if (i.select) i.select(); } else if (pos != null && i.setSelectionRange) i.setSelectionRange(pos, pos); }
function liveInput(key, idKey, stateKey) {
  return function (e) { S[stateKey] = e.target.value; render(true); };
}
const INPUTS = { dirty: markDirty };   /* 输入时的处理（data-input）：各模块登记 */
document.addEventListener('input', function (e) { const k = e.target.dataset && e.target.dataset.input; if (k && INPUTS[k]) INPUTS[k](e); });
document.addEventListener('change', function (e) {
  const ck = e.target.dataset && e.target.dataset.change; if (ck && CHANGES[ck]) CHANGES[ck](e);
});
document.addEventListener('submit', function (e) {
  e.preventDefault();
  const f = e.target, kind = f.dataset.form;
  if (FORMS[kind]) { FORMS[kind](f, e); return; }
  if (kind === 'dialog') return dialogSubmit();
});
/* 提交：同步的校验（返回 false、抛错）留在对话框里。确定之后要等的：对话框留着，确定按钮转着等，取消、×、Esc 停用（POP_HOLD），
   做完再关；没成功（false、{ error }、出错）就留在原处显示原因，取消和重试恢复。确实很漫长的事（盘点这类）做成异步接口：
   这里只等启动的请求，进度由页面上独立的进度组件给。确定时已经换成别的对话框的（接力）：不再留着，没成功才带着原因重开 */
function dialogSubmit() {
  const d = S.dialog;
  if (!d || !d.ok || d.pending || d.signal?.aborted) return;
  dlgSync(); d.error = ''; S.dialog = null;
  let result;
  try { result = d.on && d.on(); }
  catch (error) { if (!d.signal?.aborted) { S.dialog = d; dlgError(error.message || String(error)); } return; }
  if (result === false) { if (!S.dialog && !d.signal?.aborted) S.dialog = d; render(true); return false; }   /* 校验没过：留在对话框里 */
  if (!result || typeof result.then !== 'function') { if (!d.on) render(true); return result; }
  if (!S.dialog && !d.signal?.aborted) { d.pending = true; S.dialog = d; }
  render(true);
  const stay = function (error) { if (d.signal?.aborted) return; d.error = error; if (!S.dialog) S.dialog = d; };
  return settleHold(Promise.resolve(result).then(function (value) {
    if (value && value.error) stay(value.error);
    else if (value === false) stay('');
    else if (S.dialog === d) S.dialog = null;
  }, function (error) { stay(error.message || String(error)); }).finally(function () { d.pending = false; if (d.signal?.aborted && S.dialog === d) S.dialog = null; render(true); }));   /* 提供它的插件片段已经卸下：不留 */
}
/* 节拍钟（每拍一次）：只跑登记在 RUN_TICK 里的局部更新（比如计时的字、状态跨过安静门槛时只改头像 / 圆点的状态属性），从不整页重画（局部变化只更新自己的节点）。
   会走的字是一种通用节点：画的时候标 data-tick="名字"，字由 TICK_TEXT[名字]() 给（应用登记）；tickSync() 只改这些节点的字。
   层的版本（frame.js layerVer）不算这些字——它们每拍都变，不是界面状态 */
function elapsedClock(since) { return clockText(Math.floor((ioNow() - since) / 1000)); }
const RUN_TICK = [tickSync], TICK_TEXT = { elapsed: (node) => elapsedClock(Number(node.dataset.since)) }, TICK_SLOW = new Set();
let TICK_SLOW_KEY = '';
function tickSlowKey() {
  return Math.floor(ioNow() / 60000) + '|' + S.lang + '|' + (ENGINE_PARTS.tickContext ? ENGINE_PARTS.tickContext() : '');
}
function tickSync(forceSlow) {
  if (typeof document === 'undefined' || document.visibilityState === 'hidden') return;
  const slowKey = tickSlowKey();
  const runSlow = forceSlow === true || slowKey !== TICK_SLOW_KEY;
  if (runSlow) TICK_SLOW_KEY = slowKey;
  document.querySelectorAll('[data-tick]').forEach(function (n) {
    const kind = n.dataset.tick;
    if (!runSlow && TICK_SLOW.has(kind)) return;
    const f = TICK_TEXT[kind];
    if (!f) return;
    const next = f(n);
    if (n.textContent !== next) n.textContent = next;
  });
}
PAINT_SYNC.push(function () {
  const slowKey = tickSlowKey();
  if (!TICK_SLOW_KEY) TICK_SLOW_KEY = slowKey;
  else if (slowKey !== TICK_SLOW_KEY) tickSync(true);
});
onStart('boot', function () { setInterval(function () { RUN_TICK.forEach(function (f) { f(); }); }, ms('--beat')); });


/* 重画后提示的目标不在了，提示跟着消失 */
function restoreTip() { if (TIP.at && !TIP.at.isConnected) tipHide(); }

onRender(restoreTip);
/* 参数值只写一次；属性用 HTML 的连字名，原键名和类型随同编码，分发时统一还原。控件自身的 data-* 仍是 DOM 元数据。 */
function argAttr(key) { return 'data-' + key.replace(/[A-Z]/g, function (c) { return '-' + c.toLowerCase(); }); }
function argAttrs(args) {
  const entries = Object.keys(args || {}).map(function (k) {
    const v = args[k], type = v === undefined ? 'undefined' : typeof v === 'string' && !/[\x00-\x1f]/.test(v) ? 'string' : 'json';
    return [k, type, type === 'string' ? v : type === 'undefined' ? '' : JSON.stringify(v)];
  });
  return entries.map(function (e) { return ' ' + argAttr(e[0]) + '="' + h(e[2]) + '"'; }).join('') +
    (entries.length ? ' data-arg-types="' + h(JSON.stringify(entries.map(function (e) { return e.slice(0, 2); }))) + '"' : '');
}
function actionArgs(el) {
  const data = Object.assign({}, el.dataset), types = JSON.parse(data.argTypes || '[]');
  delete data.argTypes;
  types.forEach(function (entry) {
    const key = entry[0], type = entry[1], attr = argAttr(key), value = el.getAttribute(attr);
    delete data[attr.slice(5).replace(/-([a-z])/g, function (_, c) { return c.toUpperCase(); })];
    data[key] = type === 'undefined' ? undefined : type === 'string' ? value : JSON.parse(value);
  });
  return data;
}
function actAttrs(act, args) { return (act ? ' data-act="' + h(act) + '"' : '') + argAttrs(args); }
/* ───────── 格子容器（编辑布局的格子） ─────────
   可编辑的容器是一排等大的格子（窄栏是一列，各种条是一行）。每项占整数个格子（span，按种类在 PDL 里写档位 s 1 / m 2 / l 4），
   位置 = { anchor: 'start' | 'end', cell }：从哪一端数、第几格。起始端的项从头往后排，结束端的项从尾往前排，中间一个弹性空位；
   用户留出的空格是可压缩的空位——窗口变小时先压空位，再压中间。贴着结束端放的（比如窄栏底部的待办、设置）窗口变高变矮都贴着底。
   items：[{ key, html, span, anchor（默认端）, locked }]；saved：{ key: { anchor, cell, t } } 用户放过的位置（t 越大越新，重叠时新的占位，旧的往后让）。 */
const CELL_SPAN = { s: 1, m: 2, l: 4 };
function cellsResolve(items, saved) {
  saved = saved || {};
  const out = { start: [], end: [] }, used = { start: [], end: [] };
  const free = function (a, c, n) { for (let i = c; i < c + n; i++) if (used[a][i]) return false; return true; };
  const take = function (a, c, n) { for (let i = c; i < c + n; i++) used[a][i] = true; };
  const put = function (it, a, c) { while (!free(a, c, it.span)) c += 1; take(a, c, it.span); out[a].push(Object.assign({}, it, { anchor: a, cell: c })); };
  const span = function (it) { return CELL_SPAN[it.span] || +it.span || 1; };
  const all = items.map(function (it) { return Object.assign({}, it, { span: span(it) }); });
  /* 先放固定的，再放用户放过的（新的优先），最后按默认顺序填进各自那一端最前面的空格 */
  all.filter(function (it) { return it.locked; }).forEach(function (it) { put(it, it.anchor || 'start', it.cell || 0); });
  all.filter(function (it) { return !it.locked && saved[it.key]; }).sort(function (a, b) { return (saved[b.key].t || 0) - (saved[a.key].t || 0); })
    .forEach(function (it) { const p = saved[it.key]; put(it, p.anchor === 'end' ? 'end' : 'start', Math.max(0, p.cell | 0)); });
  const rest = all.filter(function (it) { return !it.locked && !saved[it.key]; });
  rest.filter(function (it) { return (it.anchor || 'start') === 'start'; }).forEach(function (it) { put(it, 'start', 0); });
  rest.filter(function (it) { return it.anchor === 'end'; }).reverse().forEach(function (it) { put(it, 'end', 0); });   /* 结束端从尾往前数：列表里最后一项贴着尾巴，读起来的顺序不变 */
  out.start.sort(function (a, b) { return a.cell - b.cell; }); out.end.sort(function (a, b) { return b.cell - a.cell; });
  return out;
}
/* 调宽的行为：唯一的一处。每个把手在 RESIZERS 里登记 { width(d)（现在的宽）, preview(w, d)（拖动中只改样式/变量）, commit(w, d)（松手写进状态）, reset(d), cancel?(d), min（数字或函数(d)）, max(d), collapse?(d)（单击） }。
   拖动：往把手外侧拖变宽（data-side="end" 时反向）；方向键：一步 --sp-l；Home / 双击：恢复默认；单击：有 collapse 的才收起 */
const RESIZERS = {};
(function () {
  let dr = null, clickT = null, clickEl = null, clickId = '';
  const R = function (el) { const d = el && el.closest && el.closest('[data-resize]'); return d && RESIZERS[d.dataset.resize] ? d : null; };
  const bound = function (fn, d, fallback) { return typeof fn === 'function' ? fn(d) : fn != null ? fn : fallback; };
  const clamp = function (r, w, d) {
    const lo = bound(r.min, d, 0), hi = bound(r.max, d, 9999);
    return Math.round(Math.max(lo, Math.min(Math.max(lo, hi), w)));
  };
  const grow = function (d, dx) { return d.dataset.side === 'end' ? dx : -dx; };   /* 把手在区域的结束边：往外（右）拖变宽；在开始边：往左拖变宽 */
  const handleId = function (d) { return d.dataset.resize + '|' + (d.dataset.resizeKey || ''); };
  const findHandle = function (d, k, rk) {
    if (d && d.isConnected) return d;
    if (rk) return document.querySelector('[data-resize="' + CSS.escape(k) + '"][data-resize-key="' + CSS.escape(rk) + '"]');
    return document.querySelector('[data-resize="' + CSS.escape(k) + '"]');
  };
  const finish = function (cancel) {
    if (!dr) return;
    const x = dr; dr = null;
    if (x.d.removeAttribute) x.d.removeAttribute('data-resizing');
    document.body.classList.remove('resizing');
    if (x.moved) {
      if (cancel) { if (x.r.cancel) x.r.cancel(x.d); else x.r.preview(x.w, x.d); }
      else x.r.commit(x.cur, x.d);
      return;
    }
    if (cancel) return;
    const id = handleId(x.d);
    if (clickT && (clickEl === x.d || clickId === id)) {
      clearTimeout(clickT); clickT = null; clickEl = null; clickId = '';
      x.r.reset(x.d);
      return;
    }
    clearTimeout(clickT);
    clickEl = x.d; clickId = id;
    clickT = setTimeout(function () { clickT = null; clickEl = null; clickId = ''; if (x.r.collapse) x.r.collapse(x.d); }, ms('--dbl-click') || 280);
  };
  document.addEventListener('pointerdown', function (e) {
    if ((e.button != null && e.button !== 0) || e.isPrimary === false) return;
    const d = R(e.target); if (!d) return;
    const r = RESIZERS[d.dataset.resize], w = r.width(d);
    if (w == null || Number.isNaN(w)) return;
    dr = { d: d, r: r, x: e.clientX, w: w, cur: w, moved: false, id: e.pointerId };
    document.body.classList.add('resizing');   /* 按下即禁 iframe 截断指针，避免首帧越过缝隙进 iframe 丢事件 */
    try { d.setPointerCapture(e.pointerId); } catch (err) { /* 有的浏览器不支持 */ }
    e.preventDefault();
  });
  document.addEventListener('pointermove', function (e) {
    if (!dr || (dr.id != null && e.pointerId != null && e.pointerId !== dr.id)) return;
    const dx = grow(dr.d, e.clientX - dr.x); if (Math.abs(dx) > 3) dr.moved = true; if (!dr.moved) return;
    dr.cur = clamp(dr.r, dr.w + dx, dr.d);
    dr.r.preview(dr.cur, dr.d);
    if (dr.d.setAttribute) dr.d.setAttribute('data-resizing', '');
  });
  document.addEventListener('pointerup', function (e) {
    if (!dr || (dr.id != null && e.pointerId != null && e.pointerId !== dr.id)) return;
    finish(false);
  });
  document.addEventListener('pointercancel', function (e) {
    if (!dr || (dr.id != null && e.pointerId != null && e.pointerId !== dr.id)) return;
    finish(true);
  });
  window.addEventListener('blur', function () { if (dr) finish(true); });
  KEY_FNS.push(function (e) {
    const d = R(e.target); if (!d) return false;
    const r = RESIZERS[d.dataset.resize], k = d.dataset.resize, rk = d.dataset.resizeKey || '';
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const w = r.width(d); if (w == null || Number.isNaN(w)) return false;
      const step = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sp-l')) || 16;
      e.preventDefault();
      r.commit(clamp(r, w + grow(d, e.key === 'ArrowRight' ? step : -step), d), d);
      const n = findHandle(d, k, rk); if (n) n.focus();
      return true;
    }
    if (e.key === 'Home') {
      e.preventDefault();
      r.reset(d);
      const n = findHandle(d, k, rk); if (n) n.focus();
      return true;
    }
    if ((e.key === 'Enter' || e.key === ' ') && r.collapse) { e.preventDefault(); r.collapse(d); return true; }
    return false;
  });
})();
/* 筛选里的“全部”是一个枚举值，不是一句显示文字 */
const ALL = 'all';
/* 字段上的错误（组件库）：必填、重复、格式不对写在字段下面（状态的 danger 档），不弹提示；改这个字段时消失。FIELD_ERR[字段 id] = 文字 */
const FIELD_ERR = {};
function fieldErr(id, msg) { FIELD_ERR[id] = msg; ENGINE_PARTS.fieldErr(); const el = document.getElementById(id); if (el && el.focus) el.focus(); return false; }
function fieldOf(el) { return el && el.closest ? el.closest('.ifield') : null; }
function fieldVals(f) { return Array.prototype.map.call(f.querySelectorAll('input.input'), function (x) { return x.value.trim(); }); }
Object.assign(A, {
  fieldGo: function (d, el) { const f = fieldOf(el), fn = f && actFn(f.dataset.go); if (!fn) return false; const vals = fieldVals(f), i = f.querySelector('input.input[id]'); if (i && !String(vals[0] || '').trim()) return fieldErr(i.id, tc('common.required'));   /* 空着提交：必填写在框下面，不是点了没反应 */
    return fn(Object.assign(actionArgs(f), { v: vals[0], vals: vals }), el); },
  fieldEsc: function (d, el) { const f = fieldOf(el); if (!f) return false; if (f.dataset.cancel && actFn(f.dataset.cancel)) return actFn(f.dataset.cancel)(actionArgs(f), el); f.querySelectorAll('input.input').forEach(function (x) { x.value = ''; }); },
  /* 失焦：焦点还在同一个框里（点了框里的提交图标、换到框里另一个输入）不算离开 */
  fieldBlur: function (d, el, e) { const f = fieldOf(el); if (!f || !f.dataset.cancel || (e && e.relatedTarget && f.contains(e.relatedTarget))) return false; setTimeout(function () { if (f.isConnected && !f.contains(document.activeElement) && actFn(f.dataset.cancel)) actFn(f.dataset.cancel)(actionArgs(f), el); }, 0); }
});
/* 进度条：0–100 */

/* ───────── Markdown（组件库：消息正文、文件预览、说明都用它） ───────── */
/* 行内：`代码`；成员的 @句柄 标成提及（代码里的不算） */
/* 行内 Markdown：`代码`、**粗体**、*斜体* / _斜体_、[文字](链接)（在外部打开）、@提及。代码和链接地址先换成占位，不参与其它格式 */
/* 引用胶囊（文件 / PR / 提交）：正文里的链接和行内代码先问一下解析钩子（MD_REF.resolve(引用, 组件库认出的链接种类)，视图模型那边登记，结果是数据），认得的画成 图标 + 名字；
   只有出问题时才带色调（文件不在了、检查没过、PR 关了），说明在悬停里。认不得的照常是链接 / 代码 */
const MD_REF = { resolve: null, anchor: null, bareAnchor: null, label: null, link: null };   /* The app may supply navigation and labels for its own links. */
/* ───────── 控件自己声明按键和事件（组件库） ─────────
   输入控件写 data-on-<事件>="动作名"：enter（不带 Shift）、esc、tab（含光标在末尾按 →）、ctrl-r、blur、paste。
   全局只按声明把事件交给 A[动作](控件的 data, 控件, 事件)，动作返回 false 表示没处理；不按元素 id 认控件。 */
function keyEvName(e, el) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) return 'onEnter';
  if (e.key === 'Escape' && !e.isComposing) return 'onEsc';
  if (e.key === 'Tab' || (e.key === 'ArrowRight' && el.selectionStart != null && el.selectionStart === (el.value || '').length)) return 'onTab';
  if (e.ctrlKey && (e.key || '').toLowerCase() === 'r') return 'onCtrlR';
  return null;
}
/* 限行数的列表最大高度直接声明成 (k + 1) × 行高，最后那一整行渐隐——不测量。scrollRows(k, 行高 token) 给列表；对话框正文高度跟内容走，只按页面可见高度封顶（整行取整）*/
function onDeclared(name, el, e) { const act = el && el.dataset && el.dataset[name]; if (!act || !actFn(act)) return false; return actFn(act)(actionArgs(el), el, e) !== false; }
function keyDeclared(e) { const el = e.target, k = el && el.dataset ? keyEvName(e, el) : null; if (k && onDeclared(k, el, e)) { e.preventDefault(); return true; } return false; }
document.addEventListener('focusout', function (e) { if (!RENDERING) onDeclared('onBlur', e.target, e); });
document.addEventListener('paste', function (e) { if (onDeclared('onPaste', e.target, e)) e.preventDefault(); });
/* PDL 控件的 on: { enter, esc, tab, ctrlR, blur, paste } → data-on-* */
function onAttrs(on) { return on ? Object.keys(on).map(function (k) { return ' data-on-' + k.replace(/[A-Z]/g, function (c) { return '-' + c.toLowerCase(); }) + '="' + h(on[k]) + '"'; }).join('') : ''; }
/* 颜色色板（单选） */
function dlgFieldById(id) { return S.dialog && S.dialog.fields ? S.dialog.fields.find(function (f) { return f.id === id; }) : null; }
/* 把弹窗里正在输入的内容写回字段（重画之前调用；输入时也随时写回）：每种字段怎么从页面上读回来是对话框组件的事（ENGINE_PARTS.dialogSync，组件库登记） */
function dlgSync() { if (S.dialog && (S.dialog.fields || S.dialog.doc) && ENGINE_PARTS.dialogSync) ENGINE_PARTS.dialogSync(S.dialog); }
/* 校验没过：留在弹窗里，显示一句错误，已填的内容保留 */
function dlgError(msg) { if (!S.dialog) return; dlgSync(); S.dialog.error = msg || ''; render(true); }
document.addEventListener('input', function (e) { if (e.target.closest && e.target.closest('.dialog')) dlgSync(); });
document.addEventListener('change', function (e) { if (e.target.closest && e.target.closest('.dialog')) dlgSync(); });
/* 弹窗里可增删的标签：kind 有自己的校验（CHIP_CHECK[kind](值, 现有值, 字段 id) 返回一句错误或空） */
const CHIP_CHECK = {};
/* 对话框里的字段按 id 当状态根（通用动作的路径 'dlgf.<字段 id>.…'：选项、环境变量的开合和增行）；分页换了，确认按钮的字跟着换 */
STATE_ROOTS.dlgf = function () { const o = {}; ((S.dialog || {}).fields || []).forEach(function (f) { if (f.id) o[f.id] = f; }); return o; };
SET_AFTER['s.dialog.panes.cur'] = function (v) { const p = S.dialog && S.dialog.panes; if (p && p.ok) S.dialog.ok = p.ok[v]; };

/* 打字时让位（组件库的通用行为）：typing-scope 里有输入时，标了 hideWhileTyping 的元素（data-htype）淡出；
   最后一次按键后约 1.5 秒（--typing-hold）淡回。只改一个属性，不触发重画；流式输出、头像、队列都不受影响 */
(function () {
  let tm = null;
  document.addEventListener('input', function (e) {
    const scope = e.target && e.target.closest && e.target.closest('.typing-scope'); if (!scope) return;
    scope.dataset.typing = '1'; clearTimeout(tm);
    tm = setTimeout(function () { delete scope.dataset.typing; }, ms('--typing-hold'));
  });
})();
function motionOff() { return document.documentElement.dataset.motion === 'reduce'; }
/* HTML → 纯文字（摘录、引用用）：块级元素和换行之间补一个空格，不把“@lang”和下一段“Decision”粘成一个词 */
function htmlText(html) { const d = document.createElement('div'); d.innerHTML = String(html || '').replace(/<br\s*\/?>/gi, ' ').replace(/<\/(p|div|li|h[1-6]|tr|td|th|pre|blockquote|ul|ol)>/gi, '$& '); return d.textContent.replace(/\s+/g, ' ').trim(); }
/* oneOf 表单（组件库唯一一个，插件配置的 configurationVariants 和成员的接入方式都用它）：分支的 when 是对几个字段一起的约束
   （{ properties: { 字段: { const } | { enum } } }，比如 客户端 = Google 且 接入方式 = ACP），当前的值恰好命中一个分支，它的字段就在；
   没被任何分支认领的字段一直在。几种组合可以共用一张表（enum）。oneOfKeys(全部字段键, { branches: [{ id, when, fields }] }, 当前值) → { 键: 1 } */
function oneOfWhen(when, values) {
  const props = (when && when.properties) || {};
  return Object.keys(props).every(function (k) {
    const c = props[k], v = values[k];
    if (v === undefined) return false;
    if ('const' in c) return String(v) === String(c.const);
    if (c.enum) return c.enum.map(String).indexOf(String(v)) >= 0;
    return true;
  });
}
function oneOfBranch(vp, values) { const hit = vp.branches.filter(function (b) { return oneOfWhen(b.when, values); }); return hit.length === 1 ? hit[0] : null; }
function oneOfKeys(keys, vp, values) {
  const claimed = {}; vp.branches.forEach(function (b) { b.fields.forEach(function (k) { claimed[k] = 1; }); });
  const branch = oneOfBranch(vp, values), out = {};
  keys.forEach(function (k) { if (!claimed[k]) out[k] = 1; });
  (branch ? branch.fields : []).forEach(function (k) { out[k] = 1; });
  return out;
}
/* 消息正文：真实模型存的是 Markdown；读消息时按需渲染一次（已有 html 的旧数据原样用） */
/* 经组件库得到的两样文字和一个节点（ENGINE_PARTS 登记）：应用、视图模型只经这里取，不认识组件 */
function whoSync() { ENGINE_PARTS.whoSync(); }
function whoText(x, o) { return ENGINE_PARTS.whoText(x, o); }
/* 视图模型自己算的时候抛错：这一个视图 / 块在自己的位置画出错状态，不连累别处。数据读没读到不归引擎管——
   读失败就是那一项没有，要在哪说读取失败由应用在那一项的数据里给 load，主题在那个位置声明。同一个错误只往控制台打一次 */
const VM_ERR = {};
function vmFailed(name) { return !!VM_ERR[name]; }
/* 读一份视图模型：抛错给 null，读它的视图 / 块画出错状态（vmFailed），别处按空画 */
function vmRead(name) {   /* arg：按渲染类型取到的模板，它的视图模型收到这一项的数据（见组件库的 typed 块） */
  if (!VM[name]) return null;
  try { const r = VM[name].apply(null, Array.prototype.slice.call(arguments, 1)); delete VM_ERR[name]; return r; }
  catch (e) { const m = String((e && e.message) || e); if (VM_ERR[name] !== m) console.error(e); VM_ERR[name] = m; return null; }
}
function framePost(key, data) { return ENGINE_PARTS.framePost(key, data); }   /* 往指定的框发一条命令，只发一次（组件按 key 找框，见 blocks.js） */   /* 身份的显示文字（名字，o.handle 时带句柄） */
function mdHtml(src, links, opts) { return ENGINE_PARTS.md(src, links, opts); }          /* Markdown → HTML */
