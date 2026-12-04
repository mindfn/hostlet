# library/ — 组件库

组件和它们的画法。一个文件只放一类组件，文件名就是那一类（按钮、输入、列表行、浮层……）；每个文件开头一句说它负责哪一类组件，以那一句为准，这里不逐个列。加载顺序在 `../load-order.json`。

样式在 `css/`（`library.css` 由组件登记表生成，不手改）。

只引用引擎。

## 不放进来的（给接手的代理，改之前先读）

- **第二份同样的组件**：先在组件登记表（`registry.js`）和同一类的文件里找同一个含义的，有就用；不够就扩它的默认，不另做一份。变体只给角色真正不同的情况，并且要登记。
- **为接口定制**：后端数据的形状由应用层整理成组件的通用数据格式。组件不认识任何接口字段，也不按来源、位置、数量换样子。
- **按位置推导样式、为单个用途加参数**：某个面板里的列表长得不一样、某一处多一个开关，都不行。
- **放错类**：新组件放进它那一类的文件；哪一类都不是，先问，不往别的类里塞。

判断标准不是用到几处，而是性质：这个改动是为了适配某个场景、某个接口的定制，还是这个组件本身该有的通用行为？前者不进组件（数据交给应用层整理，位置上的差别交给主题声明），只有后者才改组件。

## 列表独立滚动

列表块声明 `scroll: true` 后生成 `.vw-scroll`。从它到 `.page`、`.panel-body`、`.dialog-body` 或 `.vw-pane-scroll` 的实体容器必须处在可收缩的 flex 纵列链上，不能在列表外套普通容器（内置 `.section` 与 `.vw-box` 已在直含 `.vw-scroll` 时自动接续纵列链）。自定义中间容器使用 `display: flex; flex-direction: column; min-height: 0`，列表自身使用 `flex: 0 1 auto; min-height: 0`；`.vw-view` 的 `display: contents` 包装不属于实体容器链。

视口高度至少 540 像素时，含 `.vw-scroll` 的外层锁成 `overflow: hidden`，顶栏、工具条和搜索固定，仅列表滚动；断链会裁掉列表底部且滚不到。低于 540 像素时列表按内容展开，退回外层滚动。`split` 的左右分栏沿用分栏自己的高度规则；`panes` 的各分栏在各自 `.vw-pane-scroll` 内独立判定。

对于未声明 `.vw-scroll` 的多区块工作台容器（`.panel-body` 与 `.vw-pane-scroll`，排除含 `split`、`panes` 或对话流 `.stream-list` 的容器），视口高度至少 540 像素时，其中的顶层普通列表（`.group.lr-list`，排除 `.vw-scroll`、`[data-rows]`、`.lr-tree` 与展开行 `.lr-more` 内的嵌套列表）默认按 `max-height: min(52dvh, 460px)` 限高并开启独立纵向滚动（`overscroll-behavior: auto`）：指针落在长列表内时优先滚列表、触顶/底后顺滑交接外层面板，指针在上方区块或空白处时滚整个工作台，短列表则无滚动条。

## 标题层级、说明文字与键值分组

- **页面级标题与小节标题**：无 `variant` 的 `head`（`<h1>`）只放在普通页面或分栏（`split`）顶层；页面内各小节统一用 `section`（`<h2>`），不得放在弹窗视图（`dlg.*` / `popup`）或 `section`、`box`、`disclosure`、`fold`、`dialog`、`pop`、`form`、`result`、`list`、`each`、`settings` 等子容器内。
- **独立键值块统一分组底板**：`kv`（`.kvg`）默认套用组件库分组底板（`--surf-group`、圆角 `--r-l`、`padding: var(--sp-m)`，线框模式 `.t-lines` 同步加边），即使经过多层 `box`/`view` 组合仍与同页的 `settings` / `list`（`.group`）保持同一视觉家族；嵌在卡片（`.vw-card`）、弹窗（`.dialog`/`.dialog-body`）、展开行（`.lr-more`）、折叠区（`.ws-fold-b`）、行内展开（`.vw-expand`）或已有分组/提示容器（`.group`/`.notice`/`.letter`/`.pop`）内时自动退回无底板，不双重套壳。
- **说明性文字收进 `?` 悬停**：操作引导、口径说明与参数解释一律通过 `head.help`、`section.help`、`label.help` 或弹窗 `help` 渲染为 `?` 悬停提示，不在页面正文或弹窗顶部裸堆 `text(variant: "meta")` 说明段。
