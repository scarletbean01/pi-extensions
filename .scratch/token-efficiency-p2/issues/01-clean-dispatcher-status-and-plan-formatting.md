# 01: Clean dispatcher status, report, and dry-run plan formatting

**What to build:** Streamline dispatcher status and dry-run responses so completed runs never emit contradictory guidance, duplicate per-node results, or repeated per-node `write_scope` warnings, and `dry_run` responses emit concise staged plan summaries without redundant boilerplate.

Spec: `../spec.md` (User Stories 6–10; Implementation Decisions: Section 2; Testing Decisions: Seam 1).

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] When `bootstrap_status` reports a run where `on_success` automatic cleanup finished (`status: "cleaned"`) and `auto_report` saved or preserved a report inline, the cleanup message reports that the run succeeded, was cleaned up automatically, and where the report was saved—and does not instruct the model to call `bootstrap_report`.
- [ ] When `auto_report` was disabled (`auto_report: false` or `wait_ms` omitted/zero) or failed, `bootstrap_status` still instructs the model to call `bootstrap_report` (or retry `bootstrap_cleanup` on cleanup errors).
- [ ] When `bootstrap_status` renders both agent states and an inline `auto_report` result, per-node statuses and summaries are not duplicated in the report digest while preserving the saved report path and any report-only metadata (`nodeCounts`, `learnedConstraints`, non-empty `steering`).
- [ ] When multiple **Node**s share an identical `write_scope` status and reason (such as `Snapshot exceeded 536870912 bytes`), per-node lines display a compact badge without repeating the parenthetical reason string, and the shared reason appears once as a run-level `write_scope` note; distinct per-node reasons or violations remain shown per node.
- [ ] Condensed `dry_run` plan formatting omits redundant advisory prose, full persona/extension file paths, and unchanged/empty policy boilerplate while preserving `plan_id`, topology/workspace/timeout summary, deadlines, graph edges, warnings, ownership conflicts, `read_paths`/`write_paths`, decision contracts, and clipped `sub_task`.
- [ ] Dispatcher tool tests verify all formatting behaviors and pass without regressions.
