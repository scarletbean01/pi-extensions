# 11: See the climb in the graph and reports

**What to build:** While a run is going, the graph shows which model a node is on and how far up its ladder it is. Afterwards, the report explains every attempt. See the spec's *Display*.

**Spec:** [spec.md](../spec.md). User stories: 46, 54–56.

**Blocked by:** [07: Unreachable rungs are skipped](07-unreachable-rungs-are-skipped.md), [08: Rejections climb the builder's ladder](08-rejections-climb-the-builders-ladder.md)

**Status:** done

- [x] The run graph shows the current model, try and rung, for example `nemochonk 2/3 · rung 1/2`. Narrow layouts drop this detail before node names.
- [x] The Loop badge still works in loops, and the two markers can't be mistaken for each other.
- [x] A node with a ladder is always drawn as one node, however many agents it has used.
- [x] The report lists attempts in order with model, Thinking level, outcome and the reason for moving on, plus skipped rungs marked as unavailable.
- [x] Token usage is attributed to the model that spent it.
- [x] Nodes without a ladder look the same as before.
- [x] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.

## Notes

- Decided by the user on 2026-12-28: when a ladder's last try ended `partial` and the remaining rungs are unreachable, the node ends `partial`, so that the last try's result stands (spec story 22) and normal dependency rules apply. Today it ends `failure`. The reason still names the unreachable models, and `ended_unreachable` stays set on the final record so that Restart applies. This is an exception to ticket 07's "if no rung is left, the node fails".
- From ticket 07's review: the report can contradict status. When the last attempt leaves no result, `assembleReportEntries` (`bootstrap/observation.ts`) shows an earlier attempt's result and status instead of the final ladder record. Report the final record's outcome and reason, and use a result only if it belongs to the last attempt. Test `partial` and `failure` followed by an unreachable model.
- Implemented in ticket 11:
  - `decideLadderStep` returns `final_outcome: "partial"`, `last_partial_stands: true`, `standing_attempt_id`, `standing_instance_id`, and `ended_unreachable: true` when the last counted try ended `partial` (not rejected) and remaining rungs are unreachable. `ladder-runner.ts` points `last_key`/`last_instance_id`/`last_attempt_id`/`last_attempt` on `<root>.ladder-final.json` at that standing partial attempt so downstream `allow_partial` dependents and handoff/admission readers find the real result file while `ended_unreachable: true` remains set for ticket 13 Restart eligibility.
  - `buildLadderReportHistory` (`bootstrap/model-ladder.ts`) builds `ReportLadderHistory` (`version: 1`) from `LadderAttemptRecord[]` (now carrying per-attempt `usage?: CompletionUsageState`) using `decideLadderStep` for each attempt's `next_reason`, ordered attempts, `skipped_rungs`, and `usage_by_model` (plus `usage_unavailable_count` / `usage_unavailable_by_reason`). Ticket 15 can reuse `ladder_history` / `LadderAttemptRecord.usage`.
  - Fixed BUG-18 (`assembleReportEntries` and `status()` reconcile `results`, `result_status`, `summary`, `execution_state`, `execution_reason` strictly against `ladder_final.last_key`) and t07-review finding #2 / likely BUG-19 (`model_failure_cause` cleared/recomputed strictly from the final attempt when finalized).
  - Graph renderer (`bootstrap/graph-view.ts`) and live widget (`bootstrap/graph-widget.ts`) display `<model> <try>/<rung_tries> · rung <rung>/<total_rungs>` on annotation rows (paired as `↺ n/m  [<model> <try>/<rung_tries> · rung <rung>/<total_rungs>]` inside loops) and drop ladder details before verdicts, gaps, or node names (tier `a2` in horizontal, dropped first in vertical). Non-ladder nodes render identically.
