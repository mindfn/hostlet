---
name: hostlet-plugin-dev
description: 为 Hostlet 开发、集成、调试或覆盖修改外部与内置插件时使用，涵盖独立开发、本地目录安装与覆盖（replace: true）、成员操作、随包 Skill、持久数据、依赖与 PDL 控件接线。
---

# 开发与集成 Hostlet 插件

## 独立开发与安装闭环

外部插件可以在任意独立目录开发，无需克隆宿主源码仓。推荐把**开发依赖放在项目根目录**、把**待安装的插件文件放进单独的 `plugin/` 子目录**：

```text
my-plugin/
├── package.json        # devDependencies: hostlet（仅开发期类型与编辑提示）
├── node_modules/       # 留在项目根，不交给目录安装器
└── plugin/             # 传给 host.plugin_install 的本地目录
    ├── plugin.yaml
    ├── index.ts        # 仅用可擦除 TypeScript 语法，Node 24+ 直接运行
    └── skills/         # 可选：随包 Skill、console/ 等静态资源
```

1. 在项目根目录执行 `npm install -D hostlet`，编辑器即可获得 `hostlet/sdk` 与 `hostlet/adapter-kit` 类型定义；宿主加载插件时会把这两个子路径直接解析到当前宿主进程的同一 SDK 实例。
2. **不要直接把包含 `node_modules/` 的项目根目录交给本地目录安装器**：`npm` 生成的 `node_modules/.bin` 符号链接不属于目录安装器接受的普通文件，会被拒绝。只把干净的 `plugin/` 子目录绝对路径传给 `host.plugin_install`（带 `why`，由机主审批）：
   - 本地目录：`{ source: { kind: 'local-directory', path: '<项目绝对路径>/plugin' } }`；
   - 也可按 npm 包名（`{ kind: 'npm', package: '@hostlet-plugins/<id>' }`）或本机 `.tgz` 离线包（`{ kind: 'local-archive', path }`）安装。
3. 修改 `plugin/` 内的源码后，调用 `host.plugin_update`（需批准）让宿主从原 `plugin/` 目录重新复制并热重载；仅重新读取已装目录代码时调 `host.plugin_reload`（无需重启宿主）。

## 覆盖修改现有插件（Override）与回退

需要定制或修复已安装的外部插件，甚至临时覆盖宿主内置插件时，不用改宿主核心代码：

1. 把目标插件代码拷贝或克隆到独立可安装目录（不含 `node_modules` 符号链接）进行修改，保持 `plugin.yaml` 中的插件 ID 一致。
2. 调 `host.plugin_install`，传入 `{ source: { kind: 'local-directory', path: '<修改后的插件目录>' }, replace: true }`（附 `why` 请机主批准）。宿主会保留原配置与密钥；覆盖内置插件时，插件状态会标出 `overrides: 'builtin'`。
3. **区分两种回退方式**：
   - **覆盖内置插件后回退**：调 `host.plugin_uninstall`（需批准）会撤掉覆盖层并自动恢复宿主随包原版，保留既有配置、密钥与主题；
   - **覆盖外部插件后回退**：不要调 `host.plugin_uninstall`（卸载会移除插件代码和登记，中断正在使用它的功能；`data/<id>/` 里的配置、数据和密钥默认保留，传 `purgeData: true` 会全部删除），应通过 `host.plugin_install` 带 `replace: true` 重新覆盖装回已知良好版本（本地目录、离线包或 npm 包）。

## 让成员发现操作与信任边界

在拥有业务行为的插件里用 `entry.op` 声明参数、执行和权限。只读与安全操作用 `agent: true`；涉及删除、外发、消费或全局变更的操作必须标 `agent: 'approve'`（并写清 `approval()` 的目标、影响与风险）；批准执行后提请成员没有后续工作的操作（如发出一条消息），再加 `tellWhen: ['failed', 'rejected']`，成功时不再叫醒它，省略则任何结果都交回；审批前需异步解析外部状态（如 Git 引用转完整提交号）时声明可选的 `resolve(args, caller, inputs?)`（仅未批准新调用执行一次，回放与会签复核均保持同步，不得与 `cache` 混用）；仅供机主调用的操作省略 `agent`。成员先用 `host_apis` 找操作组，再用 `host_api_info` 读目标操作的参数，最后调用 `host_invoke`。只有高频且需要在工具列表里直达的操作，才在同一条声明上加 `tool: { server, name }`。注意外部插件作为受信任的本机 Node.js 代码在宿主进程内运行，开发与引入依赖时须审慎并做好输入校验。

## 挂载生命周期 Hook

参与主题、会话、回合或投递生命周期（如 `Phase.SESSION_INIT`、`Phase.SESSION_MCP`、`Phase.TURN_INIT`、`Phase.TURN_ENDED`、`Phase.TOPIC_CONTEXT`、`Phase.TOPIC_CAPS` 等）的插件，统一通过 `ctx.use(hook)` 注册一个 `LifecycleHook<P>` 对象（从 `hostlet/sdk` 引入 `Phase` 和可选辅助函数 `defineHook`），不再分离登记 `ctx.hook` 与 `ctx.note`：

```ts
import { Phase } from 'hostlet/sdk';

const hintText = (lang: 'zh' | 'en') => (lang === 'en' ? '...' : '...');
ctx.use({
  phase: Phase.SESSION_INIT,
  order: 0,
  handle(sessionCtx) {
    sessionCtx.systemPrompt.append(hintText(sessionCtx.lang));
  },
  get: () => ({
    title: '一句话说明这个 Hook 做什么',
    when: '生效时机或条件',
    content: hintText(currentLang()), // 静态提示词/固定模板与 handle 共用同一来源，供设置页「Hook 注入」展开预览；全局预览不得读取成员人设、主题摘要或密钥
  }),
});
```

所有生命周期阶段统一按 `(order ?? 0, pluginId, regSeq)` 排序；管线阶段（`mode: 'pipeline'`）按序 `await` 修改共享 Context（如 `sessionCtx.systemPrompt`、`turnCtx.input`），事件阶段（`mode: 'event'`）同步派发、不等待异步 Promise（`turn.ended` 提供冻结只读 `systemPromptParts`/`inputParts` 与同步 `followUp(text)`）。纯频道/业务事件继续用 `ctx.on`；横向扩展登记到归属服务（如 `ctx.when('skills', (s) => s.registerDir(dir))`、`ctx.when('works', (w) => w.registerTopicRecords(...))`），启动后才做的恢复用 `ctx.onReady(fn)`（宿主已启动时立即执行）。

## 随包交付使用 Skill

给插件使用者的 Skill 放在包内 `skills/<name>/SKILL.md`，借 `ctx.when('skills', (skills) => skills.registerDir(join(ext.dir, 'skills')))` 提供目录。使用 Skill 从人的请求写起，说明先查什么、怎样推导参数、调用后如何读回结果。先读当前主题和它的引用仓库。例如处理 fork 的上游 PR，先核对当前工作树的 `origin` 与 `upstream`，从实际 PR 所在的远端确定仓库和编号，再按操作声明填参数。只在缺少会改变目标或权限范围的信息时追问。可参考宿主内置的 `signal-sources` Skill（通过 `skill_read` 查看）。

## 包目录与持久目录

`ext.dir` 是安装包根目录，用于入口、静态资源和随包 Skill。覆盖安装会替换包目录。用工厂收到的 `home.path('data', ext.id)` 保存外部插件的 SQLite、同步状态等业务数据，写入前按需建立目录。配置由宿主写在同一目录的 `data/<id>/settings.json`，密钥由宿主管理在 `secrets/<id>.json`（`0600`），通过 `ext.config` 和 `ext.secrets` 读取。覆盖升级时核对业务记录。

## 配置入口与两条路径的选用边界

宿主按字段注册来源自动决定控制台入口，内置与外部插件共用同一套校验与存储；选路必须按边界分流，不要混用：

- **放「插件详情页」（`plugin.yaml` 的 `configuration`，默认首选）**：
  - 所有外部插件的常规配置（凭据、地址、模型/服务参数、功能开关等）；
  - 一切面向具体插件的专属配置与交互动作（`kind: operation`），如扫码授权、连接测试、**客户端版本检查/安装与升级**、自定义适配器条目；
  - 自带控制台页签的内置插件（如 `ops`、`schedule`、`plans`、`signals`、`skills`），在清单声明后既可在 `#plugins/<id>` 修改，也可在插件页签内直接嵌入同一份 `config.group`；
  - 停用、等依赖或启动失败时仍需可修正的配置（清单随包静态登记，不依赖插件运行）。
- **放「系统设置」（运行时 `ext.config.declare`，严格收敛）**：
  - 仅限**属于宿主基础/全局策略、没有独立页签、机主日常基本不会点进插件页去维护的低频内置参数**（例如后台任务 `background`、异常恢复 `recovery`、回合预算 `turn-budget`、本机外部链接浏览器 `console/browser`）；
  - 或确需在运行期动态生成选项/轮转的系统级公开字段（仅向成员 `${}` 提供引用而不必展示在表单时标 `hidden: true`；仅插件内部读写时标 `visibility: 'private'` 或存 `data/<id>/`）。
- **插件自管设置（宿主不感知）**：有独立页签的插件也可两条都不走，数据存 `home.path('data', ext.id)`，通过自有 `entry.op` 与页签维护（页签里可复用 `configForm` 的 `commitMode: 'external'`）。

**反例（禁止）**：
- **不要为了省重复声明，在公共库里用 `ext.config.declare` 把插件专属项塞进「系统设置」**：例如客户端版本检查、安装与升级属于各适配器插件自身，一律写在各自 `plugin.yaml` 呈现在 `#plugins/<id>`，不得注入 `#system`；
- **不要把面向具体插件的运维动作（`kind: operation`）放进系统设置**：这类动作不是全局系统配置；且像检查更新与升级这类分阶段流程，应合为单个 `kind: operation` 字段，借 `status` 与 `next` 原地切换步骤，不要拆成并列两项；
- **不要用 `ext.config.declare` 承载外部插件常规配置**：插件停用或启动失败时运行期声明会撤销，用户无法先改错再重启用，还会污染系统设置。

**生效方式**：保存配置后宿主不会自动重启插件，而是在落盘后发出 `config.changed`（`scope: 'plugin:<id>'`）。每次使用前现读的 key 自然生效；只在启动时读取的 key（连接、子进程参数、注册内容）应在 `start` 里监听 `config.changed`，受影响时调 `ext.reload()` 请宿主重启自己；插件运行时自己通过 `ext.config.set` 写入的 key 不要触发重载，避免重启循环。

## 内容属于主题的插件

插件的内容一条条都记在某个主题名下（像规划、日程、批注），就在 `plugin.yaml` 写 `scope: topic`。这样主题在另一台宿主上时，操作会转给那边做，页面照旧；主题共享出去时，机主能选这个插件对外「不开放 / 只读 / 可写」。不写就是 `host`，内容属于这台宿主。个别只动本机的操作或参数字段，单独写 `scope: 'host'`。

要守的几条：

- 每个操作说得出动的是哪个主题：带主题参数，或用 `targets` 按编号算出来。说不出来，登记时就报错。
- 读用 `GET`，其余都算改。平时要机主批准的标 `agent: 'approve'`。
- 返回里写成员编号的字段声明 `member: true`，另一台宿主才换得成它认识的人。
- 只凭编号就能找到的条目，编号用 `newId` 生成。
- 操作的字段只增加，不改意思。要改就换操作名，因为两边装的版本可能不同。
- 页面用 `ui.cant(主题, 操作)` 判断这项能不能做，不去判断主题在哪台。

## 声明插件主题

插件长期维护的主题在 `plugin.yaml` 声明 `topic: { title, summary, view? }`；有自定义主视图时写 `view.main`，也可给面板和参数。启动时用 `ext.topic()` 取得主题，宿主会复用已绑定主题，或在首次创建时按需建出宿主维护的顶层「系统」容器主题（`system: true`，无相关能力调用时不预建）并将插件主题默认建在「系统」下，不再默认铺在顶层。默认父主题与标题、摘要、视图一样只在创建时生效，用户后续可自由改名、移动或拖动排序；若「系统」主题在垃圾桶则重建并清旧标记，若已归档或处于最大层级放不下子主题则退回建在顶层并记宿主日志。主题的 `plugin` 与 `system` 标记只由宿主写入，插件不保存主题编号。不要绕过 `ext.topic()` 自行往顶层建主题，也不要按标题或视图猜主题。卸载时宿主只归档这个主题，重新安装会恢复卸载造成的归档，插件不用再处理。

## 验安装后的依赖

外部插件可从 `hostlet/sdk` 与 `hostlet/adapter-kit` 引入类型和运行时工具。用 `ctx.get` 取核心服务。插件并发启动，长期登记用 `ctx.when('schedule', schedule => schedule.register(task, actor))`，服务停用会撤回，恢复后重新登记。一次请求内可用 `ctx.when('schedule')` 获取当前服务，缺席时返回 `undefined`。请验证服务缺席时插件仍能启动，以及服务恢复后登记只有一份。Node 内置模块和包内相对模块可直接解析。其余 npm 运行时依赖随安装包交付（例如构建时打包或随包提供依赖）。没有此类依赖的插件可直接交付。用独立数据目录安装交付物并试启，确认入口和依赖都能解析。

## 绑定 PDL 控件

复用组件库的控件，以 PDL 声明布局。插件自己的图标和控件处理器用 `ui.key(name)` 生成 `plugin:<id>/` 命名空间下的键，组件库图标沿用库里的名称。分段选择和开关的 `act` 对应插件模块的 `actions`。选择框的 `change` 生成 `data-change`，对应插件模块的 `changes`。在隔离宿主实际切换选项，核对状态及条件字段的出现和消失。

### 纯 PDL 容器锚点与显式 `ui` 契约

- **容器贡献走标准 `inserts`**：向控制台现有区域插入内容时，直接使用 `pdl.json` 的 `inserts` 挂到公开锚点（如执行区 `execution.sections`、输入框运行胶囊堆 `composer.run.capsules`、输入框分道 `composer.run` / `composer.notice` / `composer.end`、单条消息正文下方 `chat.msg.body`、设置侧栏 `nav.settings`、主题设置的基本页 `topic.settings`（上下文里的 `id` 是哪个主题）、扩展分类 `ext.kinds` 等）；独立块配合 `type: "view"` 节点与可选 `data: "@"` 传递上下文，需要与成员运行胶囊共享同一半重叠堆叠与层级时直接向 `composer.run.capsules` 贡献 `{ vm, from, item }` 胶囊源；不要在壳层硬编码插件名或特造专用槽位 API。
- **禁止直接引用壳层全局变量**：`console/view.mjs` 只能通过工厂参数 `ui` 与标准浏览器/JS API 访问宿主能力，严禁直接读写 `HL`、`HLP`、`HU`、`S`、`A`、`VM`、`NAV`、`render`、`hlFetch`、`hlSave`、`tc`、`val`、`toast` 等壳层全局变量（内置插件由 AST 静态单测门禁强制校验）。常用能力统一走 `ui`：
  - 请求、路径、渲染与单消息刷新：`ui.request`、`ui.apiPath(pattern, params?, query?)`（构造带 `:param` 参数或查询串的同源 `/api/...` 路径，禁止手拼 `'/api/...' + id`）、`ui.render(scope?)`、`ui.drawSoon(scope?)`（传模型名或数组只标脏对应模型，传 `[]` 仅调度重画，省略时仅标脏本插件自己的模型与结果已变的条件）、`ui.touchMessage(topicId, mid)`、`ui.keyed(name)`、`ui.keyedList(keys, read)`、`ui.registerTick(kind, fn, opts?)`。
  - 状态与导航：`ui.topic()`、`ui.topicById(id)`、`ui.topics()`、`ui.topicPath(id)`、`ui.topicRef(id)`、`ui.topicStatus(topicId)`、`ui.member(id)`、`ui.members()`、`ui.owner()`、`ui.route()`、`ui.go(address, after?)`、`ui.open(page, args)`、`ui.onTopicChange(fn)`、`ui.registerTopicQuery(param, handler)`、`ui.registerTopicIndicator(kind, spec)`。
  - 交互、表单与文案：`ui.t`、`ui.tText`、`ui.tc`、`ui.lang()`、`ui.toast`、`ui.fail`、`ui.dialog`、`ui.save`、`ui.val`、`ui.dialogState()`、`ui.syncDialog()`、`ui.dialogField(id)`、`ui.popOpen` / `ui.popIsOpen` / `ui.closePop`、`ui.search`、`ui.store`、`ui.io` / `ui.emit`、`ui.icon`、`ui.escapeHtml`。
  - 生命周期清理：插件停用或重载时，`ui.signal` 中止、`ui.register*` / `ui.onTopicChange` 自动撤销，插件自身的定时器、观测器与缓存须在 `dispose()` 中清理。

列表块声明 `scroll: true` 时，从 `.vw-scroll` 到 `.page`、`.panel-body` 或 `.dialog-body` 的实体容器必须处在可收缩的 flex 纵列链上。不要在列表外包普通容器；自定义中间容器要有 `display: flex; flex-direction: column; min-height: 0`，列表自身用 `flex: 0 1 auto; min-height: 0`。外层含 `.vw-scroll` 时会锁成 `overflow: hidden`，断链会把列表底部裁掉且滚不到。组件库在窗口低于 540 像素时退回外层滚动，插件不用另写一套。验收时在正常窗口确认只有列表滚动、顶栏与搜索固定，再缩到矮窗口确认末行仍能到达。

界面结构遵循三条统一规范：
- **标题层级**：页面或分栏（`split`）顶层用 `head`（无 `variant`）；页面内的各个小节统一用 `section`，不要把页面级 `head` 放进弹窗视图（`dlg.*` / `popup`）或 `box`、`section`、`disclosure`、`fold`、`dialog` 等子容器里，避免同页小节标题大小不一。
- **键值与设置**：只读状态键值直接用 `kv`（组件库默认套用与 `settings`/`list` 一致的分组底板 `--surf-group`，嵌在卡片、弹窗、展开行或折叠区时自动无底板，无须另做卡片样式）；带交互控件的配置行用 `settings`。
- **说明性文字**：口径解释、操作引导和背景提示优先收进 `head.help`、`section.help`、`label.help` 或弹窗 `help`（`?` 悬停），避免在页面或弹窗正文里堆砌裸 `text(meta)` 说明段落。
