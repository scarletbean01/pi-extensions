# 11: See the climb in the graph and reports

**What to build:** While a run is going, the graph shows which model a node is on and how far up its ladder it is. Afterwards, the report explains every attempt. See the spec's *Display*.

**Spec:** [spec.md](../spec.md). User stories: 46, 54–56.

**Blocked by:** [07: Unreachable rungs are skipped](07-unreachable-rungs-are-skipped.md), [08: Rejections climb the builder's ladder](08-rejections-climb-the-builders-ladder.md)

**Status:** ready-for-agent

- [ ] The run graph shows the current model, try and rung, for example `nemochonk 2/3 · rung 1/2`. Narrow layouts drop this detail before node names.
- [ ] The Loop badge still works in loops, and the two markers can't be mistaken for each other.
- [ ] A node with a ladder is always drawn as one node, however many agents it has used.
- [ ] The report lists attempts in order with model, Thinking level, outcome and the reason for moving on, plus skipped rungs marked as unavailable.
- [ ] Token usage is attributed to the model that spent it.
- [ ] Nodes without a ladder look the same as before.
- [ ] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.

## Notes

- Decided by the user on 2026-12-28: when a ladder's last try ended `partial` and the remaining rungs are unreachable, the node ends `partial`, so that the last try's result stands (spec story 22) and normal dependency rules apply. Today it ends `failure`. The reason still names the unreachable models, and `ended_unreachable` stays set on the final record so that Restart applies. This is an exception to ticket 07's "if no rung is left, the node fails".
- From ticket 07's review: the report can contradict status. When the last attempt leaves no result, `assembleReportEntries` (`bootstrap/observation.ts`) shows an earlier attempt's result and status instead of the final ladder record. Report the final record's outcome and reason, and use a result only if it belongs to the last attempt. Test `partial` and `failure` followed by an unreachable model.
