# Mission workspace UX review

Date: 2026-12-07
Audience: first-time operator

## Mental model

A new operator needs one answer at every moment: **what do I do next, and what
happened before this?** The workspace should therefore be organised around the
mission lifecycle, not around backend entities:

1. Confirm repositories and engines.
2. Dispatch the upstream contract.
3. Read the collaboration as a sequence of exchanges.
4. Accept the handoff and release downstream.
5. Inspect evidence only when needed.

## Page-by-page decisions

| Page | Current problem | Decision |
|---|---|---|
| Overview | Metrics, DAG, live panel and action strip compete for attention. | Keep hero + next action/start guide + DAG/live panel. Secondary metrics collapsed. |
| Missions | Dense dossier repeats the same data as Overview. | Use it as a portfolio/switcher; keep the mission workspace as the default place to work. |
| Collaboration | Wall of message cards; no sense of exchange count, order, duration or recipient. | Replace the wall with a sequence diagram: project lifelines, sender→recipient arrows, summary counts, expandable message detail. Keep governance and dispatch. |
| Runs | Filter bar and wide table dominate before a run is selected. | Keep filters but collapse on narrow screens; emphasise status, elapsed time and live output. |
| Artifacts | Statistics and type distribution compete with the reviewable list. | Collapse statistics; keep list + preview as the focus. |
| Decisions | Two tabs are acceptable; detail panel should guide selection. | Keep two tabs; right panel explains how to select an item. |
| Projects & engines | Advanced columns and hardware-like telemetry overwhelm. | Hide advanced columns by default; show resolved command, model, probe status and clear readiness. |
| Settings | Engine cards are dense. | Keep one card per engine with command, status, model, probe and numeric limits; no hidden scroll trap. |

## Engine-specific reality

Different CLIs have different launch contracts:

- PI requires `--print` for a one-shot run and resolves its own provider/models.
- DSH requires `--profile headless --json`; session IDs must already exist.
- OpenCode requires `ses…` session IDs and `--auto` for unattended runs.
- Provider quota, missing credentials and invalid model catalogs must be surfaced
  as actionable run errors, not generic “exited non-zero” text.
- Operators need live stdout/stderr and an idle/stalled indicator, because a
  coding turn can legitimately run for minutes.

## Collaboration sequence design

The centre column should answer four questions at a glance:

- **How many exchanges?** Summary chips: messages, project-to-project exchanges,
  participants, handoffs, elapsed span.
- **Who talked to whom?** One lifeline per project; arrows from author to
  recipient.
- **In what order and how long?** One row per message in chronological order,
  with timestamp and delta from the previous message.
- **What was said?** Click an arrow to expand the full body; never render every
  body in the diagram.

On narrow screens the diagram becomes horizontally scrollable or falls back to
a compact one-line list; the governance column moves below the timeline.
