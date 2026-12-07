# Automated test plan

The suite runs against a real SQLite database and real Git worktrees; there is no
JSON snapshot fallback.

| Layer | Command | Isolation |
|---|---|---|
| Backend unit/API | `npm --prefix backend test` | scratch SQLite, scratch Git repos, fake harness CLIs |
| Typecheck/lint | `npm --prefix backend run typecheck`, `npm --prefix frontend run typecheck && npm --prefix frontend run lint` | — |
| External API | `node tests/ui/run-all.mjs --api-only` | one fresh backend process + database per case |
| UI (Playwright) | `node tests/ui/run-all.mjs --ui-only` | one fresh backend process + database and browser context per case |
| Full acceptance | `node tests/ui/run-all.mjs` | API + UI phases |

## Feature coverage

| Feature | API cases | UI cases |
|---|---|---|
| Health, bootstrap contract, static console, typed 404 | `health-probe`, `bootstrap-shape`, `static-console`, `unknown-route-404` | `shell-navigation` |
| SQLite durability, reload, event sequence ring | migration/restart tests, `state_file_is_a_real_sqlite_database` | — |
| Config edit / persist / reset | `config-roundtrip` | `settings-persistence` |
| Native engine config (PI/DSH/OpenCode) | backend `engine-config.test.ts`, `engines-config` | `settings-persistence/engine-config` |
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
| Default coordinator dispatch/completion | backend `coordinator.test.ts` | collaboration coordinator panel |
| Three-surface IA, page tabs, mission switcher, next-action strip | — | `shell-navigation`, `desktop-shell` |
| Human three-repo TODO + Pomodoro collaboration, handoffs and delivered files | — | `todo-pomodoro-e2e` |
| Real CLI invocation, live output and provider failures (opt-in) | — | `tests/e2e/real-engine-smoke.mjs` |
| Browser-chrome shortcut suppression, hidden scrollbars, responsive layout | — | manual/visible audit report |

## Assertions used

- HTTP status and typed `error.code` (`VALIDATION_ERROR`, `TURN_CONFLICT`,
  `COORDINATOR_BLOCKED`, `CAPABILITY_UNSUPPORTED`, `UNAUTHORIZED`, ...).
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
  including after a reload.
- Browser-visible text, table rows, badges, drawer tabs, logs and validation
  messages, plus a fail-fast on `pageerror`.
- The desktop surface contains no native `<select>`, `<details>`,
  `input[type="number"]`, `title` tooltip or `window.confirm`; filters and
  forms use the in-app `Picker`, numeric config uses `NumberStepper`, and
  destructive actions use the in-app `ConfirmDialog`.
- Browser-chrome shortcuts are `defaultPrevented`, the native context menu is
  suppressed, and the app renders with no horizontal overflow from 760px to
  1440px.
