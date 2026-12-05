---
name: host-self-sense
description: 需要只读自感知自身身份与宿主运行状态、查看主题已有工作台事件、发现宿主完整插件与 MCP 配置（含当前主题关闭项）或发现官方与社区可安装插件时使用。
---

# 宿主与自身环境自感知

不要盲猜当前环境缺什么能力、用户之前在工作台做过什么，也不要把「当前工具列表里没看到」误判成「宿主没安装或没配置」。先通过 `host_apis`、`host_api_info`、`host_invoke` 调下列**只读**接口核清现状；发现配置与启用能力分开做，探查阶段保持只读。

## 1. 自感知自身身份与协作状态（只读）

- **自身身份与宿主路径**：调 `host.status` 读取当前成员 `you`、`yourAdapter`、当前主题 `topic`、宿主目录 `paths` 与保留策略 `retention`，用来确认自己是谁、使用什么适配器、处于哪个主题（注意 `host.status` **不返回宿主发行版本**）。
- **在跑实例与启动输入分布**：调 `instances.list` 看自己和其他成员在哪些主题运行；调 `instances.start_input` 查看最近一次启动输入的**体量统计及各插件字符数占比**（不返回完整提示词正文）；要查各注入点注册了哪些插件调 `host.hooks`，查成员可用工具列表调 `host.tools`。
- **成员、额度与画像**：调 `members.list` 看成员与适配器，`members.adapter_quota` 查额度余量与重置时间，`profiles.get` 查模型与客户端实测画像。
- **异常与近期事件**：调 `recovery.status` 查近期网络或回合异常恢复状态，`host.events` 查近期配置修改、成员增减与启停记录。

## 2. 查看主题视图与已有工作台事件（只读）

- **只读查看工作台事件与主题布局**：调 `works.log`（只读 `GET`）读取当前主题已有的工作台事件（可按 `resource`、`surface`、`event`、`limit` 筛选）；配合 `topics.get` 查看主题元信息与配置视图（`view`），用 `works.list` 查看产物清单。
- **读写边界**：`works.observe` 会**新增工作台事件**（`POST`），`works.act` 会**向查看器发动作**。只读探查时仅调 `works.log` / `topics.get` / `works.list`，不要调用 `works.observe` 或 `works.act`。
- **如实汇报与禁止臆测**：引用最近事件时须给出**时间与来源**；若没有匹配记录就直接说明**未知**；**不要用历史观察日志去推断用户此刻的活动窗口**。
- **频道与回合状态**：调 `channel.state`、`channel.turns`、`channel.notices` 看当前楼的未读、最近回合耗时/用量与待处理通知。

## 3. 发现宿主完整配置（只读，不改动开关）

当前主题可能关闭了某些插件、Skill 或 MCP，导致它们未出现在本轮工具列表里。例行发现先用轻量清单核对「已安装 / 已配置」与「本主题可用」，不要把「工具列表没有」当成「宿主没有」；默认不读 Skill 正文、完整说明或工具 Schema。

- **主题能力开关**：调 `topics.caps` 读取当前主题的 Skill、外部 MCP、平台工具组与可按主题关闭的插件。返回含 `on`（当前是否可用）、`own`（本主题覆写，`null` 为继承）与 `blockedByPlugin`（因所属插件关闭而不可用），包括已停用项。
- **Skill（含被主题插件开关遮住的随包 Skill）**：调 `skills.list`，参数 `{ "discover": true }`。只返回名称、一句话用途、来源、`enabled` 与可选 `blockedByPlugin`；需要管理来源层级或路径时才省略 `discover`，需要按指引实际使用某个已启用 Skill 时才读其正文。
- **MCP（含已配置但本主题关闭项）**：调 `mcp.list`，参数 `{ "discover": true }`。按当前主题返回有效外部 MCP 与平台工具组的名称、用途和启停状态，不返回工具 Schema；需要来源冲突详情时再查 `mcp.topic_sources`，需要控制台完整工具清单时才省略 `discover`。
- **插件状态与可见配置**：调 `host.plugins` 列出全部核心、内置与外部插件的状态、来源与覆盖标记（`overrides`），包括全局停用或启动失败的已安装插件；调 `host.plugin_detail` 查看单个插件的状态、清单摘要与 `hasConfig`。需要查看具体非密钥配置字段时，调 `host.config` 查询 `plugin:<id>` 作用域。

## 4. 发现官方与社区可安装插件（只读）

- 调 `host.plugin_catalog` 读取宿主配置的插件目录源。成员调用时仅返回去重后的可安装包清单（`plugins: [{ package, name?, description? }]`）以及不可用目录源数量（`unavailable`），不暴露配置中的目录地址或上游错误详情。
- 把目录清单与 `host.plugins` 比对：如果用户需求已有现成插件（例如共享浏览器、GitHub、语音、旅行地图、微信/飞书、额外适配器等），先说明包名与用途，由用户确认后再发起安装审批。

## 5. 启用能力与修改配置（写操作，探查后再单独执行）

发现配置与启用能力分开处理：**探查阶段始终保持只读**，不要在排查过程中顺手改开关。

- **主题级能力开关（`topics.cap_set`，直接生效且影响继承）**：`topics.cap_set` 会直接修改当前主题并影响子主题继承（**不弹审批卡**）；只有在用户明确要求开启或关闭某项能力后，才单独调用它。
- **全局变更与安装（走审批卡）**：插件安装/更新/卸载/全局启停（`host.plugin_install` / `host.plugin_update` / `host.plugin_uninstall` / `host.plugin_switch`）、外部 MCP 增改删与主题来源保存（`mcp.save` / `mcp.remove` / `mcp.topic_save`）、Skill 安装/全局开关（`skills.install` / `skills.switch`）与全局配置（`host.config_set`）均须带 `why` 提请机主审批。
