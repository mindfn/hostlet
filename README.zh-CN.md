<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/brand/hostlet-lockup-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/brand/hostlet-lockup-light.svg">
    <img alt="Hostlet" src="./docs/assets/brand/hostlet-lockup-light.svg" width="220">
  </picture>
</p>

<h3 align="center">告别零散对话，一切归于主题。</h3>

<p align="center">
  让本机的多个 Agent CLI 在同一个主题里分工。讨论、文件和决定都留在一起。
</p>

<p align="center">
  <a href="#前-5-分钟双模型实战"><strong>5 分钟双模型实战</strong></a> ·
  <a href="#命令行安装">Linux 与命令行</a> ·
  <a href="https://hostlet.dev/?lang=zh">官网</a> ·
  <a href="https://github.com/mindfn/Hostlet-plugins">官方插件仓</a> ·
  <a href="./README.md">English</a>
</p>

## [下载桌面版 · macOS DMG / Windows EXE](https://github.com/mindfn/hostlet/releases/latest)

在 **Assets** 中按文件名末尾选择安装包。Apple 芯片 Mac 选 `-arm64.dmg`，Intel Mac 选 `-x64.dmg`，Windows x64 选 `-x64.exe`。桌面版自带 Node.js 24，启动后直接打开控制台。

**首次打开**时，只有确认安装包来自本仓库且可信，才按以下步骤放行。

- **macOS**（ad hoc 签名，未经公证）打开 DMG，将 Hostlet 拖入「应用程序」并尝试打开。若系统无法验证开发者，前往[系统设置 → 隐私与安全性 → 仍要打开](https://support.apple.com/zh-cn/102445)。
- **Windows**（未签名）运行 EXE。若 SmartScreen 提示无法识别应用且提供放行选项，点[更多信息 → 仍要运行](https://learn.microsoft.com/zh-cn/windows/apps/package-and-deploy/publish-first-app#step-6-handle-smartscreen-for-new-apps)。

## 前 5 分钟双模型实战

让一个模型写读书会议程，再让另一个模型直接修改同一份文件。请先在本机装好并登录两个 Agent CLI。这里用 Claude Code 和 Codex 演示。

1. 打开 **设置 → 成员 → 添加成员**，选 Claude Code 并保存。再用同样的方法添加 Codex。
2. 点 **新主题**，输入 `@`，**从菜单里选中 Claude Code 对应的成员**，再粘贴并发送下面这段话。粘贴的 `@名字` 只是普通文字。

   > 请为读书会写一份 30 分钟的议程，保存到 artifacts/agenda.md。安排三段讨论，每段列出用时和一个问题。

3. 等第一位成员完成后，在**同一个主题**里输入 `@`，选中 Codex 对应的成员，发送下面这段话。

   > 请读 artifacts/agenda.md，缩短讨论时间，在最后留出 5 分钟投票。直接修改原文件，并列出各段用时，确认总计 30 分钟。

4. 打开 **概览 → 产物 → agenda.md**，核对讨论共 25 分钟、投票 5 分钟。两位成员的回复和这份文件都保留在主题里。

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

- **随时接着做。** 每个主题都有摘要、文件夹和工作台。相关主题可以组织成树，需要时再引用项目目录。
- **围绕同一份产物协作。** 多个 Agent CLI 可以在同一主题里分工。直接打开 Markdown、图表、PDF、Office 文件或音视频，选中具体内容写批注，成员可以回到原处查看。
- **工作记录保存在本机。** 文件和 SQLite 数据库都在本机。无需注册 Hostlet 云账号，各 CLI 沿用自己的模型服务和登录凭据。
- **按需扩展工作台。** 插件通过 `entry.op` 和 PDL 添加工具与视图。参见[插件列表](#内置核心与官方外部插件)和[安全边界](./SECURITY.md)。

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

可选适配器 **Devin**（`@hostlet-plugins/adapter-devin`）与零模型测试适配器 **Echo**（`@hostlet-plugins/adapter-echo`）位于官方外部插件仓 [`mindfn/Hostlet-plugins`](https://github.com/mindfn/Hostlet-plugins)。

---

## 命令行安装

Linux 用户，或希望在 macOS、Windows 上用浏览器打开控制台的用户，请先安装 [Node.js 24 或更高版本](https://nodejs.org/) 和 npm。若桌面版使用同一数据目录，请先从托盘退出桌面版，再启动命令行版。

### 方式 1：通过 npm 一行安装（三端通用）

**macOS & Linux**

```sh
npm install -g hostlet && hostlet
```

**Windows PowerShell**（兼容 PowerShell 5.1 默认执行策略）

```powershell
npm.cmd install -g hostlet; if ($LASTEXITCODE -eq 0) { hostlet.cmd }
```

在本机浏览器打开 <http://127.0.0.1:4170>，然后[添加成员，开始双模型实战](#前-5-分钟双模型实战)。

- 用 `hostlet --version` 查看已安装版本。
- 用 `hostlet doctor`（Windows 用 `hostlet.cmd doctor`）在临时目录和空闲回环端口独立自检。
- 如需改端口，在 `~/.hostlet/.env`（Windows 为 `%USERPROFILE%\.hostlet\.env`）中设置 `HOSTLET_PORT=4190`，重启命令行版。

<details>
<summary>其他命令行启动方式（发布脚本、压缩包、源码或 AI 助手）</summary>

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

</details>

> 工作台内置终端可选依赖 `node-pty`。即使本机无法编译原生模块，Hostlet 其余所有功能仍正常运行。

---

## 内置核心与官方外部插件

Hostlet 保持核心克制，将具体领域工作流外置为可热插拔外部插件。

**宿主内置能力**：
- 层级主题树（归档、回收站与撤销、按楼回复线程、选项卡与审批卡、回合重试与恢复）
- 文件、产物区（`artifacts/`）、外部项目目录引用（`refs`）、多格式内置查看器（Markdown / Mermaid / 数学公式、PDF、Office、表格、音视频）与划词批注
- 内置工作台与基础插件：`plans`（规划与验收看板）、`signals`（RSS/Atom 信号订阅）、`schedule`（定时与提醒）、`memory`（可插拔跨主题记忆检索）、`terminal`、`skills`、`mcp` 与 `model-profiles`

**官方外部插件（[mindfn/Hostlet-plugins](https://github.com/mindfn/Hostlet-plugins)）**：
在控制台「**设置 → 扩展能力**」中直接从官方插件目录（[`hostlet.dev/plugins.json`](https://hostlet.dev/plugins.json)）一键安装，或输入 `@hostlet-plugins/<id>` 从 npm 在线安装并实时热重载；开发调试时也支持从本地目录或 `.tgz` 安装：
- [手机远程接入](#用手机访问) — 配对手机或将 Hostlet 添加到主屏幕。
- `@hostlet-plugins/software-dev` — 多 Agent 跨模型系列盲审、签名门禁与快进合入工作流
- `@hostlet-plugins/browser` — 共享常驻 Playwright 无头浏览器池，按主题自动隔离标签页
- `@hostlet-plugins/github` — 在主题中直接跟踪 GitHub 仓库、PR 与 Issue
- `@hostlet-plugins/travel` — 接入真实地图与天气的结构化行程规划、5 泳道日程与手机地图导出
- `@hostlet-plugins/voice` — 本地 / 云端语音转写（带自定义术语校准）与朗读输出
- `@hostlet-plugins/memory-atlas` — 可选认知图谱记忆，含本地语义检索
- `@hostlet-plugins/feishu` 与 `@hostlet-plugins/weixin` — 把飞书 / 微信会话桥接到本地 Hostlet 主题
- `@hostlet-plugins/adapter-devin` 与 `@hostlet-plugins/adapter-echo` — 可选 Devin ACP 适配器与零模型 Echo 测试适配器
- `@hostlet-plugins/computer-use` — 可选的 macOS 桌面查看与机主逐批批准的键鼠操作插件

想自己写一个插件？参见 [hostlet.dev](https://hostlet.dev/?lang=zh) 与 [CONTRIBUTING.md](./CONTRIBUTING.md)，或直接使用 [`mindfn/Hostlet-plugins`](https://github.com/mindfn/Hostlet-plugins) 中的起始模板和 AI 插件开发 Skill。

---

## 用手机访问

在 **设置 → 扩展能力** 中从官方目录选择或按 npm 包名安装 `@hostlet-plugins/remote-access`。打开 **设置 → 远程接入**，按[插件指南](https://github.com/mindfn/Hostlet-plugins/blob/main/remote-access/README.md)配置通道、配对或迁移。仍使用内置网关的用户，请先安装插件并确认手机能连接，再升级 Hostlet。

**配对设备拥有完整机主权限。** 只配对自己控制的设备。

## 安全与控制边界

- 桌面版使用私有套接字或命名管道。命令行版默认监听 `127.0.0.1:4170`，本机回环控制台免配对。请勿将宿主端口直接开放到公网。
- 远程访问由按需安装的远程接入插件验证设备凭据。请使用专用 HTTPS 域名，丢失设备后及时吊销。
- 所有写操作 `/api/` 接口强制校验宿主自身 `Origin` 头。
- 成员与 Agent 发起的高影响宿主操作需要机主在结构化审批卡上明确批准，代码合入支持跨模型系列独立会签。
- 外部插件以受信任的本机 Node.js 代码运行在宿主进程内（并非系统级沙箱），请仅安装来源可信的插件。
- API 密钥与托管账号凭据默认保存在本机数据目录下的 `secrets/`，仅在适配器边界注入。

完整威胁模型与披露约定见 [SECURITY.md](./SECURITY.md)。

---

## 数据目录、架构文档与参与贡献

- **请备份整个数据目录**，包括 `hostlet.db`、插件数据和凭据。新装默认使用 `~/.hostlet/`，Windows 安装时可以另选目录。命令行版可用 `--home <dir>` 或 `HOSTLET_HOME` 指定目录。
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
