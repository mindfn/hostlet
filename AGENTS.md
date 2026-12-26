# hostlet

A small local host where people and agent CLIs (Codex, Kimi, Devin, Claude…) work on topics: a topic is something to get done, a node of a tree with one channel and a folder of its own. Design: [docs/topic-design.md](docs/topic-design.md) (topics, channel, sections, capabilities) on top of [docs/host-design.md](docs/host-design.md) (runtime, adapters, instances). Read them before changing `src/`.

## Commands

- `npm start` — run the host (Node ≥ 24 runs the TypeScript sources directly; there is no build step). It runs `bin/hostlet.js`, which starts the host again when it asks to be: after changing `src/core`, `src/runtime` or shared code, a member calls the operation `host.restart` with its tool `host_invoke` (a person: `POST /api/host/restart`) instead of killing the process. Changes under `console/` need a page reload only; a plugin's own `index.ts` is read again when the plugin is switched off and on.
- `node --conditions=source src/main.ts --home <dir> --check` — does the code as it is now come up (exit code, and what did not)
- `npm test` — `node --test`
- `npm run typecheck` — `tsc --noEmit`
- `node --conditions=source scripts/contract-baseline.ts` — part of a release commit, after the version is raised: freezes what plugins and pages can rely on (docs/host-design.md §4.6). Between releases, register an intended break with its reason in `tests/fixtures/contract-breaks.json`.

## Layout

- `src/runtime/` — plugin runtime: concurrent plugin startup, optional service bindings via `ctx.when`, registration cleanup, events
- `src/core/` — the parts that cannot be unloaded: store, config, topics, messages, a2a, instances, push, entry
- `src/plugins/` — everything else, each a plugin: adapters, prompt, members…
- `packages/adapter-kit/` — the local npm library for adapter and RPC clients. The host build compiles it and the npm package bundles it.
- `packages/platform/` — OS primitives shared by the host and plugins. The host resolves them via `#platform` and exposes plugin-facing primitives through `hostlet/sdk`. The npm package bundles the compiled output as `@hostlet/platform`.
- `console/` — the web console, served as static files by the host
- `tests/`

## Rules

- One thing is decided in one place; one state is stored once.
- The host branches on capabilities, never on identity: ask "can this instance append", not "is this Codex".
- Modules talk through services and events. No module reads another module's tables.
- The core knows no adapter, plugin or prompt by name.
- Keep native OS behavior in `packages/platform/`. External plugins use host-owned primitives through `hostlet/sdk`.
- Do not add what is not needed. Before a new table, field, hook or setting, check that an existing one cannot carry it; raw data lives in files under each topic's folder, the database is an index that can be rebuilt.
- What the host can be asked to do is declared once, with `entry.op` (docs/host-design.md §9.2): the console's route, what members can call and the document come from that declaration. A request that changes the host (`/api/`, not GET) must carry the host's own `Origin`: with curl, `-H 'Origin: http://127.0.0.1:<port>'`.
- What a topic's page shows comes from plugins via PDL (`console: console/` in `plugin.yaml` + `inserts`), and what a member is given comes through hooks (`topic.caps`, `topic.context`, `session.init`, `session.mcp`, `session.input`, `session.prepare`, `turn.init`). The console and the core do not learn a plugin's name to show its part.
- The console has three layers. Visual components and their styles live only in the component library (`console/pdl/library/`); PDL (`theme.json`, view declarations) composes them; the engine (`console/pdl/engine/`) renders. The application layer (`console/app/`) supplies data, state and actions only: it never assembles component HTML by hand and never adds component styles to `console/app/app.css`.
- A change to anything stored on disk brings the old data along in the same commit: raise `SCHEMA_VERSION` in `src/core/migrations.ts` and add the steps, in a file of their own beside `migrations/v1.ts` once that version is released (docs/host-design.md §10). They run before the configuration and any plugin, decide from the data itself, and no other code reads the old shape. No manual scripts.
- Validate once at real boundaries: external input and external process output. No "just in case" layers.
- No new dependency without a reason written in the commit. TypeScript must stay erasable (no enums, no parameter properties): Node runs it as is.
- Imports use the `.ts` extension; type-only imports use `import type`.
