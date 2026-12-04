<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/brand/hostlet-lockup-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/brand/hostlet-lockup-light.svg">
    <img alt="Hostlet" src="./docs/assets/brand/hostlet-lockup-light.svg" width="220">
  </picture>
</p>

<h3 align="center">No more stray chats. Just Topics.</h3>

<p align="center">
  A local host where your agent CLIs collaborate around topics, artifacts, and pluggable workbenches.
</p>

<p align="center">
  <a href="https://hostlet.dev">Website (hostlet.dev)</a> ·
  <a href="https://github.com/mindfn/hostlet/releases">Releases</a> ·
  <a href="https://github.com/mindfn/hostlet-plugins">Official Plugins</a> ·
  <a href="#中文上手">中文上手</a> ·
  <a href="./SECURITY.md">Security</a> ·
  <a href="./CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <img alt="Hostlet workspace walkthrough: topic tree, multi-agent threads, Mermaid artifact viewer, and dark mode" src="./site/assets/demo/hostlet-demo.gif" width="900">
</p>

<details>
<summary>High-resolution workspace screenshots (auto-switches Light / Dark with GitHub theme)</summary>
<br>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./site/assets/demo/workbench-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="./site/assets/demo/workbench-light.png">
    <img alt="Hostlet three-pane workspace with Mermaid artifact viewer" src="./site/assets/demo/workbench-light.png" width="900">
  </picture>
</p>
</details>

---

## Why Hostlet?

Most AI tools trap you inside ephemeral chat boxes or lock you into a single vendor and a single Git repo. **Hostlet** flips the center of gravity:

- **Topics & Artifacts First** — Every topic is a node in a tree with its own summary, files/works, built-in viewers (Markdown with Mermaid/math, PDF, Office, spreadsheets, media), selection annotations, and pluggable workbenches. Chat steps back into a collaboration component; project folders become optional references (`refs`).
- **Bring Your Own Agent CLIs** — Run Claude Code, Codex, Gemini (`agy`), Kimi, opencode, and generic ACP clients inside one local host using your own subscriptions or API keys (with optional external adapter plugins such as Devin and Echo). Let different model families implement, cross-review, and hand off work in the same topic.
- **Host + let (Small Core, Explicit Boundaries)** — Hostlet keeps a deliberately thin microkernel with a single declarative operation interface (`entry.op`). Plugins and agents can extend almost any workflow, **but only do what the host explicitly lets them do**—guarded by loopback isolation, Origin checks, and human approval / multi-member signature cards.
- **Local-First & File-Backed** — Everything lives as plain files under `~/.hostlet/` with a rebuildable SQLite index (`hostlet.db`). No cloud account, no vendor lock-in.

| Dimension | Traditional Chat UIs | Single-Repo Coding Wrappers | **Hostlet** |
|---|---|---|---|
| Primary unit | Ephemeral chat thread | One Git repo / worktree | **Topic tree + artifacts + workbenches** |
| Models & CLIs | Single vendor or raw API proxy | Usually 1–2 coding tools | **5 built-in CLI adapters + generic ACP + external adapter plugins** |
| Scope | Q&A chat | Coding only | **Software dev, research, travel, personal ops via hot-reload plugins** |
| Extensibility | Custom forks / fragile hooks | Hardcoded workflows | **Thin microkernel + declarative `entry.op` & PDL plugins** |
| Data ownership | Cloud SaaS | Scattered local logs | **Plain files in `~/.hostlet/` + rebuildable SQLite index** |

---

## Built-in Agent CLI Adapters

Install and sign in to any CLI you already use on your machine, then add members in **Settings → Members**:

| Adapter | CLI / Client | Auth / Keys | Highlights |
|---|---|---|---|
| `claude` | Claude Code | Local sign-in or `anthropic` key | Tool streaming, quota probing |
| `codex` | OpenAI Codex | Local sign-in or `openai-responses` key | Mid-turn steer/append, quota probing |
| `agy` | Gemini (Antigravity) | Local sign-in (`agy acp`) | Mid-turn supersede, quota probing |
| `kimi` | Kimi Code CLI | Local sign-in or `openai` / `anthropic` key | Quota probing, `.kimi-code/skills` |
| `opencode` | opencode | Local config or multi-protocol API key | OpenAI / Anthropic / Gemini provider bridging |
| `acp` | Generic ACP | Custom ACP clients configured in Settings | Connect any ACP-compatible agent CLI |

Optional adapters such as **Devin** (`adapter-devin`) and the zero-model **Echo** test adapter (`adapter-echo`) are available as external plugins in [`mindfn/hostlet-plugins`](https://github.com/mindfn/hostlet-plugins).

---

## Quick Start

Requires **Node.js 24 or newer** with npm ([nodejs.org](https://nodejs.org/)).

### Option 1: Install from npm (macOS / Linux / Windows)

**macOS & Linux**

```sh
npm install -g hostlet && hostlet
```

**Windows PowerShell** (works on PowerShell 5.1 under the default execution policy)

```powershell
npm.cmd install -g hostlet; if ($LASTEXITCODE -eq 0) { hostlet.cmd }
```

*(Verify anytime with `hostlet doctor` / `hostlet.cmd doctor`.)*

### Option 2: Install from GitHub Releases (One-Line Installer or Tarball)

Install the latest public release directly from [GitHub Releases](https://github.com/mindfn/hostlet/releases) without Git or a source checkout:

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

You can also download `install.sh` / `install.ps1` (or an adjacent `hostlet.tgz`) from Releases and pass a local archive path, URL, or npm package spec:

```sh
sh ./install.sh ./hostlet.tgz
# or directly:
npm install --global ./hostlet.tgz
hostlet
```

### Option 3: Run from Source

```sh
git clone https://github.com/mindfn/hostlet.git
cd hostlet
npm install
npm start
```

> Node 24+ runs Hostlet's TypeScript source directly with `--conditions=source`—no build step needed during local development.

### Option 4: Ask Your AI CLI to Install It

Paste this prompt into Claude Code, Codex, Gemini, or any coding CLI you already have installed:

> Install Hostlet (`npm install -g hostlet`, requires Node.js 24+), run `hostlet doctor` to verify the installation, and start `hostlet` on `http://127.0.0.1:4170`.

### First 2 Minutes

1. Open **`http://127.0.0.1:4170`** in your browser on the same machine.
2. Go to **Settings → Members** (`设置 → 成员`):
   - Add a real member for any CLI already installed and signed in on your machine (e.g. Claude Code, Codex, Gemini, Kimi, opencode, or generic ACP), or install the external **Echo** (`adapter-echo`) plugin to test without a model.
3. Create a topic, attach a reference folder if needed, and mention a member (e.g. `@claude hello`).
4. Useful CLI commands:
   - `hostlet --version` — print the installed package version.
   - `hostlet doctor` — verify startup using a temporary home directory and a free loopback port.
   - Change port via `HOSTLET_PORT=4180 hostlet` (or persist `HOSTLET_PORT=4180` in `~/.hostlet/.env` / `%USERPROFILE%\.hostlet\.env`).

> The optional workbench terminal uses `node-pty`. If native compilation is unavailable on your machine, the rest of Hostlet continues working normally.

### Upgrading Existing Hosts with Devin or Echo Members

`adapter-devin` and `adapter-echo` moved out of the host core into [`mindfn/hostlet-plugins`](https://github.com/mindfn/hostlet-plugins). If your existing host has enabled `devin` or `echo` members, pre-install the external packages **before** switching to a host build without those built-ins (or install them right after restart before sending messages to those members) so delivery and existing sessions continue without interruption:

```sh
git clone https://github.com/mindfn/hostlet-plugins.git
```

1. Ensure your running host already exports `hostlet/adapter-kit` (for example commit `f5b5ad4b` or any release that keeps the built-ins while exporting `hostlet/adapter-kit`).
2. In **Settings → Extensions** (`设置 → 扩展能力`), install `hostlet-plugins/adapter-devin` and/or `hostlet-plugins/adapter-echo` from directory (or run `npm pack` inside each plugin directory and upload the `.tgz`), choosing **override** (`replace: true`) if a bundled copy is still present.
3. Upgrade and restart Hostlet. Both external plugins start immediately on first boot and resume saved member sessions.

---

## 中文上手

需要 **Node.js 24 及以上版本** 和 npm（[下载 Node.js](https://nodejs.org/)）。

1. **一行安装与启动**：
   - **npm（推荐）**：
     - **macOS / Linux**：`npm install -g hostlet && hostlet`
     - **Windows PowerShell**：`npm.cmd install -g hostlet; if ($LASTEXITCODE -eq 0) { hostlet.cmd }`（兼容 PowerShell 5.1 默认执行策略）
   - **GitHub Releases 一行脚本**：
     - **macOS / Linux**：`curl -fsSL https://github.com/mindfn/hostlet/releases/latest/download/install.sh | sh && hostlet`
     - **Windows PowerShell**：`irm https://github.com/mindfn/hostlet/releases/latest/download/install.ps1 | iex; if ($? -and $LASTEXITCODE -eq 0) { hostlet.cmd }`
   - **源码运行**：`git clone https://github.com/mindfn/hostlet.git && cd hostlet && npm install && npm start`。
2. **打开控制台**：在浏览器访问 `http://127.0.0.1:4170`。进「**设置 → 成员**」添加本机已登录的 CLI 成员（Claude Code / Codex / Gemini / Kimi / opencode / 通用 ACP 等），或按需从外部插件仓安装 Devin / Echo 测试适配器。
3. **常用命令**：`hostlet --version` 查看版本；`hostlet doctor` 用临时目录与空闲端口做启动自检；在 `~/.hostlet/.env`（Windows 为 `%USERPROFILE%\.hostlet\.env`）写 `HOSTLET_PORT=4180` 可固定端口。
4. **升级**：按 `Ctrl+C` 停止宿主，重跑新版本安装脚本后再启动，所有主题与配置都保存在 `~/.hostlet/` 中。
   - **已有 Devin / Echo 成员的存量升级**：`adapter-devin` 与 `adapter-echo` 已迁入外部插件仓 [`mindfn/hostlet-plugins`](https://github.com/mindfn/hostlet-plugins)。若当前宿主已有启用中的 Devin 或 Echo 成员，请先在已导出 `hostlet/adapter-kit` 的过渡版本（如 `f5b5ad4b`）上克隆插件仓，并在「**设置 → 扩展能力**」从目录（或先在插件目录执行 `npm pack` 后上传 `.tgz`）**覆盖安装** `adapter-devin` / `adapter-echo`，然后再升级重启到移除内置的新版本，即可首启直接拉起外置包并续接原会话（若直接升级，需在向旧成员投递前先补装对应外置包）。

---

## Built-in Core & Official External Plugins

Hostlet keeps core orchestration small and pushes domain workflows into hot-reloadable external plugins.

**Included in the host**:
- Hierarchical topic tree (archive, trash & undo, per-floor threads, structured choice/approval cards, turn retry & recovery)
- Files, artifacts (`artifacts/`), referenced project directories (`refs`), built-in viewers (Markdown/Mermaid/math, PDF, Office, spreadsheets, media), and selection annotations
- Built-in workbenches & plugins: `plans` (planning & acceptance board), `signals` (RSS/Atom feeds), `schedule` (cron & reminders), `memory` (pluggable cross-topic memory & search), `terminal`, `skills`, `mcp`, and `model-profiles`

**Official external plugins ([mindfn/hostlet-plugins](https://github.com/mindfn/hostlet-plugins))**:
Install from a local directory or `.tgz` archive in **Settings → Extensions** (`设置 → 扩展能力`), with live hot-reload:
- `software-dev` — Multi-agent code review, cross-family signing gates, and fast-forward merge workflow
- `browser` — Shared Playwright browser pool with per-topic tab isolation
- `github` — Track GitHub PRs, Issues, and repositories directly in topics
- `travel` — Structured itinerary planning with real maps, weather, 5-lane schedule board, and mobile map export
- `voice` — Local/cloud dictation with custom glossary calibration and read-aloud TTS
- `memory-atlas` & `memory-embed` — Optional cognitive graph and local semantic vector memory engines
- `feishu` & `weixin` — Bridge Hostlet topics to Feishu / WeChat chats
- `adapter-devin` & `adapter-echo` — Optional Devin ACP client adapter and zero-model Echo test adapter

Want to build your own plugin? See [hostlet.dev](https://hostlet.dev) and [CONTRIBUTING.md](./CONTRIBUTING.md), or copy the starter template and AI plugin-authoring Skill in [`mindfn/hostlet-plugins`](https://github.com/mindfn/hostlet-plugins).

---

## Security & Control Boundaries

Hostlet has **no built-in login** and binds to `127.0.0.1:4170` by default.
- Keep it on loopback—do not expose it directly on a LAN or the public internet.
- Every mutating `/api/` request enforces the host's own `Origin` header.
- Sensitive host operations require explicit human approval cards or cross-family verification.
- API keys and account credentials live locally under `~/.hostlet/secrets/` and are injected at the adapter boundary.

Read the full threat model and disclosure policy in [SECURITY.md](./SECURITY.md).

---

## Data Layout, Architecture & Contributing

- **Data directory**: `~/.hostlet/` (override with `--home <dir>` or `HOSTLET_HOME`) holds `settings.json`, `members.json`, `topics/`, `prompts/`, `plugins/`, `secrets/`, `logs/`, and the rebuildable `hostlet.db`.
- **Architecture docs**: [docs/topic-design.md](./docs/topic-design.md) & [docs/host-design.md](./docs/host-design.md)
- **Contributing (humans & Coding Agents)**: [CONTRIBUTING.md](./CONTRIBUTING.md) · [AGENTS.md](./AGENTS.md)
- **Verification checks**: `npm run typecheck`, `npm test`, `node --conditions=source src/main.ts --home <dir> --check`
- **Packaging & releases**: `npm pack` builds the host and SDK with the web console and adapter kit; CI exercises the packed archive on Linux, macOS, and Windows, and pushing a matching `v<version>` tag (or running the **Release** workflow) publishes the verified tarball and installers to GitHub Releases.

## License

[MIT](./LICENSE)
