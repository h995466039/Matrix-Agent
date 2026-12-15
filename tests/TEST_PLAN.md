# Automated test plan

The root `npm test` covers backend tests plus frontend typecheck and lint.
`npm run test:acceptance` is the separate built-application gate used in CI.
See [run instructions, filtering and isolation](ui/README.md). The HTTP and UI
phases both use real SQLite, temporary Git repositories and fake CLI processes.

## HTTP gate

`tests/scenarios/cases.mjs` supplies 23 scenarios, executed by the HTTP driver
against a fresh built backend for each. The runner adds `auth-token` for public
health and protected bootstrap/SSE endpoints. These do not need a browser.

| Area | Case IDs |
|---|---|
| Service status, bootstrap, web bundle and 404 errors | `health-probe`, `bootstrap-shape`, `static-console`, `unknown-route-404` |
| Configuration, engine metadata, repository registration, probe, worktree validation and writer locks | `config-roundtrip`, `project-registry`, `project-unlock` |
| Threads, dependency projection, messages and checksummed handoffs | `mission-lifecycle`, `collaboration-messages`, `handoff-dependency` |
| Worktree, test/diff evidence, live output, failures, retries, cancellation and artifacts | `run-happy-path`, `run-live-stream`, `run-failure`, `turn-conflicts`, `cancel-running`, `artifacts` |
| Harness protocols, allowlists and unsupported intervention | `harness-protocols`, `harness-allowlist`, `unsupported-control` |
| Approval rejection/approval, escalation, SSE replay and authentication | `approval-gate`, `approval-approve`, `escalation-inbox`, `event-stream`, `auth-token` |

## Browser gate

UI cases use Playwright roles, labels, named controls, network responses and
persisted state rather than the retired page tabs or presentation classes.
Fixture setup uses public APIs where there is no current UI for a manual turn.

| Case ID | Assertions |
|---|---|
| `workspace` | Register two temporary repos (including nested registration), create a space, dispatch a question through fake CLI, use graph views, preserve a targeted draft through failure/navigation, search messages, exercise mobile layout, language and theme. |
| `auth-token` | An unauthorized bootstrap shows an error, reconnect sends the bearer token and a reload succeeds. |
| `settings-persistence` | Probe all fake engines, confirm the default three-slot limit, save four slots, verify after reload and confirm a reset. |
| `agent-profiles` | Create, bind, unbind and delete a custom agent, checking persisted repository assignment. |
| `desktop-shell` | Web mode preserves native shortcuts and the context menu; a simulated desktop bridge intercepts them and opens in-app message search. |
| `live-collaboration` | See a live update, hold new work, confirm receipt of a direction and read a peer document. Broadcasting does not answer a peer question; a linked reply does not resume dispatch. Resume after reload, then explicitly start both repositories and reach pending delivery. |
| `shared-repo-contention` | Bind two agents to different spaces sharing a repo. Verify one writer and one queued run with spare slots, then promotion of that same run without a reload. Request an unlock of the new holder; verify it is blocked and remains the owner pending approval, then canceled and unlocked after approval. Capture the space inspector and notification for review. |
| `direction-joint` | Run a joint test over two independently committed fixture repos, preview a direction that pulls in an interface peer, revalidate, invalidate the previous report and expose per-repo receipts on desktop and phone. |
| `joint-missing-field` | The same joint test must fail when the API fixture omits a field the web fixture requires; the failure survives reload and is never shown as a pass. |
| `quick-answers` | Local answers do not create worktrees. A private follow-up reaches one repository only. Toggle cinema and return to overview. |
| `portfolio-history` | Filter two spaces by repository, choose the correct roster, open an old escalation from the global inbox and page backwards through more than 200 messages. |
| `space-analysis` | Research stays read-only. A build waits for confirmation, executes both repositories, verifies the interface and artifact checksum, reworks one step, records acceptance without merging and remains discoverable after reload. |
| `approval-decision` | Approve a gated contract change, answer an escalation, inspect raw logs and code changes, accept the evidence and verify API state. |
| `todo-pomodoro-e2e` | Seed AUTH → API → WEB from `tests/e2e/fixtures/todo-pomodoro`; check parked turns and revised handoff checksum, release downstream runs via UI evidence acceptance, compare delivered files in three isolated worktrees and check source repositories are untouched. |

The TODO/Pomodoro fixtures exercise delivery and handoffs; the Python services
and web sample themselves are not started or certified by this test. The
real-engine smoke is deliberately outside all automatic gates.
