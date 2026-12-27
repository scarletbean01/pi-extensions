# 15: Per-model metrics and viewer display

**What to build:** An operator can see whether a cheap first rung pays for itself. Factory metrics count results per model, and the web viewer shows the climb. See the spec's *Display*.

**Spec:** [spec.md](../spec.md). User stories: 54–57.

**Blocked by:** [11: See the climb in the graph and reports](11-see-the-climb-in-the-graph-and-reports.md), [13: A used-up ladder asks a person instead of restarting](13-a-used-up-ladder-asks-a-person.md)

**Status:** ready-for-agent

- [ ] For each model, metrics report how many nodes it finished, how many it passed up the ladder and how often it was unavailable.
- [ ] A move to a fallback persona is counted separately from a move to the next rung.
- [ ] Missing or damaged evidence is reported as unavailable with a reason, never as zero.
- [ ] The numbers appear in `/factory metrics`, its JSON output and the viewer.
- [ ] The viewer shows a node's current model, try and rung, and its attempt history with reasons and skipped rungs.
- [ ] Text from models or providers is scrubbed and bounded like other viewer content.
- [ ] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.
