<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/brand/hostlet-lockup-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/brand/hostlet-lockup-light.svg">
    <img alt="Hostlet" src="./docs/assets/brand/hostlet-lockup-light.svg" width="220">
  </picture>
</p>

<h3 align="center">告别零散对话，一切归于主题。</h3>

<p align="center">
  把你本机已有的 Agent CLI 收进同一个本地宿主，围绕主题树、产物与可热插拔工作台协同工作。
</p>

<p align="center">
  <a href="https://hostlet.dev/?lang=zh">官网 (hostlet.dev)</a> ·
  <a href="https://github.com/mindfn/hostlet/releases">Releases</a> ·
  <a href="https://github.com/mindfn/hostlet-plugins">官方插件仓</a> ·
  <a href="./README.md">English</a> ·
  <a href="./SECURITY.md">安全边界</a> ·
  <a href="./CONTRIBUTING.md">参与贡献</a>
</p>

<p align="center">
  <img alt="Hostlet 三栏工作台实机演练：主题树、多 Agent 协作楼、Mermaid 产物渲染与深色模式" src="./site/assets/demo/hostlet-demo.gif" width="900">
</p>

<details>
<summary>高清三栏工作台截图（自动随 GitHub 亮/暗主题切换）</summary>
<br>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./site/assets/demo/workbench-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="./site/assets/demo/workbench-light.png">
    <img alt="Hostlet 三栏工作台与 Mermaid 产物查看器" src="./site/assets/demo/workbench-light.png" width="900">
  </picture>
</p>
</details>

---

## 为什么选择 Hostlet？

大多数 AI 工具把你困在聊完就散的对话框里，或者把你锁死在单一厂商和单一代码仓中。**Hostlet** 把重心反过来：

- **主题与产物坐中间，聊天退回协作组件** — 每个主题是树上的一个持久节点，自带摘要、产物目录、内置多格式查看器（Markdown / Mermaid / 数学公式、PDF、Office、表格、音视频）、划词批注和可插拔工作台；项目目录退为可选引用（`refs`）。
- **汇聚你已订阅的所有 Agent CLI** — 在同一个本地宿主里直接接入 Claude Code、Codex、Gemini（`agy`）、Kimi、opencode 和通用 ACP 客户端（并可通过外部插件扩展 Devin、Echo 等），让不同模型家族在同一主题里分工实现、跨系列盲审与接力交接。
- **Host + let（克制微核，明确边界）** — 宿主只保留极薄微核与单一声明接口（`entry.op`）。默认仅监听本机回环、写接口校验 `Origin`，成员与 Agent 发起的敏感宿主操作由机主审批卡或多成员会签把关；外部插件以受信任的本机 Node.js 代码按契约自由扩展（详见 [SECURITY.md](./SECURITY.md)）。
- **本地优先、透明落盘** — 主题、摘要、产物与密钥以明文文件保存在本机 `~/.hostlet/`，SQLite（`hostlet.db`）同时持久化索引、回合与投递状态（备份时请一并保留 `hostlet.db`）。无云端账号，无厂商绑定。

| 维度 | 传统聊天界面 | 单仓编码包装器 | **Hostlet** |
|---|---|---|---|
| 核心组织单位 | 用完即散的聊天记录 | 单个 Git 仓库 / worktree | **主题树 + 产物 + 可塑工作台** |
| 模型与 CLI | 单一厂商或裸 API 代理 | 通常仅 1–2 个编码工具 | **5 个内置 CLI 适配器 + 通用 ACP + 外置适配器插件** |
| 适用场景 | 问答聊天 | 仅限写代码 | **软件开发、调研、旅行、个人事务（热插拔插件）** |
| 可扩展性 | 魔改源码 / 脆弱脚本 | 硬编码工作流 | **极薄微核 + 声明式 `entry.op` 与 PDL 插件** |
| 数据归属 | 云端 SaaS | 散落各处的本地日志 | **`~/.hostlet/` 明文文件 + SQLite（`hostlet.db`）** |

---

## 内置 Agent CLI 适配器

只需在本机安装并登录你已经在用的 CLI，再进入控制台「**设置 → 成员**」添加即可：

| 适配器 | CLI / 客户端 | 认证方式 | 特性 |
|---|---|---|---|
| `claude` | Claude Code | 本机登录或 `anthropic` 密钥 | 工具流输出、额度探测 |
| `codex` | OpenAI Codex | 本机登录或 `openai-responses` 密钥 | 运行中插话 / 追加、额度探测 |
| `agy` | Gemini (Antigravity) | 本机登录（`agy acp`） | 运行中覆盖接续、额度探测 |
| `kimi` | Kimi Code CLI | 本机登录或 `openai` / `anthropic` 密钥 | 额度探测、`.kimi-code/skills` |
| `opencode` | opencode | 本地配置或多协议 API 密钥 | OpenAI / Anthropic / Gemini 协议桥接 |
| `acp` | 通用 ACP | 在设置中登记任意 ACP 客户端 | 接入所有兼容 ACP 协议的 Agent CLI |

可选适配器 **Devin**（`@hostlet-plugins/adapter-devin`）与零模型测试适配器 **Echo**（`@hostlet-plugins/adapter-echo`）位于官方外部插件仓 [`mindfn/hostlet-plugins`](https://github.com/mindfn/hostlet-plugins)。

---

## 快速上手

需要 **Node.js 24 及以上版本** 与 npm（[下载 Node.js](https://nodejs.org/)）。

### 方式 1：通过 npm 一行安装（推荐，三端通用）

**macOS & Linux**

```sh
npm install -g hostlet && hostlet
```

**Windows PowerShell**（兼容 PowerShell 5.1 默认执行策略）

```powershell
npm.cmd install -g hostlet; if ($LASTEXITCODE -eq 0) { hostlet.cmd }
```

*（可随时运行 `hostlet doctor` / `hostlet.cmd doctor` 做独立自检。）*

### 方式 2：通过 GitHub Releases 一行脚本或离线包安装

无需 Git 或源码检出，直接从 [GitHub Releases](https://github.com/mindfn/hostlet/releases) 安装最新公开版：

**macOS & Linux**

```sh
curl -fsSL https://github.com/mindfn/hostlet/releases/latest/download/install.sh | sh
hostlet
```

**Windows PowerShell**

```powershell
irm https://github.com/mindfn/hostlet/releases/latest/download/install.ps1 | iex
hostlet.cmd
```

也可以先下载 `install.sh` / `install.ps1` 或同目录的 `hostlet.tgz` 离线安装：

```sh
sh ./install.sh ./hostlet.tgz
# 或直接用 npm 安装离线包：
npm install --global ./hostlet.tgz
hostlet
```

### 方式 3：从源码直接启动

```sh
git clone https://github.com/mindfn/hostlet.git
cd hostlet
npm install
npm start
```

> Node.js 24+ 通过 `--conditions=source` 直接运行 TypeScript 源码，本地开发无需预先编译。

### 方式 4：让你的 AI CLI 帮你装

把下面这段话直接发给本机已装的 Claude Code、Codex、Gemini 或其他 Coding CLI：

> 安装 Hostlet（`npm install -g hostlet`，需 Node.js 24+），运行 `hostlet doctor` 确认自检通过，然后在 `http://127.0.0.1:4170` 启动 `hostlet`。

### 前 2 分钟上手

1. 在本机浏览器打开 **`http://127.0.0.1:4170`**。
2. 进入「**设置 → 成员**」：
   - 为本机已登录的任意 CLI 添加成员（Claude Code / Codex / Gemini / Kimi / opencode / 通用 ACP），或先在「**设置 → 扩展能力**」一键安装 **`@hostlet-plugins/adapter-echo`** 零模型试跑。
3. 新建一个主题，按需挂载项目参考目录，用 `@成员名` 发一条消息即可开始协作。
4. 常用 CLI 命令：
   - `hostlet --version` — 查看已安装版本。
   - `hostlet doctor` — 用临时目录与随机空闲端口做完整启动自检。
   - 修改端口：`HOSTLET_PORT=4180 hostlet`（或写入 `~/.hostlet/.env`，Windows 为 `%USERPROFILE%\.hostlet\.env`）。

> 工作台内置终端可选依赖 `node-pty`。即使本机无法编译原生模块，Hostlet 其余所有功能仍正常运行。

---

## 内置核心与官方外部插件

Hostlet 保持核心克制，将具体领域工作流外置为可热插拔外部插件。

**宿主内置能力**：
- 层级主题树（归档、回收站与撤销、按楼回复线程、选项卡与审批卡、回合重试与恢复）
- 文件、产物区（`artifacts/`）、外部项目目录引用（`refs`）、多格式内置查看器（Markdown / Mermaid / 数学公式、PDF、Office、表格、音视频）与划词批注
- 内置工作台与基础插件：`plans`（规划与验收看板）、`signals`（RSS/Atom 信号订阅）、`schedule`（定时与提醒）、`memory`（可插拔跨主题记忆检索）、`terminal`、`skills`、`mcp` 与 `model-profiles`

**官方外部插件（[mindfn/hostlet-plugins](https://github.com/mindfn/hostlet-plugins)）**：
在控制台「**设置 → 扩展能力**」中直接从官方插件目录（[`hostlet.dev/plugins.json`](https://hostlet.dev/plugins.json)）一键安装，或输入 `@hostlet-plugins/<id>` 从 npm 在线安装并实时热重载；开发调试时也支持从本地目录或 `.tgz` 安装：
- `@hostlet-plugins/remote-access` — [手机远程接入与主屏 PWA](#用手机访问)，支持 Cloudflare 隧道、可信局域网或自备 HTTPS 服务器
- `@hostlet-plugins/software-dev` — 多 Agent 跨模型系列盲审、签名门禁与快进合入工作流
- `@hostlet-plugins/browser` — 共享常驻 Playwright 无头浏览器池，按主题自动隔离标签页
- `@hostlet-plugins/github` — 在主题中直接跟踪 GitHub 仓库、PR 与 Issue
- `@hostlet-plugins/travel` — 接入真实地图与天气的结构化行程规划、5 泳道日程与手机地图导出
- `@hostlet-plugins/voice` — 本地 / 云端语音转写（带自定义术语校准）与朗读输出
- `@hostlet-plugins/memory-atlas` — 可选认知图谱记忆，含本地语义检索
- `@hostlet-plugins/feishu` 与 `@hostlet-plugins/weixin` — 把飞书 / 微信会话桥接到本地 Hostlet 主题
- `@hostlet-plugins/adapter-devin` 与 `@hostlet-plugins/adapter-echo` — 可选 Devin ACP 适配器与零模型 Echo 测试适配器
- `@hostlet-plugins/computer-use` — 可选的 macOS 桌面查看与机主逐批批准的键鼠操作插件

想自己写一个插件？参见 [hostlet.dev](https://hostlet.dev/?lang=zh) 与 [CONTRIBUTING.md](./CONTRIBUTING.md)，或直接使用 [`mindfn/hostlet-plugins`](https://github.com/mindfn/hostlet-plugins) 中的起始模板和 AI 插件开发 Skill。

---

## 用手机访问

**正在使用内置版时，先覆盖安装，再升级宿主。** 在本机控制台安装同名插件，确认原通道恢复、已配对设备仍可访问后再升级。切换可能短暂断线。保持原 Home 和访问地址，插件会沿用 `data/remote-access/` 中的设置和配对记录。若已先升级，可从本机补装。

1. 在本机控制台进入「**设置 → 扩展能力**」，从官方插件目录或按 npm 包名一键安装 `@hostlet-plugins/remote-access`（本地开发时也可选择 [hostlet-plugins](https://github.com/mindfn/hostlet-plugins) 仓库的 `remote-access` 目录或上传其 `npm pack` 离线包）。启用后打开 **设置 → 远程接入**。新装默认关闭通道，在「服务」中设置网关端口（默认 4180）和可选的接入口令。网关只保存口令的 scrypt 加盐摘要。不要将隧道指向宿主的 4170 端口。
2. 选择一种通道。
   - **Cloudflare** 需要在电脑上安装 [cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/)，并确认宿主可以从 PATH 找到它。第一次使用点 **立即登录**，在工作台终端打开的浏览器里选择要用的域名；要用另一个域名就点 **授权其他域名**，每个域名单独授权。**指向隧道的子域** 列出已授权域名里所有指向 Cloudflare 隧道的记录：本机有凭据的子域点连接图标即可沿用，先停掉原来运行这条隧道的服务；任何一条都可以点删除，插件删掉这条 DNS 记录，没有别的子域再用这条隧道时一并删除隧道和本机凭据，正在连接的子域不能删。要新建，就在 **新建子域** 填一个子域名，确认后插件创建隧道并添加 DNS 记录。只允许子域，不会占用域名根，也不会改写已有的 DNS 记录。
   - **局域网**：选一个本机局域网地址，网关直接监听它，同一网络里的手机用 `http://地址:端口` 访问（仍需配对）。走明文 HTTP，只适合可信的家庭或办公网络，手机上不能离线打开。
   - **公网服务器**：已有 nginx/Caddy 反代时，可只用 SSH 反向转发。如需自动部署，准备一台能 SSH 登录、80 和 443 端口对公网开放的空白 Linux 服务器，填一行能免密码登录它的命令（如 `ssh my-server`）。插件经这条命令安装 Caddy、用 `<IP>.sslip.io` 域名申请 HTTPS 证书，再用 SSH 反向转发把服务器接回本机网关。需要 root 或免密码 sudo；80、443 端口被占用时不会动服务器。「移除服务器配置」只删插件加的 Caddy 站点。
3. 点 **生成接入二维码**，弹窗左边是二维码，右边是 8 位配对码。二维码只含配对页地址。手机扫码打开 `/pair`，手输配对码和已设置的口令。配对码有效期 5 分钟，使用一次、输错 5 次或更换后失效；手机配对成功后弹窗自动关闭。手机上推荐先按页面里带图标的步骤添加到主屏幕，再从主屏幕图标打开、输入配对码；也可以直接在浏览器里配对。
4. 在同一页查看设备或吊销，吊销会断开该设备的事件流。停止通道时远程连接会断开，云端隧道和 DNS 保留。重新启动通道需要在电脑上操作。

**配对设备具有完整机主权限**，包括使用终端、登录账号、配对和吊销其他设备。请只配对自己的设备。离线时仅显示重连页，无法读取主题。

## 安全与控制边界

- 默认监听 `127.0.0.1:4170`，本机回环控制台免配对。请勿将宿主端口直接开放到公网。
- 远程访问由按需安装的远程接入插件验证设备凭据。请使用专用 HTTPS 域名，丢失设备后及时吊销。
- 所有写操作 `/api/` 接口强制校验宿主自身 `Origin` 头。
- 成员与 Agent 发起的高影响宿主操作需要机主在结构化审批卡上明确批准，代码合入支持跨模型系列独立会签。
- 外部插件以受信任的本机 Node.js 代码运行在宿主进程内（并非系统级沙箱），请仅安装来源可信的插件。
- API 密钥与账号凭据保存在本机 `~/.hostlet/secrets/`，仅在适配器边界注入。

完整威胁模型与披露约定见 [SECURITY.md](./SECURITY.md)。

---

## 数据目录、架构文档与参与贡献

- **数据目录**：`~/.hostlet/`（可用 `--home <dir>` 或 `HOSTLET_HOME` 覆盖），包含 `settings.json`、`members.json`、`topics/`、`prompts/`、`plugins/`、`secrets/`、`logs/` 与 `hostlet.db`（持久化索引、回合、已读游标与投递状态，备份时请保留整个数据目录含 `hostlet.db`）。
- 同一个数据目录同时只能运行一个宿主，`--check` 也需要独占。宿主运行时可用 `hostlet doctor` 在临时目录独立自检。停机后请保留原处的 `.hostlet.lock`。
- **架构设计文档**：[docs/topic-design.md](./docs/topic-design.md) · [docs/host-design.md](./docs/host-design.md)
- **参与贡献（人类开发者与 Coding Agent）**：[CONTRIBUTING.md](./CONTRIBUTING.md) · [AGENTS.md](./AGENTS.md)
- **本地验证命令**：`npm run typecheck`、`npm test`、`node --conditions=source src/main.ts --home <dir> --check`
- **打包与发版**：`npm pack` 会编译宿主、控制台、SDK 及随包库；CI 会在 Linux / macOS / Windows 三端全量验证，并用同一个包构建安装包。在 `main` 上已通过 CI 的提交推送匹配版本号的 `v<version>` 标签后，GitHub Actions 直接用这些文件创建 GitHub Release，并经 OIDC 发布到 npm。

## 社区与友链

- [GitHub Issues](https://github.com/mindfn/hostlet/issues) — 问题反馈、插件想法与交流
- [LINUX DO](https://linux.do) — 社区友链与开源分享，感谢 LINUX DO 社区对开源项目的支持

## 开源许可

[MIT](./LICENSE)
