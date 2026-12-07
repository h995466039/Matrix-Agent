# RELAY — Rust control plane

RELAY is a local-first control plane for multi-repository coding agents. This branch is a **Rust rewrite**: one `axum` binary serves the REST API, SSE stream, Git-worktree execution engine and the original 8-page React console. The earlier Node/TypeScript implementation is preserved under [`legacy/`](legacy/) — its backend is retired, its frontend is the source of the shipped UI. No Node process runs at runtime.

## Why this shape

- **Single Rust binary**: `axum` + `tokio` + `serde`; the process that serves the UI also runs the control plane. Node/Vite are needed only to rebuild the frontend, never to run it.
- **Storage**: a single embedded **SQLite** database (`data/state.db`, `rusqlite` with the bundled engine). One JSON document per row keeps the domain model compact, every mutation commits as one `BEGIN IMMEDIATE` transaction, and a SQLite `events` table provides the SSE replay index. The database is opened with WAL and `synchronous=NORMAL`; no external database service is required.
- **Frontend**: the original `legacy/frontend` React/Vite app is built once into `web/dist` and served by Rust's static fallback. `src/legacy.rs` is a compatibility view layer that maps the compact Rust model onto the richer shape the React UI expects (events, steps, embedded artifacts, structured results, config fields, `ticker`, ...). It derives presentation fields from real state; it does not fabricate run outcomes.
- **Desktop-ready shell**: browser-only capabilities are routed through the typed `legacy/frontend/src/desktop.ts` bridge, so a Rust host can supply native clipboard, file-save, notification and window controls without changing pages. In-app `Picker`, `ConfirmDialog`, `Collapsible` and `NumberStepper` primitives replace native selects, `window.confirm`, `<details>` and number spinners; `desktop.css` removes native scrollbars and textarea resize handles and adds a desktop titlebar, context menu, resizable collaboration columns and tabbed settings. The desktop type scale uses a 15px body with 1.55 line height; long hashes, paths and IDs use explicit ellipsis or wrapping rules so they cannot escape their panel borders.
- **Three-surface IA**: the nine route pages are grouped into `任务工作台` (overview, missions, collaboration, runs, artifacts), `待办中心` (approvals, inbox) and `项目与引擎` (settings, projects). Each primary surface exposes its routes as top-level tabs, the sidebar carries a mission switcher, and the overview leads with a computed "下一步" action strip so operators do not have to hunt across pages.
- **Observable collaboration**: engine stdout/stderr is streamed as `run.log.chunk`, the run drawer shows live output and an idle/stall warning, and steps come from the engine's own JSON events. The collaboration room renders project lifelines, sender→recipient arrows, per-pair counts, chronological deltas and expandable message details instead of a wall of text.
- **Execution**: real local CLI harnesses (`PI`, `DSH`, `OPENCODE`) driven through `tokio::process`, Git worktrees, diff/test parsing, SHA-256 artifacts, writer locks and a queue scheduler.
- **Collaboration**: Threads, Edges, Turns, Handoff freeze, Messages, Escalations, Inbox, approvals and SSE replay.

## Run

```bash
cargo build --release
cargo run            # http://127.0.0.1:4080
```

Open `http://127.0.0.1:4080/` — the API and console share one port. Health: `GET /api/v1/health`. `web/dist` is the runtime static directory; it is expected to be present next to the binary. To rebuild it after editing the archived frontend:

```bash
cd legacy/frontend && npm run build && cd ../..
rm -rf web/dist && cp -r legacy/frontend/dist web/dist
cp legacy/frontend/public/relay-mark.svg web/dist/
cargo build --release
```

Environment:

| Variable | Default |
|---|---|
| `RELAY_HOST` / `RELAY_PORT` | `127.0.0.1` / `4080` |
| `RELAY_DATA_DIR` | `./data` |
| `RELAY_WORKTREES_ROOT` | `<data>/worktrees` |
| `RELAY_ALLOWED_WORKTREE_ROOTS` | worktree root |
| `RELAY_PI_COMMAND` / `RELAY_DSH_COMMAND` / `RELAY_OPENCODE_COMMAND` | harness name |
| `RELAY_AUTH_TOKEN` | empty (disabled) |
| `RELAY_PROBE_ON_START` | `true` |

For a self-contained demo with the archived fake CLIs (run from the repository root on Windows):

```bash
RELAY_PI_COMMAND="$(pwd)/legacy/backend/test/fixtures/fake-pi.cmd" \
RELAY_DSH_COMMAND="$(pwd)/legacy/backend/test/fixtures/fake-dsh.cmd" \
RELAY_OPENCODE_COMMAND="$(pwd)/legacy/backend/test/fixtures/fake-opencode.cmd" \
RELAY_DATA_DIR=/f/Temp/relay-rust-demo/data \
RELAY_WORKTREES_ROOT=/f/Temp/relay-rust-demo/worktrees \
cargo run
```

The binary also accepts `RELAY_AUTH_TOKEN`, `RELAY_ALLOWED_WORKTREE_ROOTS` and `RELAY_PROBE_ON_START`.

## Verify

```bash
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test                 # unit + API scenarios over SQLite
cargo build --release
```

### Test layers

| Layer | Command | Surface |
|---|---|---|
| Rust unit | `cargo test --lib` | model, SQLite store, runner argument protocol, utilities |
| API scenarios | `cargo test --test scenario_suite` | in-process router, scratch SQLite DB, scratch Git repos, fake harness CLIs |
| External API | `node tests/ui/run-all.mjs --api-only` | spawned `relay` binary over HTTP; one fresh DB per case |
| UI (Playwright) | `node tests/ui/run-all.mjs --ui-only` | real React console in Chromium against the spawned binary |
| Human collaboration | `node tests/ui/run-all.mjs --ui-only --filter todo-pomodoro-e2e` | three real Git repos, mission, handoffs and delivered files |
| Full acceptance | `node tests/ui/run-all.mjs` | both external API and UI phases |

Prerequisites for the browser layers:

```bash
npm --prefix legacy/frontend install
npx playwright install chromium
```

`node tests/ui/run-all.mjs --headed` shows the browser; `--filter <regex>`
selects cases, and `RELAY_REPORT_DIR` relocates the JSON report and failure
screenshots. If `npx playwright install chromium` cannot download a browser, the
runner uses an installed Chrome/Edge/Chromium or `PLAYWRIGHT_CHROMIUM_EXECUTABLE`.

The API scenarios are defined once in [`tests/scenarios/cases.mjs`](tests/scenarios/cases.mjs)
and run against two surfaces: the in-process router (`cargo test`) and the
spawned binary (`--http`). UI cases live in [`tests/ui/cases.mjs`](tests/ui/cases.mjs)
and cover shell navigation, project registration, mission creation,
collaboration/handoff, escalation inbox, approvals, the runs drawer, settings
persistence and bearer-token auth. The feature-to-case matrix is in
[`tests/TEST_PLAN.md`](tests/TEST_PLAN.md).

### Engine adapters

| Engine | Real invocation |
|---|---|
| PI | `pi --mode json --session-id <run> --approve -p @.relay/prompt.md` |
| DSH | `dsh --profile headless --json -` (prompt on stdin) |
| OpenCode | `opencode run --format json --auto .relay/prompt.md` |

The runner resolves Windows npm shims (`pi.cmd`, `dsh.cmd`, `opencode.cmd`)
through `PATH`; a bare `pi` is not executable through `std::process::Command`.
Runtime failures are classified into actionable messages for provider quota
(429 / `insufficient_quota`), missing credentials, invalid model catalogs and
missing commands. Engine steps are derived from the JSON event stream, not from
a fixed five-step template.

## Desktop application

The Tauri shell embeds the Rust control plane and the built React console in a
single executable. It starts the backend on an ephemeral loopback port and opens
the native WebView window against it.

```bash
npm install
npm run build --prefix legacy/frontend
rm -rf web/dist && cp -R legacy/frontend/dist web/dist
npx tauri build --no-bundle
copy src-tauri/target/release/relay-desktop.exe release/RELAY.exe
```

The committed build is `release/RELAY.exe`. Runtime data lives in
`%APPDATA%\com.relay.desktop`: SQLite state, worktrees, artifacts and the
extracted web assets. The app scans `PATH`, `%APPDATA%\npm` and common
Homebrew/Unix bin directories for `pi`, `dsh` and `opencode` on launch, so a
different machine discovers its own CLI installations without a rebuild.
On Windows every child process (engines, probes, `opencode models`, `git` and
`taskkill`) is spawned with `CREATE_NO_WINDOW`, so the desktop app never flashes
a command prompt window.

## Engine configuration

Settings reads each harness's native configuration and writes changes back with
a timestamped backup:

| Harness | Source of truth | RELAY run override |
| --- | --- | --- |
| PI | `~/.pi/agent/settings.json` + `models.json` | `--thinking <level>`; provider/model come from `settings.json` |
| DSH | `~/.dsh/profiles/headless/cordis.patch.yml` (`agent-default-model`) | native headless profile (`provider`, `model`, `reasoningEffort`) |
| OpenCode | `~/.config/opencode/opencode.json` + `opencode models` | `--model provider/model#reasoning` |

The console shows provider, model, reasoning effort, the resolved config path,
the native values and any read warnings. “Save to engine” only edits the
engine-selection keys; unrelated settings and comments are preserved. Each run
snapshots the values it was dispatched with, so the run drawer shows the exact
`provider / model / reasoningEffort` after the fact.

A real DSH validation swept the native catalog and found
`magpie/opencode-go/iceman-contributor-free` as the first working route. Mission
`MSN-B197A9D5` then ran a three-repo AUTH → API → WEB collaboration: all three
turns passed, both dependency handoffs froze, and the changes were fast-forwarded
into the TodoPomodoro repositories (AUTH 8 tests, API 18 tests).

## Collaboration coordinator

Every mission has a default PI coordinator. It is an engine-backed decision
point, not a rules engine:

- **Before dispatch** it reviews the mission, target thread, dependency edges
  and prompt, then returns `allow` or `block`. A block returns
  `409 COORDINATOR_BLOCKED` with the reason.
- **Before acceptance** it reviews the run result, tests, changed files and
  handoff, then returns `approve` or `rework`. Approval accepts the evidence,
  synthesizes a handoff draft when an outbound edge needs one, freezes the edge
  and completes the mission when all threads are done.
- Decisions are stored on the mission and run, shown in the collaboration room
  and the run drawer, and survive restarts.
- `RELAY_COORDINATOR=off` is the test/debug kill switch; the desktop app runs
  with the coordinator enabled by default.

## API surface

`GET /api/v1/bootstrap`, `/config`, `/engines/config`, `/projects`, `/missions`, `/missions/:id/collaboration`, `/inbox`, `/runs`, `/runs/:id/{logs,diff}`, `/artifacts`, `/approvals`, `/events/stream` (SSE, `Last-Event-ID` replay); `PUT /engines/:harness/config` reads/writes the native engine selection; `POST` counterparts for register/create/edge/turn/launch/message/reply/escalation/decide/cancel/retry/accept; `PATCH` for config, mission, thread and handoff. `guide`/`pause`/`resume` intentionally return `422 CAPABILITY_UNSUPPORTED` because the CLI-stream adapters have no mid-run control channel.

## Scope notes

The port keeps the control-plane contract, the original UI and SQLite persistence (schema v1, WAL, transactional mutations); it intentionally simplifies the backend: no PTY/local-api adapters, no mid-run guidance (those routes return `422 CAPABILITY_UNSUPPORTED`) and no turn retry cap. Engine provider/model/reasoning are configured from Settings and snapshotted per run. `guide`/`pause`/`resume` are explicit unsupported responses, not stubs. The frontend is TypeScript/React and requires Node at *build* time only; the running system is a single Rust process plus static files. The de-webified UI has no native selects, `<details>` elements, `window.confirm`, download anchors or browser zoom/find/refresh affordances in the product surface; those shortcuts are intercepted by the desktop shell.

The old design documents live in `legacy/BACKEND_DESIGN.md` and `legacy/docs/`.
