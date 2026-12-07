# GOAL: Make RELAY a usable multi-repo collaboration workspace with real engine feedback

Status: in progress
Owner: operator + subagents
Started: 2026-12-07

## Outcome

A first-time operator can open the mission workspace, understand what to do next,
see live engine output and engine-specific failures, read the collaboration as a
visual sequence (who said what to whom, in what order, how long it took), and
run the three-repo TODO + Pomodoro mission against real harness CLIs.

## Tasks

- [x] T1. Fix real engine invocation and scheduling diagnostics.
  - Windows `.cmd` shim resolution, correct PI/DSH/OpenCode args, live stdout+stderr chunks, idle/stall warning, real elapsed time and actionable failure classification.
  - Resolve Windows npm CLI shims (`pi.cmd`, `dsh.cmd`, `opencode.cmd`).
  - Correct DSH / OpenCode / PI launch arguments.
  - Stream stdout **and** stderr into the run log and `run.log.chunk` SSE events.
  - Expose last-output time, idle seconds and stalled warning.
  - Compute real elapsed time instead of `00:00:00`.
  - Classify quota / auth / model / command-not-found failures into actionable text.
- [x] T2. Replace hard-coded 5 steps with engine-derived steps.
  - Persisted `RunStep` records parsed from PI / DSH / OpenCode JSON-lines events; tool calls, active/done/failed state, durations and summaries.
  - Parse PI / DSH / OpenCode event streams into persistent step records.
  - Show tool/step labels, state, duration and tool-call counts from real events.
  - Keep an empty state before the engine emits its first step.
- [x] T3. Redesign the collaboration room around visual interaction.
  - Sequence diagram with project lifelines, sender→recipient arrows, summary counts, pair counts, chronological deltas, expandable detail and compact mobile log.
  - Communication summary: message count, exchanges, participants, elapsed time.
  - Sequence diagram with project lifelines and sender→recipient arrows.
  - Chronological labels, type, duration and expandable full message.
  - Mobile fallback that remains readable.
- [x] T4. First-time-user simplification and responsive polish.
  - Guided overview, collapsed metrics/statistics, collapsible filters, advanced project columns, settings disclosures, mobile card tables and 760/900/1180 breakpoints.
  - Guided overview, collapsed secondary metrics.
  - Less-dense runs/artifacts/projects pages.
  - Responsive layouts at 1180 / 900 / 760 widths.
- [x] T5. Real engine execution validation.
  - Created and registered `F:\Project\TodoPomodoro\{web,api,auth}`.
  - Real PI mission `TODO + Pomodoro real run (fixed)` (`MSN-D5BECAD6`) passed all three handoffs.
  - Delivered files merged into the project repos; AUTH 7 tests and API 17 tests pass.
  - DSH and OpenCode hit the real provider quota (429 / insufficient_quota); PI completed.
  - Evidence: `F:\Temp\relay-live\engine-smoke-report.json`, `F:\Temp\relay-live\real-todo-report.json`.
- [x] T6. Regression and acceptance.
  - `cargo test` 35 lib tests + scenario suite; clippy/fmt clean.
  - Full acceptance: 24 API + 11 UI cases pass.
  - Real engine smoke: PI passes with 11 derived steps and live output; DSH/OpenCode surface quota errors.
  - Visible audit: no page overflow at 760/900/1024/1280/1440; responsive screenshots in `F:\Temp\relay-live\shots\responsive-*.png`.
- [x] T7. Commit and push to GitHub.
  - Initial commit `b2315c8`; final follow-up commit contains engine/UI/Tauri fixes.
- [x] T8. Package the desktop executable with the backend embedded.
  - Tauri v2 shell embeds the Rust control plane and `web/dist` via `include_dir`; runtime data lives in `%APPDATA%\com.relay.desktop`.
  - Built `src-tauri/target/release/relay-desktop.exe` and copied it to `release/RELAY.exe` (~18 MB).
  - Packaged app verified: embedded `/api/v1/health` is nominal, `window.relayDesktop` bridge is present, window controls render, and the app resolves `pi.cmd`, `dsh.cmd`, `opencode.cmd` from this machine.
- [x] T9. Surface the engine's real result inside node details.
  - The run drawer now opens with a full-width outcome banner: state, reason/summary, elapsed time, files and test counts.
  - The engine's final message is persisted as `engineResult` and rendered in a dedicated “引擎返回” block so a finished turn is distinguishable from a failed one at a glance.
  - The collaboration thread card shows the latest turn result, and the live panel shows success as well as failure.
  - Real PI run `RUN-58354662` returned `ENGINE RESULT OK`; the packaged app renders it in the drawer.
- [x] T10. Make the dispatched engine prompt inspectable in node details.
  - `Run.prompt` is returned by the run API and rendered at the top of the drawer overview under “下发提示词”, before the execution summary.
  - Long prompts scroll in place with “展开全部 / 收起”, can be copied in one click, and show their source path (`<worktree>/.relay/prompt.md`).
  - Scenario coverage asserts the dispatched prompt round-trips through the run API; packaged `release/RELAY.exe` was verified with a real PI run.
- [x] T11. Read and edit native engine configuration from the console.
  - PI reads `settings.json` + `models.json`; DSH reads the headless `cordis.patch.yml`; OpenCode reads `opencode.json` and its `models` catalog.
  - Settings exposes provider, model and reasoning-effort pickers with the resolved native path, native values and warnings.
  - “保存到引擎” writes a timestamped backup, then updates only the engine-selection keys: PI `settings.json`, DSH `agent-default-model`, OpenCode `model`.
  - Runs snapshot `provider / model / reasoningEffort`; PI applies model via settings and appends `--thinking`, OpenCode appends `--model provider/model#variant`, DSH uses its native headless profile.
  - Real PI run `RUN-5F109654` completed with `relay/gpt-5.6-luna · max`; OpenCode `RUN-6C2A5D40` reached the configured provider and surfaced a real 429 quota error.
- [x] T12. Make failed DAG nodes and broken dependencies obvious.
  - Failed nodes use a coral border, alert icon, status badge, failure summary and tooltip.
  - Every dependency touching a failed node is dashed red and carries a pulsing exclamation break marker; clicking the link opens the failed run.
  - The rail header shows “失败断链” counts and the legend includes the failed-link style; responsive layouts keep the failure banner visible when the SVG is hidden.
- [x] T13. Remove the Windows console flash and unify the engine pickers.
  - Every child process (engine launch, probe, `opencode models`, `git`, `taskkill`) now uses `CREATE_NO_WINDOW` on Windows, so opening Projects & Engines or dispatching a run never opens a command prompt window.
  - Provider, model and reasoning all use the shared `Picker` component; the native `<select>`/`<datalist>` controls were removed.
  - The model picker searches the engine catalog, shows the model ID with its display name, includes a custom current value, and switches to the first valid model when the provider changes.
  - UI acceptance asserts zero native selects/datalists and nine shared pickers across the three engine panels.
- [x] T14. Find a working DSH model and run a real three-repo collaboration.
  - Swept the native DSH catalog in cost order; the first candidate, `magpie/opencode-go/iceman-contributor-free`, completed a real probe in 8s with `DSH MODEL OK`.
  - Mission `MSN-B197A9D5` (`MSN-DE35B87D`) ran AUTH → API → WEB through DSH: all three turns passed, both dependency edges froze with handoffs, and the room records 6 messages / pair counts.
  - AUTH added `GET /version` + test (8 tests pass), API added `GET /version` + test (18 tests pass), WEB added the service-versions footer.
  - The three branches were fast-forwarded into `F:\Project\TodoPomodoro\{auth,api,web}` and re-tested there.
- [x] T15. Fix stale base commits and false test counts found during the DSH run.
  - Every new turn now resolves the repository's current `HEAD` and persists it, instead of branching from a stale registry snapshot.
  - `parse_tests` only accepts machine-generated summaries; agent prose such as “sandbox failed” no longer becomes 192 fake failed tests.
  - Startup re-parses affected historical run logs once, repairing false failure counts while keeping real failing summaries.
  - The collaboration thread now adopts the harness used by the dispatched turn, so the room shows DSH rather than the project default.
- [x] T16. Adapt PI model selection and add the default collaboration coordinator.
  - PI now resolves model catalogs correctly, repairs legacy `compat.thinkingFormat: "reasoning_effort"` to `"openai"` with a backup, and passes explicit `--provider/--model/--thinking`.
  - PI API errors inside the JSON event stream (`stopReason: "error"`) now fail the run instead of being counted as completed.
  - Real PI run `RUN-5B16D06E` completed with `deepseek / deepseek-flash / high` and returned `PI ADAPT OK`.
  - Each mission has a default PI coordinator. Before dispatch it returns allow/block; before acceptance it returns approve/rework. Decisions are persisted on the mission and run, shown in the collaboration room and run drawer.
  - Coordinator approval auto-accepts a waiting run, creates a handoff draft when an outbound dependency needs one, freezes the edge and closes the mission when every thread is complete.
  - Real checks: preflight allow 4.7s (`MSN-E867B156`), dependency-order block 4.3s (`MSN-A2A5A3AC`), file delivery auto-accepted (`MSN-46025E6E`), and a two-repo AUTH → API coordinator-managed handoff completed (`MSN-83E2BDF0`).

## Evidence

- Live mission: `TODO + Pomodoro real run (fixed)` (`MSN-D5BECAD6`)
- Real project dirs: `F:\Project\TodoPomodoro\{web,api,auth}`
- Engine smoke: `F:\Temp\relay-live\engine-smoke-report.json`
- Live output: `F:\Temp\relay-live\live-output-report.json` (237 streamed lines, 15 derived steps, 9s)
- Overflow report: `F:\Temp\relay-live\overflow-report.json`
- Screenshots: `F:\Temp\relay-live\shots\final-collab.png`, `final-overview.png`, `final-runs.png`, `final-projects.png`, `final-live-output.png`
- Responsive screenshots: `F:\Temp\relay-live\shots\responsive-{900,760}-*.png`
