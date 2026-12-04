# Contributing to Hostlet

We welcome contributions from both **human developers** and **coding agents**. Before opening a PR, read the core architecture rules below—and check [AGENTS.md](./AGENTS.md) if you are working with an agent CLI.

## 1. The Microkernel Boundary (`Host + let`)

Hostlet stays small by design. Before adding code to `src/core/`, ask:

| Where should it live? | Put it here when… |
|---|---|
| **`src/core/`** | It is an irreducible host primitive that cannot be unloaded (`store`, `config`, `topics`, `messages`, `a2a`, `instances`, `push`, `entry`). |
| **Built-in plugin (`src/plugins/`)** | It provides a universal foundation capability (core adapters, prompts, plans, signals, memory contract, terminal, skills, MCP). |
| **External plugin ([mindfn/hostlet-plugins](https://github.com/mindfn/hostlet-plugins) or your own repo)** | It is a domain workflow, third-party integration, custom workbench, IM bridge, or experimental memory/tool extension (e.g., `software-dev`, `travel`, `browser`, `github`, `voice`, `feishu`, `weixin`). |

**Hard rules**:
- The core never imports or branches on a specific adapter, plugin, or prompt by name. Branch on declared capabilities, not identity.
- Declare host operations once via `entry.op` (HTTP route, member MCP tool, and documentation derive from one declaration).
- Topic content lives in plain files under each topic directory; SQLite (`hostlet.db`) stores both rebuildable indexes and durable runtime state (turns, read cursors, and delivery state—always include `hostlet.db` when backing up).
- The web console (`console/`) has three strict layers: visual components & styles in `console/pdl/library/`, layout declarations in PDL (`theme.json` / plugin `console/pdl.json`), and data/state/actions only in `console/app/` (never hand-assemble component HTML or add component CSS in `console/app/`).
- No new runtime dependency without a clear reason written in the commit message. Keep TypeScript erasable (no `enum`, no parameter properties) so Node 24+ runs source directly.

## 2. Building an External Plugin (Fastest Way to Contribute)

Most new features belong in an external plugin rather than core:
1. Start from the runnable starter template in [`mindfn/hostlet-plugins`](https://github.com/mindfn/hostlet-plugins).
2. Declare your plugin ID, version, entrypoint, config form, optional PDL views, and bundled Skills in `plugin.yaml`.
3. Install it live in Hostlet via **Settings → Extensions → Install from directory** (`设置 → 扩展能力`) and hot-reload as you iterate.
4. You can also feed the public plugin-authoring Skill in `hostlet-plugins` to your coding CLI to scaffold a contract-compliant plugin in minutes.
5. Want to share your plugin with the community? Open a **Community Plugin** issue so we can list it.

## 3. Local Development & Verification

Requires **Node.js 24+**.

```sh
git clone https://github.com/mindfn/hostlet.git
cd hostlet
npm install
npm start
```

Before opening a Pull Request, run all three checks:

```sh
npm run typecheck
npm test
node --conditions=source src/main.ts --home "$(mktemp -d)" --check
```

If your change updates packaging or the SDK, also verify `npm run build` and `npm pack`.

## 4. Architecture Docs & Commit Style

- Read [docs/topic-design.md](./docs/topic-design.md) and [docs/host-design.md](./docs/host-design.md) before modifying `src/`.
- Write clear English commit titles describing the current behavior, and summarize verification in the commit body.
- Always use explicit `.ts` extensions on relative imports and `import type` for type-only imports.
