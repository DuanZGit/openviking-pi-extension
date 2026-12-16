# OpenViking Extension for pi & pi-web (`v2.2.0`)

<p align="center"><strong>English</strong> | <a href="./README.zh-CN.md">中文</a></p>

Clean-sheet, zero-dependency OpenViking `v0.5.9` context extension for `@earendil-works/pi-coding-agent` and `@agegr/pi-web`.

Built as an architectural rewrite of the upstream OpenViking pi extension — removing `@modelcontextprotocol/sdk` + `ajv` (`node_modules/`), eliminating per-tab `GET /mcp` SSE streams and process-level singleton leaks, and adding `/va` & `/vd` session lifecycle commands.

## Highlights

- **Zero npm dependencies**: Uses Node's native `fetch`, `node:fs`, `node:crypto`, and a custom compiled JSON Schema validator (`lib/schema.mjs`).
- **Stateless Streamable HTTP MCP (`lib/http.mjs`)**: Connects via stateless `POST /mcp` (matching OpenViking `v0.5.9`'s `stateless_http=True`), shares a single-flight 60s tool catalog cache across concurrent `pi-web` sessions, and registers zero persistent `GET /mcp` SSE streams or `process.on("exit")` listeners.
- **Multi-session `pi-web` isolation (`index.ts`, `lib/config.mjs`)**: Resolves `ctx.cwd` dynamically per session/turn (no global `process.cwd()` lock-in), isolates session state across `session_start` / `session_before_switch` / `session_tree` / `session_shutdown`, ref-counts `globalThis.__OPENVIKING_PI_EXTENSIONS__`, and rejects workspace overrides of credentials, endpoints, `sealSecrets`, or `${VAR}` expansion.
- **Fast hot-reloading config (`lib/config.mjs`)**: Stat mtime/size-cached layered config (`OPENVIKING_*` env → workspace `.openviking/` → `~/.openviking/ovcli.conf` → `~/.openviking/ov.conf`), preserving explicit `0` values (`recallDedupTurns: 0`).
- **Prompt-cache-stable Recall (`lib/recall.mjs`)**: Collision-free async `RecallLedger` with atomic per-PID temp writes, `exclude_uris` hard-capped at 200 unique entries, client-side cross-turn URI deduplication, and 60s single-flight cached session opening (`profile.md` + memory index + skill catalog).
- **Reliable Capture & Commit (`lib/capture.mjs`)**: Idempotent anti-backflow stripping, monotonic branch cursor with smooth migration from legacy v1 nested cursors, 256 KB / 30-message deadline-aware `/messages/batch` delivery, 7-day offline pending queue with strict FIFO commit barrier, and zero-write session existence guard (prevents 404 commits on empty sessions).
- **Session Lifecycle Commands (`lib/session-actions.mjs`)**: `/va` (absorb & archive) and `/vd` (absorb & delete local session) with strict commit-first safety checks and `pi-web` state/index synchronization.

## Installation

### Option 1: Install as a pi package from GitHub

```bash
pi install git:github.com/DuanZGit/openviking-pi-extension
```

### Option 2: Clone directly into `~/.pi/agent/extensions/openviking`

```bash
git clone https://github.com/DuanZGit/openviking-pi-extension.git ~/.pi/agent/extensions/openviking
```

> **Note:** Do not list `~/.pi/agent/extensions/openviking` inside `~/.pi/agent/settings.json` `packages` if it already lives under `~/.pi/agent/extensions/` — `pi` auto-discovers extension directories there, and listing it twice causes duplicate message capture. Run `node scripts/doctor.mjs` to check.

If you run `pi-web` as a service, restart it (or use `/reload` inside an active session) after installation.

## Slash Commands

| Command | Alias | Behavior |
| :--- | :--- | :--- |
| `/va` | `/viking archive` | Requires idle agent (`ctx.isIdle()`). Force-captures and commits all turns to OpenViking (`keep_recent_count: 0`), marks `archivedAt` in `pi-web-session-state.json` under `<path>.lock`, keeps the `.jsonl` file, and shuts down the in-memory session cleanly without double-committing. Aborts safely on server error (`503`, `403`, or pending backlog). |
| `/vd` | `/viking delete` | Requires idle agent (`ctx.isIdle()`). Force-captures and commits all turns to OpenViking (`keep_recent_count: 0`), then removes the local `.jsonl` file, reparents sibling forked sessions, prunes `pi-web-session-state.json` / `pi-web-session-index.json`, and clears local `hook-state` & `pi-recall-ledger` caches while preserving OpenViking server memories. Aborts safely if commit fails. |
| `/viking commit` | — | Force-captures and commits remaining turns to OpenViking without archiving or closing the session. |
| `/viking` | — | Displays current extension version, OpenViking session ID, workspace `peerId`, and active MCP tool count. |

## Configuration (`OpenViking v0.5.9`)

Sanitized reference templates matching the tuned OpenViking `v0.5.9` setup live under `examples/`:

- [`examples/ov.conf.example`](./examples/ov.conf.example): Server config highlighting `retrieval.apply_rerank_to_context: false`, non-thinking `vlm` / `query_planner` settings (`thinking: false`, `reasoning_effort: "none"`, `max_tokens: 16384`), `storage.agfs.pathlock.provider: "sqlite"`, `server.gc_freeze_on_startup: true`, and `user_config_defaults.auto_commit_policy`.
- [`examples/ovcli.conf.example`](./examples/ovcli.conf.example): Client/extension config highlighting `recallQueryExpansion: "off"`, `recallCompress: "off"`, `scoreThreshold: 0.79`, `recallDedupTurns: 8`, and `mcpToolAllow` (including `session_history`, `rm`, `mv`).

Copy and edit placeholders into `~/.openviking/` with mode `600`:

```bash
chmod 600 ~/.openviking/ov.conf ~/.openviking/ovcli.conf
```

## Tools & Diagnostics

- [`scripts/doctor.mjs`](./scripts/doctor.mjs): Checks extension registration, `ovcli.conf` permissions, CLI/server `v0.5.9` alignment, `/health`, `/ready`, auth, stateless `POST /mcp`, search latency, and local queues (`node scripts/doctor.mjs --json` / `--offline`).
- [`scripts/ov-dupcheck.sh`](./scripts/ov-dupcheck.sh): Queries the OpenViking REST API to check active `pi-*` sessions for duplicate captured messages (`bash scripts/ov-dupcheck.sh --all`).

## Verification

```bash
node --test tests/*.test.mjs
node scripts/doctor.mjs
```

## Layout

- `index.ts` — Extension entrypoint, lifecycle hooks, tool registration, and slash commands
- `lib/config.mjs` — Layered mtime-cached config loader and git-remote peer identity
- `lib/http.mjs` — Native `fetch` HTTP client and stateless Streamable HTTP MCP client
- `lib/schema.mjs` — Zero-dep JSON Schema compiler/validator
- `lib/guards.mjs` — URI tool guard, query filters, and optional privacy seal adapter
- `lib/recall.mjs` — Prompt recall, opening cache, and collision-free async `RecallLedger`
- `lib/capture.mjs` — Branch decoding, cursor migration, byte/deadline batching, offline queue, commit
- `lib/session-actions.mjs` — Lock-protected `/va` archive & `/vd` delete handlers
- `lib/takeover.mjs` — Optional sliding-window context takeover module
- `skills/` — Official OpenViking `v0.5.9` agent skills
- `examples/` — Sanitized `ov.conf` & `ovcli.conf` reference templates
- `tests/` — Property-based (`P1–P10`), invariant, multi-session, MCP HTTP, and session-action test suites

## License & Attribution

Licensed under the [Apache License 2.0](./LICENSE).

The OpenViking protocol integration and the bundled `skills/` directory are based on [`volcengine/OpenViking`](https://github.com/volcengine/OpenViking) (`v0.5.9`, specifically `examples/pi-coding-agent-extension` and `examples/agent-hook-plugin`, Apache-2.0).

## Subagents (v2.2.0)
- Background subagent reports (`pi-web:subagent-notification`) are captured into OpenViking.
- `/va` and `/vd` refuse to run while subagents are running or pending delivery, and inside subagent/side sessions.
- `/vd` also deletes all descendant subagent/side `.jsonl` files and their index/state entries.
