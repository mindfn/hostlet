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
  <a href="./README.zh-CN.md">简体中文</a> ·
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
- **Host + let (Small Core, Explicit Boundaries)** — Hostlet keeps a deliberately thin microkernel with a single declarative operation interface (`entry.op`). Agent and member host actions are guarded by loopback isolation, `Origin` checks, and human approval / multi-member signature cards; external plugins extend workflows as trusted local Node.js code (see [SECURITY.md](./SECURITY.md)).
- **Local-First & File-Backed** — Topics, summaries, artifacts, and secrets live as plain files under `~/.hostlet/`, alongside SQLite (`hostlet.db`) persisting indexes, turns, and delivery state (include `hostlet.db` when backing up). No cloud account, no vendor lock-in.

| Dimension | Traditional Chat UIs | Single-Repo Coding Wrappers | **Hostlet** |
|---|---|---|---|
| Primary unit | Ephemeral chat thread | One Git repo / worktree | **Topic tree + artifacts + workbenches** |
| Models & CLIs | Single vendor or raw API proxy | Usually 1–2 coding tools | **5 built-in CLI adapters + generic ACP + external adapter plugins** |
| Scope | Q&A chat | Coding only | **Software dev, research, travel, personal ops via hot-reload plugins** |
| Extensibility | Custom forks / fragile hooks | Hardcoded workflows | **Thin microkernel + declarative `entry.op` & PDL plugins** |
| Data ownership | Cloud SaaS | Scattered local logs | **Plain files + SQLite (`hostlet.db`) under `~/.hostlet/`** |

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
   - Add a real member for any CLI already installed and signed in on your machine (e.g. Claude Code, Codex, Gemini, Kimi, opencode, or generic ACP), or install **`@hostlet-plugins/adapter-echo`** from **Settings → Extensions** to test without a model.
3. Create a topic, attach a reference folder if needed, and mention a member (e.g. `@claude hello`).
4. Useful CLI commands:
   - `hostlet --version` — print the installed package version.
   - `hostlet doctor` — verify startup using a temporary home directory and a free loopback port.
   - Change port via `HOSTLET_PORT=4180 hostlet` (or persist `HOSTLET_PORT=4180` in `~/.hostlet/.env` / `%USERPROFILE%\.hostlet\.env`).

> The optional workbench terminal uses `node-pty`. If native compilation is unavailable on your machine, the rest of Hostlet continues working normally.

---

## Built-in Core & Official External Plugins

Hostlet keeps core orchestration small and pushes domain workflows into hot-reloadable external plugins.

**Included in the host**:
- Hierarchical topic tree (archive, trash & undo, per-floor threads, structured choice/approval cards, turn retry & recovery)
- Files, artifacts (`artifacts/`), referenced project directories (`refs`), built-in viewers (Markdown/Mermaid/math, PDF, Office, spreadsheets, media), and selection annotations
- Built-in workbenches & plugins: `plans` (planning & acceptance board), `signals` (RSS/Atom feeds), `schedule` (cron & reminders), `memory` (pluggable cross-topic memory & search), `terminal`, `skills`, `mcp`, and `model-profiles`

**Official external plugins ([mindfn/hostlet-plugins](https://github.com/mindfn/hostlet-plugins))**:
Install with one click from the official catalog ([`hostlet.dev/plugins.json`](https://hostlet.dev/plugins.json)) or by npm package name (`@hostlet-plugins/<id>`) in **Settings → Extensions** (`设置 → 扩展能力`), with live hot-reload. Local directory and `.tgz` installs are also supported for plugin development:
- `@hostlet-plugins/remote-access` — [Access from a phone](#access-from-a-phone) as a Home Screen PWA over a Cloudflare tunnel, trusted LAN, or your own HTTPS server
- `@hostlet-plugins/software-dev` — Multi-agent code review, cross-family signing gates, and fast-forward merge workflow
- `@hostlet-plugins/browser` — Shared Playwright browser pool with per-topic tab isolation
- `@hostlet-plugins/github` — Track GitHub PRs, Issues, and repositories directly in topics
- `@hostlet-plugins/travel` — Structured itinerary planning with real maps, weather, 5-lane schedule board, and mobile map export
- `@hostlet-plugins/voice` — Local/cloud dictation with custom glossary calibration and read-aloud TTS
- `@hostlet-plugins/memory-atlas` — Optional cognitive graph memory with local semantic search
- `@hostlet-plugins/feishu` & `@hostlet-plugins/weixin` — Bridge Hostlet topics to Feishu / WeChat chats
- `@hostlet-plugins/adapter-devin` & `@hostlet-plugins/adapter-echo` — Optional Devin ACP client adapter and zero-model Echo test adapter
- `@hostlet-plugins/computer-use` — Optional macOS-only desktop inspection and owner-approved input automation

Want to build your own plugin? See [hostlet.dev](https://hostlet.dev) and [CONTRIBUTING.md](./CONTRIBUTING.md), or copy the starter template and AI plugin-authoring Skill in [`mindfn/hostlet-plugins`](https://github.com/mindfn/hostlet-plugins).

---

## Access from a phone

**Already using the built-in gateway? Install the plugin over it before upgrading Hostlet.** Use the local console and verify the existing channel and paired phone after a brief reconnect. Keep the same Home and origin to reuse the settings and device records in `data/remote-access/`. If you upgraded first, install the plugin locally to restore access.

1. In the local console, open **Settings → Extensions** and install `@hostlet-plugins/remote-access` from the Official Catalog or by npm package name (for local development, you can also install the `remote-access` directory from [hostlet-plugins](https://github.com/mindfn/hostlet-plugins) or upload its `npm pack` archive). Enable it and open **Settings → Remote access**. The channel starts off on a fresh installation. Under **Service**, set the gateway port (default 4180) and optional pairing passphrase. The gateway stores only a salted scrypt digest of the passphrase. Keep tunnels away from the core listener on port 4170.
2. Choose a channel.
   - **Cloudflare** requires [cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/) on the host’s PATH. The first time, click **Sign in** and pick a domain in the browser that the console terminal opens. Use **Authorize another domain** for each additional domain. **Subdomains routed to tunnels** lists every record in the authorized domains that points to a Cloudflare tunnel. Click the link icon to reuse one whose credentials are on this computer, after stopping whatever ran it before. Any of them can be removed: the plugin deletes that DNS record, and the tunnel and its local credentials once no other subdomain uses it. The connected subdomain can't be removed. To add one, enter a name under **New subdomain** and confirm: the plugin creates a tunnel and its DNS record. Only subdomains are allowed, so the zone apex and existing DNS records are never changed.
   - **LAN**: pick one of this computer's LAN addresses; the gateway listens on it and a phone on the same network opens `http://address:port` (pairing still required). It uses plain HTTP, so keep it to a trusted home or office network; the phone can't open it offline.
   - **Public server**: use SSH reverse forwarding with an existing nginx/Caddy reverse proxy. For automatic deployment, use a blank Linux server you can SSH into, with ports 80 and 443 open. Enter one command that logs in without a password, such as `ssh my-server`. Through it the plugin installs Caddy, gets an HTTPS certificate for an `<IP>.sslip.io` name, and keeps an SSH reverse forward back to the local gateway. It needs root or passwordless sudo and leaves the server untouched if ports 80 or 443 are taken. **Remove server setup** deletes only the Caddy site the plugin added.
3. Click **Generate QR code**. A dialog shows the QR code on the left and the eight-character pairing code on the right. The QR code contains only the pairing page URL. Scan it to open `/pair`, then enter the code and the passphrase if configured. The code expires after five minutes, five errors, first use or replacement, and the dialog closes by itself once the phone pairs. On a phone, the pairing page recommends adding Hostlet to the Home Screen first, with icons for each step, then entering the code in the new app. Pairing in the browser is also available.
4. Revoke lost devices on the same page to end their event streams. Stopping the channel disconnects remote devices and preserves the tunnel and DNS. Start it again from the host.

**A paired device has full owner permissions**, including terminal access, account login, pairing and revoking other devices. Pair only devices you own. The offline screen reconnects without storing topic content.

## Security & Control Boundaries

- Hostlet listens on `127.0.0.1:4170` by default. Local loopback consoles need no pairing. Keep the host port off the public internet.
- The optional remote access plugin verifies device credentials. Use a dedicated HTTPS hostname and promptly revoke lost devices.
- Every mutating `/api/` request enforces the host's own `Origin` header.
- Sensitive host operations requested by members or agents require explicit human approval cards or cross-family verification.
- External plugins run as trusted local Node.js code inside the host process (not an OS sandbox)—install only plugins you trust.
- API keys and account credentials live locally under `~/.hostlet/secrets/` and are injected at the adapter boundary.

Read the full threat model and disclosure policy in [SECURITY.md](./SECURITY.md).

---

## Data Layout, Architecture & Contributing

- **Data directory**: `~/.hostlet/` (override with `--home <dir>` or `HOSTLET_HOME`) holds `settings.json`, `members.json`, `topics/`, `prompts/`, `plugins/`, `secrets/`, `logs/`, and `hostlet.db` (persists indexes, turns, read cursors, and delivery state—back up the full data directory including `hostlet.db`).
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
