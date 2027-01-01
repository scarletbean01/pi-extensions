# Surface Failure Traces and Attempt Outputs in Factory Status and Viewer

Status: ready-for-agent
Labels: ready-for-agent
Prepared: 2027-01-01 from a grill-with-docs session. Vocabulary follows `GLOSSARY.md` (**Software factory**, **Factory input**, **Launch attempt**, **Run**, **Run outcome**, **Node**, **Command node**, **Delegate node**, **Agent**, **Attempt**, **Attempt output**, **Attempt status**, **Failure trace**, **Restart**, **Settlement**, **Attention item**, **Factory daemon**, **Host**).

## Problem Statement

When a **Software factory** run fails, neither `pi-factory status` nor the Factory Web Viewer shows what actually happened—operators see only metadata (generic error labels, run/attempt IDs, settlement state, or boilerplate attention text):

1. If an **Agent** crashes, aborts, hits a provider/context error, or exits without calling `bootstrap_complete`, its final assistant message and provider error are discarded and replaced with a generic error string.
2. If an **Agent** *does* call `bootstrap_complete` with `failure` or `partial` (persisting its **Attempt output** on disk), or if a **Command node** or **Delegate node** fails, once the **Run** settles (`ended`), `pi-factory status` stops listing nodes, the viewer refuses to mount the run graph or node outputs, **Attention item** cards print hardcoded boilerplate, and receipts show only admission and settlement metadata.
3. If a **Launch attempt** fails before release and is verified as never released, the underlying launch error is overwritten with `"release permission was never committed"`.
4. Automatic **Restart** reports and direct **Run** status/reports likewise omit the **Failure trace** when a node terminates without an **Attempt output**.

## Solution

Capture a bounded, scrubbed **Failure trace** (final assistant text plus sanitized provider error) before closing or settling any **Agent** that terminates without an **Attempt output**, preserve the real launch error on unreleased **Launch attempts**, and mount the latest settled or cleared **Run** in `pi-factory status` and the viewer. Surface failing **Nodes**' **Attempt outputs** (`summary`/`detail`), **Failure traces**, **Command node** error excerpts, and **Delegate node** failure details directly in `pi-factory status`, viewer Attention cards, viewer node outputs, Receipts, carried-over **Restart** reports, and direct `bootstrap` status/reports.

## User Stories

1. As a factory operator, I want an **Agent** that fails or exits without calling `bootstrap_complete` to save its **Failure trace** before closing, so that I can see what the model last wrote and what error stopped it.
2. As a factory operator, I want the **Failure trace** to capture the **Agent**'s latest assistant text in the **Attempt** even if the final turn ended with a tool call, an abort, a session replacement, or a terminal shutdown, so that normal shutdown races do not lose the last response.
3. As a factory operator, I want the **Failure trace** to include the scrubbed provider error message when a model call fails (including recognized connection, authentication, quota, and context-overflow errors), so that I see the real failure reason without exposing raw credentials or private filesystem paths.
4. As a factory operator, I want an **Agent** that *does* call `bootstrap_complete` with `failure` or `partial` to keep its **Attempt output** (`summary`, `detail`, `warnings`, `next_steps`) visible after the **Run** settles, so that the work I paid for is not hidden behind an `ENDED (failed)` badge.
5. As a factory operator, I want failed **Command nodes** (`spawn_error`, `termination_error`, `stderr_excerpt`) and failed **Delegate nodes** (bounded last response / failure detail alongside `error_class`) to appear in the same failure summaries as Pi **Agent** nodes, so that every **Node runner** is equally diagnosable.
6. As a factory operator, I want a pre-release **Launch attempt** proven never to have released to retain its original launch error instead of overwriting it with `"release permission was never committed"`, so that I know why the launch could not start.
7. As a factory operator, I want `pi-factory status <factory>` to stay compact when the latest settled **Run** succeeded (unless `--verbose` is passed), so that healthy factories remain scannable.
8. As a factory operator, I want `pi-factory status <factory>` for a non-succeeded settled or active **Run** (`failed`, `blocked`, `partial`, `needs_attention`) to show the failing/blocked **Nodes** with their **Attempt output** summary/detail or **Failure trace**, so that one CLI command tells me why the factory failed.
9. As a factory operator, I want `pi-factory status <factory> --verbose` to show the full bounded **Attempt output** detail and **Failure trace**, while default `pi-factory status <factory>` shows concise excerpts, so that I control terminal verbosity.
10. As a factory operator, I want the `pi-factory status` list view to show the failing **Node** and a one-line cause in the dim note under a failed factory, so that I can spot the issue across factories at a glance.
11. As a factory operator, I want the viewer's live snapshot and node output endpoint to mount the latest settled or cleared **Run**'s graph and per-node attempts for any **Run outcome** when no newer **Run** is active, so that I can inspect the full graph and every node's output after settlement.
12. As a factory operator, I want the viewer to degrade cleanly to `"unavailable"` (while still showing settlement metadata and any persisted **Failure trace** / **Restart** report summary) if a settled **Run**'s session directory was removed, so that missing files never crash or mislead the viewer.
13. As a factory operator, I want viewer **Attention item** cards for failed runs and recent failed/partial results to display the actual failing-node summary or **Failure trace** excerpt instead of generic boilerplate, so that the Overview and Attention tabs explain the failure immediately.
14. As a factory operator, I want each failed **Run** on a **Factory input**'s Receipt (both API and viewer UI) to show its failing **Nodes**' **Attempt output** summary/detail or **Failure trace**, so that historical inputs are self-explanatory even after newer inputs run.
15. As a factory operator, I want an attempt that has both a non-executing disposition (`needs_attention` or `cancelled`) and a recorded error file to expose both `disposition_reason` and `error_message` (plus **Failure trace**) in viewer output, so that no recorded error is silently omitted.
16. As a factory operator, I want automatic **Restart** runs to receive each failing **Node**'s scrubbed **Failure trace** in their carried-over previous-run report, so that a restarted run knows why a crashed predecessor died without calling `bootstrap_complete`.
17. As a direct `bootstrap` user, I want `bootstrap_status` and `bootstrap_report` to surface the **Failure trace** on failed or `needs_attention` nodes alongside existing error fields, so that direct **Runs** share the same diagnostic clarity.
18. As a maintainer, I want a short ADR recorded in `docs/adr/` explaining the trade-offs behind storing scrubbed **Failure traces** on attempt error records and mounting settled runs from their retained session directories, so that future changes respect those boundaries.

## Implementation Decisions

- **Persist Failure trace on attempt error records:**
  - Extend the worker attempt error record schema additively with optional **Failure trace** fields (`last_response` and `provider_error`, plus optional `captured_at`) while keeping `error` and `model_failure_cause` unchanged for backward compatibility.
  - Capture the current **Attempt**'s latest assistant text from both per-message and end-of-agent lifecycle hooks (scoped to the active **Attempt**, falling back to the most recent non-empty assistant text block in that **Attempt** if the final assistant message was tool-call-only), and capture the provider error message whenever the final assistant stop reason is `"error"`.
  - Apply deterministic bounds and scrubbing (path and credential/token redaction) before persisting to disk and again when projecting to operator surfaces, so blocked paths, API keys, bearer tokens, and control characters never leak into error files, status output, or viewer JSON.
  - Write the **Failure trace** on all abnormal termination paths (idle settlement without completion, session shutdown, cancellation/abort after work began) without overwriting an existing **Attempt output** or an earlier more specific error record.
- **Normalize failing-node summaries across all Node runners:**
  - Introduce a single shared failure-summary extractor over resolved **Node** observations that covers Pi **Agents** (**Attempt output** `summary`/`detail` when completed as `failure`/`partial`, or **Failure trace** `last_response` / `provider_error` / `error`), **Command nodes** (spawn error, termination error, stderr excerpt), and **Delegate nodes** (bounded failure response/detail extracted from the delegate's saved transcript/evidence alongside `error_class`).
  - Reuse this shared projection across `pi-factory status`, viewer **Attention item**s, Receipt run summaries, and previous-run **Restart** reports so no surface invents its own extraction logic.
- **Preserve pre-release launch errors:**
  - When a **Launch attempt** is verified as `proven_not_released`, retain the original launch error message in the stored attempt record, falling back to `"release permission was never committed"` only when no launch error message was recorded.
- **Mount latest settled/cleared runs in status and viewer:**
  - Generalize retained-run loading so both active factories (when no newer unreleased or active **Run** supersedes the latest settled/cleared **Run**) and deleted factories can mount the latest settled/cleared **Run**'s graph and per-attempt node outputs directly from its retained session directory, keeping `state: "ended"` and **Settlement** fields intact.
  - When the retained session directory is missing or marked removed, keep `state: "ended"` and report graph/output evidence as `"unavailable"` while preserving **Settlement** metadata and store-backed failure reasons.
  - Fix the viewer node-output projection so attempts with a recorded non-executing disposition still surface `error_message` and **Failure trace** fields whenever an attempt error record exists.
- **Surface failure details in `pi-factory status`, Viewer UI, Restarts, and `bootstrap`:**
  - Expand `pi-factory status <factory>` for non-succeeded settled or active **Runs** to render failing/blocked **Nodes** with their **Attempt output** or **Failure trace** (excerpted in default mode, full bounded text in `--verbose`), while keeping succeeded settled **Runs** compact unless `--verbose` is given. Include the failing **Node** and short cause in the factory list's note line.
  - Update viewer attention cards and UI rendering so failed-run and recent-result items show the failing-node summary / **Failure trace** instead of static boilerplate, and add per-run failing-node summaries to the Receipt API and Receipt UI.
  - Include scrubbed **Failure trace** entries in the carried-over previous-run report for automatic **Restarts** and surface **Failure trace** in `bootstrap_status` and `bootstrap_report`.
- **Architecture Decision Record & Docs:**
  - Add ADR `0023` documenting (a) persisting scrubbed **Failure traces** on attempt error records instead of reading raw Pi session transcripts or terminal scrollback on read paths, and (b) mounting settled **Runs** from their retained session directories instead of duplicating full run graphs into SQLite. Update `bootstrap` and viewer docs where existing wording prohibited copying scrubbed provider errors or mounting settled runs.

## Testing Decisions

- **Preferred test seams (existing high-level seams, no new unit-only internal seams):**
  1. **Worker / Pi runtime seam** (prior art: existing worker lifecycle and model-failure test suites): exercise Pi agent lifecycle hooks (`message_end`, `agent_end`, `agent_settled`, `session_shutdown`, `bootstrap_complete`) to verify **Failure trace** capture across normal exits, tool-only final turns, aborts, provider errors (including `connection`/`authentication`/`quota` and context overflow), credential/path redaction, and non-interference with `bootstrap_complete`.
  2. **Factory CLI + Viewer HTTP/SPA seam** (prior art: existing daemon status, restart, and web viewer test suites): drive failed, settled, pre-release, command, and delegate runs and assert end-to-end behavior through `pi-factory status` (default, `--verbose`, `--json`, list and detail), viewer HTTP endpoints (`/live`, `/output`, `/queue`, `/receipts`), viewer SPA rendering, **Restart** previous-run report generation, and `bootstrap_status`/`bootstrap_report`.
- Good tests verify external observable behavior (persisted JSON contracts, CLI text/JSON output, viewer API responses, DOM rendering, redaction invariants) rather than internal helper functions.

## Out of Scope

- Storing or streaming full multi-turn conversation transcripts or raw terminal scrollback in `status`, the viewer, or SQLite.
- Changing how `bootstrap_complete` validates contracts, required checks, or review verdicts.
- Modifying `GLOSSARY.md` beyond the **Failure trace** definition already added, or duplicating full node execution graphs into SQLite tables.
- Altering **Settlement** criteria, **Capacity hold** rules, or **Restart** eligibility policies.

## Further Notes

- Builds cleanly alongside the `stuck-run-reporting` spec (`pi-factory receipt` and active-run recorded-error fixes) without changing receipt short forms or active-run action suggestions.
- All user-facing text extracted from **Failure traces** and **Attempt outputs** must pass through the existing operator text sanitization and blocked-path/artifact redaction pipeline before leaving the reader or worker boundary.
