# 01: Clean dispatcher status, report, and dry-run plan formatting

**What to build:** Streamline dispatcher status and dry-run responses so completed runs never emit contradictory guidance, duplicate per-node results, or repeated per-node `write_scope` warnings, and `dry_run` responses emit concise staged plan summaries without redundant boilerplate.

Spec: `../spec.md` (User Stories 6–10; Implementation Decisions: Section 2; Testing Decisions: Seam 1).

**Blocked by:** None (can start immediately)

**Status:** done (accepted by owner with recorded exceptions) — criterion 1 holds only for a saved or proven-fresh report (see below)

- [ ] When `bootstrap_status` reports a run where `on_success` automatic cleanup finished (`status: "cleaned"`) and `auto_report` saved or preserved a report inline, the cleanup message reports that the run succeeded, was cleaned up automatically, and where the report was saved—and does not instruct the model to call `bootstrap_report`.
- [x] When `auto_report` was disabled (`auto_report: false` or `wait_ms` omitted/zero) or failed, `bootstrap_status` still instructs the model to call `bootstrap_report` (or retry `bootstrap_cleanup` on cleanup errors).
- [x] When `bootstrap_status` renders both agent states and an inline `auto_report` result, per-node statuses and summaries are not duplicated in the report digest while preserving the saved report path and any report-only metadata (`nodeCounts`, `learnedConstraints`, non-empty `steering`).
- [x] When multiple **Node**s share an identical `write_scope` status and reason (such as `Snapshot exceeded 536870912 bytes`), per-node lines display a compact badge without repeating the parenthetical reason string, and the shared reason appears once as a run-level `write_scope` note; distinct per-node reasons or violations remain shown per node.
- [x] Condensed `dry_run` plan formatting omits redundant advisory prose, full persona/extension file paths, and unchanged/empty policy boilerplate while preserving `plan_id`, topology/workspace/timeout summary, deadlines, graph edges, warnings, ownership conflicts, `read_paths`/`write_paths`, decision contracts, and clipped `sub_task`.
- [x] Dispatcher tool tests verify all formatting behaviors and pass without regressions.

## Verification (2026-12-22)

Implementation was already on `main`; each criterion was re-checked against current code and tests.

1. **Not met as written (deliberate).** A newly saved or proven-fresh preserved report emits no `bootstrap_report` instruction (`formatAutomaticCleanup` in `bootstrap/reporting.ts`; `bootstrap/tools.test.ts` "bootstrap_status auto_report defaults and factory-managed refusals"). A preserved report that is stale, or whose freshness cannot be confirmed, *does* ask for a `bootstrap_report` refresh call. Commit `a3535b5` added this so a stale report is not presented as current; `bootstrap/automatic-cleanup.test.ts` "formatAutomaticCleanup asserts no bootstrap_report needed only when existing report freshness is proven" pins it.
2. Met. `waitAndFormatStatus` in `bootstrap.ts` and `formatAutomaticCleanup`; the opt-out and corrupt-report cases in the same `tools.test.ts` test; cleanup-error retry in `automatic-cleanup.test.ts`.
3. Met. `omitResults` in `bootstrap.ts` / `formatReportDigest`; `tools.test.ts` asserts no per-node result line in the digest, with `next`, audit, steering and node counts kept. A stale preserved report repeats results on purpose, because they differ. For **Loop body** runs the report-only attempt history still lists each attempt's summary, including the latest.
4. Met. `formatAgentStates` shared `Write scope (N nodes: ...)` note; `tools.test.ts` "bootstrap_status deduplicates identical unknown write_scope reasons across multiple nodes" and `write-scope.test.ts` (two distinct reasons, plus a per-node violation).
5. Met. `formatPlan` in `bootstrap/reporting.ts`; `tools.test.ts` dry-run tests (no `ownership_contract`, no Coms path, no empty `risk_lanes`, extension filenames only).
6. Met by the full suite run recorded in ticket 05.
