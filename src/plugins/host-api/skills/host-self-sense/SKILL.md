---
name: host-self-sense
description: 需要只读自感知自身身份与宿主运行状态、查看主题已有工作台事件、发现宿主完整插件与 MCP 配置（含当前主题关闭项）或发现官方与社区可安装插件时使用。
---

# 宿主与自身环境自感知

不要盲猜当前环境缺什么能力、用户之前在工作台做过什么，也不要把「当前工具列表里没看到」误判成「宿主没安装或没配置」。先通过 `host_apis`、`host_api_info`、`host_invoke` 调下列**只读**接口核清现状；发现配置与启用能力分开做，探查阶段保持只读。

## 1. 自感知自身身份与协作状态（只读）

- **自身身份与宿主路径**：调 `host.status` 读取当前成员 `you`、`yourAdapter`、当前主题 `topic`、宿主目录 `paths` 与保留策略 `retention`，用来确认自己是谁、使用什么适配器、处于哪个主题（注意 `host.status` **不返回宿主发行版本**）。
- **自己在别的主题正在做什么**：看 `host.status` 的 `work`。它按主题列出你在跑的回合（`turn`）、在跑的后台任务（`jobs`）和还没处理的交办（`waiting`，`failed` 条要重试才会再投递）。发现主干或共享状态和预期不符、准备合入或重启之前先看一眼，避免和自己在别处的会话重复动作。它只列在途的，已经做完的查 `host.events` 或对应主题的消息。
- **在跑实例与提示词体量分布**：调 `instances.list` 看自己和其他成员在哪些主题运行；调 `prompt.metrics` 查看最近真实投递回合的 `session.init` 与 `turn.init` **体量统计及各插件字符数占比**（不返回完整提示词正文）；要查各生命周期阶段注册了哪些插件及静态规则预览（含全员共同规则 `rules.md`）调 `host.hooks`，查单个成员的人设正文及文件路径调 `members.persona`，查成员可用工具列表调 `host.tools`。
- **成员、额度与画像**：调 `members.list` 看成员、适配器与 `options` 摘要，调 `members.get` 按编号或 `@handle` 查单个成员的结构化配置（含 `options` 与已配置环境变量名 `envKeys`，不回显环境变量值），`keys.quota({ name: adapter, member })` 查额度余量与重置时间，`profiles.get` 查模型与客户端实测画像。
- **异常与近期事件**：调 `recovery.status` 查近期网络或回合异常恢复状态，`host.events` 查近期配置修改、成员增减与启停记录。

## 2. 查看主题视图与已有工作台事件（只读）

- **只读查看工作台事件与主题布局**：调 `works.log`（只读 `GET`）读取当前主题已有的工作台事件（可按 `resource`、`surface`、`event`、`limit` 筛选）；配合 `topics.get` 查看主题元信息与配置视图（`view`），用 `works.list` 查看产物清单。
- **读写边界**：`works.observe` 会**新增工作台事件**（`POST`），`works.act` 会**向查看器发动作**。只读探查时仅调 `works.log` / `topics.get` / `works.list`，不要调用 `works.observe` 或 `works.act`。
- **如实汇报与禁止臆测**：引用最近事件时须给出**时间与来源**；若没有匹配记录就直接说明**未知**；**不要用历史观察日志去推断用户此刻的活动窗口**。
- **频道与回合状态**：调 `channel.state`、`channel.turns`、`channel.notices` 看当前楼的未读、最近回合耗时/用量与待处理通知。

## 3. 发现宿主完整配置（只读，不改动开关）

当前主题可能默认关闭或显式关闭了某些插件、Skill 或 MCP，导致它们未出现在本轮工具列表里。用户临时提到一个当前不可用的能力时，先只读核对「已安装 / 已配置」与「本主题可用」，不要把「工具列表没有」当成「宿主没有」。

- **统一能力查询**：调 `topics.caps`，参数 `{ "query": "能力名或口语用途" }`。它按 `id`、`title`、`about` 与静态 `labels` 检索插件、Skill、外部 MCP 和工具组，返回 `on`、`own`、`blockedByPlugin`、`installed` 与 `enable`。`installed: true` 且 `on: false` 是已装/已配置但本题关闭；`blockedByPlugin: true` 要先启用所属插件；`installed: false` 是目录中的未安装包，`enable` 给出对应的 `topics.cap_set` 或 `host.plugin_install` 操作。该查询不进入 `memory_search`，也不返回工具 Schema。
- **首屏与调用兜底**：新会话首屏的「已装未启用」一行只用于提醒，不要每轮例行盘点。误调未启用能力时，错误会直接给出可执行启用操作；只有用户确认后才改开关或提请安装。
- **详细状态与来源**：需要全局插件运行状态、覆盖标记或失败原因时调 `host.plugins` / `host.plugin_detail`；需要 Skill 路径与覆盖层级时调 `skills.list`，需要外部 MCP 全局定义和完整工具清单时调 `mcp.list`，需要来源冲突时调 `mcp.topic_sources`。这些详细查询不是首轮发现的前置步骤。

## 4. 发现官方与社区可安装插件（只读）

- 调 `host.plugin_catalog` 读取宿主配置的插件目录源。成员调用时仅返回去重后的可安装包清单（`plugins: [{ package, name?, description? }]`）以及不可用目录源数量（`unavailable`），不暴露配置中的目录地址或上游错误详情。
- 把目录清单与 `host.plugins` 比对：如果用户需求已有现成插件（例如共享浏览器、GitHub、语音、旅行地图、微信/飞书、额外适配器等），先说明包名与用途，由用户确认后再发起安装审批。

## 5. 启用能力与修改配置（写操作，探查后再单独执行）

发现配置与启用能力分开处理：**探查阶段始终保持只读**，不要在排查过程中顺手改开关。

- **主题级能力开关（`topics.cap_set`，直接生效且影响继承）**：`topics.cap_set` 会直接修改当前主题并影响子主题继承（**不弹审批卡**）；只有在用户明确要求开启或关闭某项能力后，才单独调用它。
- **全局变更与安装（走审批卡）**：插件安装/更新/卸载/全局启停（`host.plugin_install` / `host.plugin_update` / `host.plugin_uninstall` / `host.plugin_switch`）、外部 MCP 增改删与主题来源保存（`mcp.save` / `mcp.remove` / `mcp.topic_save`）、Skill 安装/全局开关（`skills.install` / `skills.switch`）、共同规则与成员人设替换（`members.prompt_set`，`edit: "rules"` 改全员共同规则 / `edit: "persona"` 改单成员人设）与全局配置（`host.config_set`）均须带 `why` 提请机主审批。
