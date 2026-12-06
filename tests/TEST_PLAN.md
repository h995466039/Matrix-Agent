# Automated test plan

The suite has four executable layers. Every layer runs against a real SQLite
database; no JSON snapshot fallback exists.

| Layer | Command | Isolation |
|---|---|---|
| Unit | `cargo test --lib` | scratch `state.db`, runner protocol helpers |
| API (in-process) | `cargo test --test scenario_suite` | one router, restart-safe SQLite DB, scratch Git repos, fake harness CLIs |
| API (spawned binary) | `node tests/ui/run-all.mjs --api-only` | one fresh relay process + database per case |
| UI (Playwright) | `node tests/ui/run-all.mjs --ui-only` | one fresh relay process + database and browser context per case |

## Feature coverage

| Feature | API cases | UI cases |
|---|---|---|
| Health, bootstrap contract, static console, typed 404 | `health-probe`, `bootstrap-shape`, `static-console`, `unknown-route-404` | `shell-navigation` |
| SQLite durability, reload, event sequence ring | `db::tests::*`, `state_file_is_a_real_sqlite_database` | — |
| Config edit / persist / reset | `config-roundtrip` | `settings-persistence` |
| Harness probe shape | `project-registry/probe` | `settings-persistence/probe-reset` |
| Project registry, duplicates, path and worktree validation | `project-registry` | `register-project` |
| Writer lock + force-unlock approval | `project-unlock` | `approval-decision` |
| Mission creation, one thread per repo, thread lifecycle | `mission-lifecycle` | `create-mission` |
| Edges, dependency projection, parked downstream turns | `mission-lifecycle/edges`, `mission-lifecycle/dependencies` | `collaboration-handoff` |
| Human messages, questions, replies | `collaboration-messages` | — |
| Run dispatch, worktree, diff, tests, artifacts, acceptance | `run-happy-path` | `runs-and-drawer` |
| Live engine output chunks, derived steps and elapsed time | `run-live-stream`, `run-happy-path/evidence` | `collaboration-handoff/flow`, live run drawer |
| Harness failure, retry, attempt counter | `run-failure` | — |
| One unfinished turn per thread, escalation freeze | `turn-conflicts` | `inbox-escalation` |
| Cancellation of running harness + artifact retention | `cancel-running` | — |
| PI / DSH / OPENCODE argument protocols | `harness-protocols` | — |
| Handoff draft, checksum, freeze, downstream release | `handoff-dependency` | `collaboration-handoff` |
| Artifact list / filters / download / capsule | `artifacts` | `runs-and-drawer` |
| Contract-change approval gate, reject / approve | `approval-gate`, `approval-approve` | `approval-decision` |
| Escalation inbox, decision, thread release | `escalation-inbox` | `inbox-escalation` |
| SSE replay + live events | `event-stream` | implicit via console refresh |
| Mid-run guide / pause / resume unsupported | `unsupported-control` | drawer controls state |
| Repository harness allowlist and reassignment guard | `harness-allowlist` | — |
| Bearer-token API auth, public health, SSE auth | `auth-token` (spawned API phase) | `auth-token` |
| Desktop shell / de-webified controls | — | `desktop-shell` (pickers, confirmations, context menu, settings tabs) |
| Three-surface IA, page tabs, mission switcher, next-action strip | — | `shell-navigation`, `desktop-shell` |
| Human three-repo TODO + Pomodoro collaboration, handoffs and delivered files | — | `todo-pomodoro-e2e` |
| Real CLI invocation, live output and provider failures (opt-in) | — | `tests/e2e/real-engine-smoke.mjs` |
| Browser-chrome shortcut suppression, hidden scrollbars, responsive layout | — | manual/visible `F:\Temp\relay-live\audit3.mjs` report |

## Assertions used

- HTTP status and typed `error.code` (`VALIDATION_ERROR`, `RESOURCE_IN_USE`,
  `TURN_CONFLICT`, `CAPABILITY_UNSUPPORTED`, `UNAUTHORIZED`, ...).
- Persisted state read back from SQLite through the API after the action.
- Git worktree isolation, real diff files and checkpoint commits.
- Fake harness JSONL protocol, stdout/stderr, stdin/file prompt delivery.
- Handoff SHA-256, edge freeze, downstream `pending_dependency` → `queued`.
- The overview DAG's `dependencies` are derived from the live edge table, so a
  `POST /missions/:id/edges` immediately produces a visible rail link.
- Handoff title/summary survive the save and acceptance path, including the
  title exposed on frozen edges.
- The API thread contract stays in the documented state machine
  (`waiting_dependency` while parked); the console must render that state,
  including after a reload, instead of throwing on an unknown enum value.
- Browser-visible text, table rows, badges, drawer tabs, logs and validation
  messages, plus a fail-fast on `pageerror`.
- The desktop surface contains no native `<select>`, `<details>`,
  `input[type="number"]`, `title` tooltip or `window.confirm`; filters and
  forms use the in-app `Picker`, numeric config uses `NumberStepper`, and
  destructive actions use the in-app `ConfirmDialog` (cancel and confirm are
  both exercised).
- Browser-chrome shortcuts (F12, Ctrl+Shift+I/J/C, Ctrl+U/P/S/R, F5,
  Ctrl+0/=/-, Alt+Left/Right) are `defaultPrevented`, the native context menu
  is suppressed, and the app renders with no horizontal overflow from 760px
  to 1440px. These are recorded in `F:/Temp/relay-live/ui-audit.json`.
- Primary navigation exposes exactly three surfaces (`workspace`, `decisions`,
  `platform`); the workspace exposes five route tabs; the mission switcher is a
  `Picker`; and the overview renders a computed next-action CTA.
- `todo-pomodoro-e2e` builds one web and two Python repositories, creates the
  mission and AUTH→API→WEB edges through the UI, parks downstream turns, edits
  and accepts the AUTH handoff, lets the API and WEB turns auto-start, and reads
  the delivered `app.py`, `storage.py`, `index.html` and `app.js` back from the
  worktrees.
- `run-live-stream` opens the SSE stream before dispatch, requires at least one
  `run.log.chunk`, and checks that the settled run has derived steps, a latest
  output line and a computed elapsed value.
- The collaboration flow renders summary counts, project-pair counts, sequence
  arrows, an expandable message detail (Escape closes it) and a compact log.
- Every failing UI step writes a full-page screenshot and every failed API call
  made by the browser is recorded in `summary.json`.
