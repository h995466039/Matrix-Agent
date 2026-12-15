# HTTP and browser acceptance

Run from the repository root with Node **24.9+** and Git. Install both packages
and build the server and console first; **the runner does not build**. Rebuild
when the source changes so that the server serves the intended UI.

```sh
npm --prefix backend ci
npm --prefix frontend ci
npm run build
npm --prefix frontend exec -- playwright install chromium
npm run test:acceptance
```

CI installs Chromium (including Linux dependencies) from the frontend package
and runs `test:acceptance` **once**, not the focused commands again. To use an
existing Chrome instead of downloading Chromium, set `PLAYWRIGHT_CHANNEL=chrome`
(PowerShell: `$env:PLAYWRIGHT_CHANNEL = 'chrome'`). An explicit
`PLAYWRIGHT_CHROMIUM_EXECUTABLE` takes precedence over the channel. Playwright
uses a temporary browser profile, never an existing signed-in session.

## Run a subset

| Command | Cases |
|---|---|
| `npm run test:acceptance -- --api-only` | 23 shared HTTP scenarios plus bearer-token checks; no browser |
| `npm run test:acceptance -- --ui-only` | All fourteen Playwright cases |
| `node tests/ui/run-all.mjs --ui-only --filter live-collaboration` | In-flight updates, file handoff, isolated note/direction/reply drafts, refresh recovery, resume vs explicit start in the room |
| `node tests/ui/run-all.mjs --ui-only --filter shared-repo-contention` | Scoped HUD, turn graph and inspector at desktop and mobile widths, external holder, stale-sync protection, queue promotion, unlock request and approval |
| `node tests/ui/run-all.mjs --ui-only --filter 'direction-joint|joint-missing-field'` | Joint test over disposable commits, both the passing and the missing-field failure paths |
| `node tests/ui/preview.mjs` | Interactive temporary order demo with fake CLIs and a passing joint check. Use only the provided repos. Stops on Ctrl+C or after two hours. |
| `npm run test:console` | Workspace onboarding and messaging, authentication, settings, agent management and desktop shortcuts |
| `npm run test:warroom` | Cross-space navigation, long discussions, private chat, research, implementation, rework, delivery, approval, escalation and artifact export |
| `npm --prefix frontend run test:e2e:demo` | Three-repository TODO/Pomodoro delivery with fake DSH |
| `node tests/ui/run-all.mjs --ui-only --filter workspace` | The shared workspace case alone |
| `node tests/ui/run-all.mjs --filter approval` | Matching API and UI case IDs |

Use `--headed` to show the browser or `--keep` to retain the run's scratch
directory. `--filter` is a regular expression on case IDs. Incompatible modes,
unknown options and a selection with no cases are errors, not successful skips.

## Isolation and diagnostics

- Each run creates a unique directory inside `RELAY_TEST_ROOT` (default: the OS
  temporary directory). Each case has a fresh child process, localhost port,
  SQLite database, Git repositories, worktrees, fake CLI wrappers and isolated
  home/config directories. UI cases also get a fresh browser context. Only the
  generated run directory is removed; the parent is never deleted.
- The server entry defaults to `backend/dist/server.js` (`RELAY_SERVER_ENTRY`
  overrides it); the UI is always `frontend/dist`. There is no Vite server,
  fixed port, developer repository or external provider requirement.
- Reports go to `RELAY_REPORT_DIR` or a new temporary reports directory printed
  at the end. `summary.json` records case results, page errors and unexpected
  HTTP responses, alongside server logs, API driver reports, failure screenshots
  and `todo-pomodoro-report.json` for the three-repo case. The only expected HTTP
  failures are the explicit auth challenge and the workspace draft-retry test.
- The [cockpit usage audit](../../docs/COCKPIT_USAGE_AUDIT.md) distinguishes
  asserted behavior from UI observations. `queuedSpaceInspector`, `invocations`
  and `pendingUnlock` in `summary.json` record what was shown alongside the
  screenshots. A pass does not certify that the labels are correct.
- Default and focused commands always use fake PI, DSH and OpenCode. The separate
  `tests/e2e/real-engine-smoke.mjs` is opt-in only, is not called by this suite
  or CI, and can consume real credentials and quota.

## Migration

`scripts/e2e-warroom.mjs`, `tests/e2e/console-smoke.mjs` and
`frontend/scripts/hp-smoke.mjs` are compatibility entry points, not independent
suites. `RELAY_E2E_PORT`, `RELAY_E2E_KEEP`, the manual HP checkout and the old
multi-page console navigation are retired. `frontend/scripts/workspace-smoke.mjs`
exports the shared workspace interactions; invoke them via the runner rather
than launching that module directly. See [the coverage map](../TEST_PLAN.md).
