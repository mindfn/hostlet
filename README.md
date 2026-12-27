<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/brand/hostlet-lockup-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/brand/hostlet-lockup-light.svg">
    <img alt="Hostlet" src="./docs/assets/brand/hostlet-lockup-light.svg" width="220">
  </picture>
</p>

<h3 align="center">No more stray chats. Just Topics.</h3>

<p align="center">
  Run your agent CLIs together on your computer. Each topic keeps its conversation, files, and decisions in one place.
</p>

<p align="center">
  <a href="#your-first-5-minutes-with-two-models"><strong>5-minute walkthrough</strong></a> ·
  <a href="#command-line-setup">Linux &amp; CLI</a> ·
  <a href="https://hostlet.dev">Website</a> ·
  <a href="https://github.com/mindfn/Hostlet-plugins">Official plugins</a> ·
  <a href="./README.zh-CN.md">简体中文</a>
</p>

## [Download for macOS (DMG) or Windows (EXE)](https://github.com/mindfn/hostlet/releases/latest)

Under **Assets**, choose the file ending in `-arm64.dmg` (Apple silicon), `-x64.dmg` (Intel Mac), or `-x64.exe` (Windows x64). The desktop app includes Node.js 24 and opens its own console.

**First launch** — Only continue past a warning if you downloaded Hostlet from this repository and trust the file.

- **macOS** (ad hoc signed, unnotarized) — Drag Hostlet from the DMG to Applications and open it. If macOS can’t verify the developer, choose [System Settings → Privacy & Security → Open Anyway](https://support.apple.com/en-us/102445).
- **Windows** (unsigned) — Run the EXE. If SmartScreen flags an unrecognized app and offers the option, choose [More info → Run anyway](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/publish-first-app#step-6-handle-smartscreen-for-new-apps).

## Your first 5 minutes with two models

Have one model draft a book club agenda and another revise it in place. You’ll need two agent CLIs installed and signed in on this computer. The example uses Claude Code and Codex.

1. Open **Settings → Members → Add member**. Select Claude Code and save. Repeat for Codex.
2. Click **New topic**. Type `@` and **select the Claude Code member from the menu**, then paste and send the prompt below. A pasted `@name` is plain text.

   > Draft a 30-minute book club agenda in artifacts/agenda.md. Give each of three discussions a time limit and a question.

3. Wait for the first member to finish. In the **same topic**, type `@`, select the Codex member and send this prompt.

   > Read artifacts/agenda.md. Shorten the discussions to make room for a five-minute vote at the end. Update the same file and show how the times add up to 30 minutes.

4. Open **Overview → Works → agenda.md**. Check that the discussions take 25 minutes and the vote takes 5. Both members’ replies stay with the file in this topic.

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

- **Pick up where you left off.** Each topic has a summary, a folder and its own workbench. Group related topics in a tree and attach project directories only when needed.
- **Review the work together.** Run different agent CLIs in one topic. Open Markdown, diagrams, PDFs, Office files or media and annotate a selection for a member to revisit.
- **Keep your work locally.** Files and a SQLite database live on your machine. Hostlet needs no cloud account of its own. Each CLI uses its own model provider and credentials.
- **Extend the workspace.** Plugins add tools and views through `entry.op` and PDL. See the [plugin list](#built-in-core--official-external-plugins) and [security model](./SECURITY.md).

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

Optional adapters such as **Devin** (`adapter-devin`) and the zero-model **Echo** test adapter (`adapter-echo`) are available as external plugins in [`mindfn/Hostlet-plugins`](https://github.com/mindfn/Hostlet-plugins).

---

## Command-line setup

For Linux or a browser-based console on macOS or Windows, install [Node.js 24 or newer](https://nodejs.org/) with npm. If the desktop app uses the same data directory, quit it from the tray before starting the CLI.

### Option 1: Install from npm (macOS / Linux / Windows)

**macOS & Linux**

```sh
npm install -g hostlet && hostlet
```

**Windows PowerShell** (works on PowerShell 5.1 under the default execution policy)

```powershell
npm.cmd install -g hostlet; if ($LASTEXITCODE -eq 0) { hostlet.cmd }
```

Open <http://127.0.0.1:4170> on the same computer, then [add members and try the walkthrough](#your-first-5-minutes-with-two-models).

- `hostlet --version` prints the installed version.
- `hostlet doctor` (`hostlet.cmd doctor` on Windows) checks startup in a temporary directory on a free loopback port.
- To change the port, set `HOSTLET_PORT=4190` in `~/.hostlet/.env` (Windows: `%USERPROFILE%\.hostlet\.env`) and restart the CLI.

<details>
<summary>More ways to start the CLI (release scripts, tarball, source or an AI assistant)</summary>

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

</details>

> The optional workbench terminal uses `node-pty`. If native compilation is unavailable on your machine, the rest of Hostlet continues working normally.

---

## Built-in Core & Official External Plugins

Hostlet keeps core orchestration small and pushes domain workflows into hot-reloadable external plugins.

**Included in the host**:
- Hierarchical topic tree (archive, trash & undo, per-floor threads, structured choice/approval cards, turn retry & recovery)
- Files, artifacts (`artifacts/`), referenced project directories (`refs`), built-in viewers (Markdown/Mermaid/math, PDF, Office, spreadsheets, media), and selection annotations
- Built-in workbenches & plugins: `plans` (planning & acceptance board), `signals` (RSS/Atom feeds), `schedule` (cron & reminders), `memory` (pluggable cross-topic memory & search), `terminal`, `skills`, `mcp`, and `model-profiles`

**Official external plugins ([mindfn/Hostlet-plugins](https://github.com/mindfn/Hostlet-plugins))**:
Install with one click from the official catalog ([`hostlet.dev/plugins.json`](https://hostlet.dev/plugins.json)) or by npm package name (`@hostlet-plugins/<id>`) in **Settings → Extensions** (`设置 → 扩展能力`), with live hot-reload. Local directory and `.tgz` installs are also supported for plugin development:
- [Access from a phone](#access-from-a-phone) — Pair a phone or add Hostlet to your Home Screen.
- `@hostlet-plugins/software-dev` — Multi-agent code review, cross-family signing gates, and fast-forward merge workflow
- `@hostlet-plugins/browser` — Shared Playwright browser pool with per-topic tab isolation
- `@hostlet-plugins/github` — Track GitHub PRs, Issues, and repositories directly in topics
- `@hostlet-plugins/travel` — Structured itinerary planning with real maps, weather, 5-lane schedule board, and mobile map export
- `@hostlet-plugins/voice` — Local/cloud dictation with custom glossary calibration and read-aloud TTS
- `@hostlet-plugins/memory-atlas` — Optional cognitive graph memory with local semantic search
- `@hostlet-plugins/feishu` & `@hostlet-plugins/weixin` — Bridge Hostlet topics to Feishu / WeChat chats
- `@hostlet-plugins/adapter-devin` & `@hostlet-plugins/adapter-echo` — Optional Devin ACP client adapter and zero-model Echo test adapter
- `@hostlet-plugins/computer-use` — Optional macOS-only desktop inspection and owner-approved input automation

Want to build your own plugin? See [hostlet.dev](https://hostlet.dev) and [CONTRIBUTING.md](./CONTRIBUTING.md), or copy the starter template and AI plugin-authoring Skill in [`mindfn/Hostlet-plugins`](https://github.com/mindfn/Hostlet-plugins).

---

## Access from a phone

In **Settings → Extensions**, install `@hostlet-plugins/remote-access` from the official catalog or by npm package name. Open **Settings → Remote access** and follow the [plugin guide for setup, pairing and migration](https://github.com/mindfn/Hostlet-plugins/blob/main/remote-access/README.md#english). If you use the built-in gateway, install the plugin and verify access before upgrading Hostlet.

**Paired devices have full owner permissions.** Pair only devices you control.

## Security & Control Boundaries

- The desktop app uses a private socket or named pipe. The CLI listens on `127.0.0.1:4170` by default. Local loopback consoles need no pairing. Keep the host port off the public internet.
- The optional remote access plugin verifies device credentials. Use a dedicated HTTPS hostname and promptly revoke lost devices.
- Every mutating `/api/` request enforces the host's own `Origin` header.
- Sensitive host operations requested by members or agents require explicit human approval cards or cross-family verification.
- External plugins run as trusted local Node.js code inside the host process (not an OS sandbox)—install only plugins you trust.
- API keys and managed account credentials live under `secrets/` in the data directory by default and are injected at the adapter boundary.

Read the full threat model and disclosure policy in [SECURITY.md](./SECURITY.md).

---

## Data Layout, Architecture & Contributing

- **Back up the entire data directory**, including `hostlet.db`, plugin data and credentials. New installs default to `~/.hostlet/`. The Windows installer lets you choose a folder. The CLI accepts `--home <dir>` or `HOSTLET_HOME`.
- Only one host can use a data directory at a time, including a host started with `--check`. For an independent startup check while the host is running, use `hostlet doctor`. Leave `.hostlet.lock` in place even after shutdown.
- **Architecture docs**: [docs/topic-design.md](./docs/topic-design.md) & [docs/host-design.md](./docs/host-design.md)
- **Contributing (humans & Coding Agents)**: [CONTRIBUTING.md](./CONTRIBUTING.md) · [AGENTS.md](./AGENTS.md)
- **Verification checks**: `npm run typecheck`, `npm test`, `node --conditions=source src/main.ts --home <dir> --check`
- **Packaging & releases**: `npm pack` builds the host and SDK with the web console and bundled libraries; CI tests the tarball on Linux, macOS, and Windows and builds the installers from it. Pushing a matching `v<version>` tag (or running the **Release** workflow) on a commit that CI has passed on `main` creates the GitHub Release from those files and publishes the same tarball to npm via OIDC Trusted Publishing.

## Community

- [GitHub Issues](https://github.com/mindfn/hostlet/issues) — bug reports, plugin ideas, and feedback
- [LINUX DO](https://linux.do) — community link & open-source sharing

## License

[MIT](./LICENSE)
