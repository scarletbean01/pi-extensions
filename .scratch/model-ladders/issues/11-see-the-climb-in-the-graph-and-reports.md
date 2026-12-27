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
