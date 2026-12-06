# External acceptance suite

`run-all.mjs` exercises two surfaces of the shipped system:

1. **API phase** — starts the real `relay` binary for each case and runs the
   shared specification in `tests/scenarios/cases.mjs` over HTTP.
2. **UI phase** — starts the real binary and drives the React console with
   Playwright in Chromium.

Each case gets a fresh SQLite database (`state.db`), a fresh Git-worktree root
and the fake harness CLIs, so cases never share IDs, locks, runs or config.

## Run

```bash
cargo build                                  # produces target/debug/relay
npm --prefix legacy/frontend install         # Playwright module
npx playwright install chromium              # browser binary

node tests/ui/run-all.mjs                    # API + UI
node tests/ui/run-all.mjs --api-only
node tests/ui/run-all.mjs --ui-only
node tests/ui/run-all.mjs --headed
node tests/ui/run-all.mjs --filter approval
```

If the Playwright browser download is unavailable, the runner falls back to an
installed Google Chrome, Edge or Chromium automatically. Set
`PLAYWRIGHT_CHROMIUM_EXECUTABLE` to choose one explicitly.

Useful environment variables:

| Variable | Meaning |
|---|---|
| `RELAY_BIN` | Use a specific relay executable (defaults to `target/debug/relay`). |
| `RELAY_REPORT_DIR` | Report, server-log and failure-screenshot directory. |
| `RELAY_TEST_ROOT` | Shared scratch repository root. |
| `PLAYWRIGHT_MODULE` | Absolute path to the Playwright module when it is not under `legacy/frontend/node_modules`. |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE` | Use a system Chrome/Chromium instead of the bundled browser. |

`summary.json` in the report directory records per-case pass/fail plus browser
page errors; failing UI steps also leave a full-page screenshot.

## Real engine smoke (opt-in)

```bash
RELAY_REAL_ENGINES=1 node tests/e2e/real-engine-smoke.mjs
```

This starts a relay without fake CLI wrappers, dispatches one tiny turn to each
installed harness and records state, result and produced file. It is opt-in
because real providers may charge or be unconfigured.

## Human collaboration scenario

`node tests/ui/run-all.mjs --ui-only --filter todo-pomodoro-e2e` builds three
real Git repositories from `tests/e2e/fixtures/todo-pomodoro` (one web frontend
and two Python backends), registers them, creates a joint mission through the
new-mission dialog, adds the AUTH→API→WEB dependency chain, dispatches downstream
work first, accepts the handoffs and verifies the delivered files in each
worktree. The test writes `todo-pomodoro-report.json` to `RELAY_REPORT_DIR`.
