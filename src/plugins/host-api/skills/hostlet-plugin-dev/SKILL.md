---
name: hostlet-plugin-dev
description: 为 Hostlet 开发或交付插件时使用，涵盖成员操作、随包使用 Skill、持久数据、安装依赖与 PDL 控件接线。
---

# 开发 Hostlet 插件

## 让成员发现操作

在拥有业务行为的插件里用 `entry.op` 声明参数、执行和权限。成员可直接执行的操作用 `agent: true`，需要机主批准的操作用 `agent: 'approve'`，仅供机主调用的操作省略 `agent`。成员先用 `host_apis` 找操作组，再用 `host_api_info` 读目标操作的参数，最后调用 `host_invoke`。批准原因随 `why` 传入。只有高频且需要在工具列表里直达的操作，才在同一条声明上加 `tool: { server, name }`。

## 随包交付使用 Skill

给插件使用者的 Skill 放在包内 `skills/<name>/SKILL.md`，借 `ctx.hook('skills.dirs', () => join(ext.dir, 'skills'))` 提供目录。使用 Skill 从人的请求写起，说明先查什么、怎样推导参数、调用后如何读回结果。先读当前主题和它的引用仓库。例如处理 fork 的上游 PR，先核对当前工作树的 `origin` 与 `upstream`，从实际 PR 所在的远端确定仓库和编号，再按操作声明填参数。只在缺少会改变目标或权限范围的信息时追问。可参考宿主自带的 `signal-sources` Skill（源码位于 `src/plugins/signals/skills/signal-sources/SKILL.md`）。

## 包目录与持久目录

`ext.dir` 是安装包根目录，用于入口、静态资源和随包 Skill。覆盖安装会替换包目录。用工厂收到的 `home.path('data', ext.id)` 保存外部插件的 SQLite、同步状态等业务数据，写入前按需建立目录。配置仍由 `plugin.yaml` 声明并保存到 `plugins/<id>/settings.json`，密钥随宿主管理在 `secrets/<id>.json`，从 `ext.config` 和 `ext.secrets` 读取。保存配置后宿主不会重启插件：每次使用前现读的 key 自然生效；只在启动时读取的 key（连接、子进程参数、注册内容）要在 `start` 里监听 `config.changed`，scope 是 `plugin:<id>` 且 key 属于受影响项时调 `ext.reload()` 请宿主重启自己；插件运行时自己写入的 key 不要触发，避免重启循环。覆盖升级时核对业务记录。

## 声明插件主题

插件长期维护的主题在 `plugin.yaml` 声明 `topic: { title, summary, pinned?, view? }`；有自定义主视图时写 `view.main`，也可给面板和参数。启动时用 `ext.topic()` 取得主题，宿主会复用已绑定主题，或在首次创建时按需建出宿主维护的顶层「系统」容器主题（`system: true`，默认不置顶、无相关能力调用时不预建）并将插件主题默认建在「系统」下，不再默认铺在顶层。默认父主题与标题、摘要、置顶、视图一样只在创建时生效，用户后续可自由改名、移动或置顶；若「系统」主题在垃圾桶则重建并清旧标记，若已归档或处于最大层级放不下子主题则退回建在顶层并记宿主日志。主题的 `plugin` 与 `system` 标记只由宿主写入，插件不保存主题编号。不要绕过 `ext.topic()` 自行往顶层建主题，也不要按标题或视图猜主题。卸载时宿主只归档这个主题，重新安装会恢复卸载造成的归档，插件不用再处理。旧版本自存主题编号的插件，升级时由一次性停机脚本把绑定写入存量主题。


## 验安装后的依赖

外部插件可从 `hostlet/sdk` 引入类型和运行时工具。宿主会将运行时导入解析到当前进程的 SDK，和插件共用同一模块实例。插件依赖的宿主服务在 `needs` 声明，再用 `ctx.get` 使用。Node 内置模块和包内相对模块可直接解析。其余 npm 运行时依赖随安装包交付，例如构建时打包。没有此类依赖的插件可直接交付。用独立数据目录安装交付物并试启，确认入口和依赖都能解析。

## 绑定 PDL 控件

复用组件库的控件，以 PDL 声明布局。插件自己的图标和控件处理器用 `ui.key(name)` 生成 `plugin:<id>/` 命名空间下的键，组件库图标沿用库里的名称。分段选择和开关的 `act` 对应插件模块的 `actions`。选择框的 `change` 生成 `data-change`，对应插件模块的 `changes`。在隔离宿主实际切换选项，核对状态及条件字段的出现和消失。

列表块声明 `scroll: true` 时，从 `.vw-scroll` 到 `.page`、`.panel-body` 或 `.dialog-body` 的实体容器必须处在可收缩的 flex 纵列链上。不要在列表外包普通容器；自定义中间容器要有 `display: flex; flex-direction: column; min-height: 0`，列表自身用 `flex: 0 1 auto; min-height: 0`。外层含 `.vw-scroll` 时会锁成 `overflow: hidden`，断链会把列表底部裁掉且滚不到。组件库在窗口低于 540 像素时退回外层滚动，插件不用另写一套。验收时在正常窗口确认只有列表滚动、顶栏与搜索固定，再缩到矮窗口确认末行仍能到达。

界面结构遵循三条统一规范：
- **标题层级**：页面或分栏（`split`）顶层用 `head`（无 `variant`）；页面内的各个小节统一用 `section`，不要把页面级 `head` 放进弹窗视图（`dlg.*` / `popup`）或 `box`、`section`、`disclosure`、`fold`、`dialog` 等子容器里，避免同页小节标题大小不一。
- **键值与设置**：只读状态键值直接用 `kv`（组件库默认套用与 `settings`/`list` 一致的分组底板 `--surf-group`，嵌在卡片、弹窗、展开行或折叠区时自动无底板，无须另做卡片样式）；带交互控件的配置行用 `settings`。
- **说明性文字**：口径解释、操作引导和背景提示优先收进 `head.help`、`section.help`、`label.help` 或弹窗 `help`（`?` 悬停），避免在页面或弹窗正文里堆砌裸 `text(meta)` 说明段落。
