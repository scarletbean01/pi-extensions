# 04: Widget layout: stay horizontal for skip edges, planar fan-out and general joins

**What to build:** Stop `renderHorizontal` (`bootstrap/graph-view.ts`) returning `null` for graphs that fit the terminal. Extend the existing layout and gap routing behind the same `renderGraph(model, width, theme)` interface; do not rewrite the renderer.

1. **Skip edges across rows (finding A1, ~447-449).** Allow any number of skip edges in multi-row graphs by routing each through the intermediate levels as a pass-through lane (a virtual node), instead of refusing when `numRows > 1` or there is more than one.
2. **Planar fan-out (A2, ~242-256, ~473).** Align rows to parents and children (sparse rows) so planar graphs such as a diamond-of-diamonds (1→2→4→2→1) no longer produce overlapping gap components.
3. **General joins (A3, ~390-406, ~472).** Draw a connected group of `m` sources and `n` destinations in one gap (`K2,2` and larger bipartite bundles, crossings with `┼`) using one routing column per bundle edge, instead of accepting only straight, star and the 3-edge 2×2 skews.

Fall back to vertical only when the result genuinely cannot fit `width`. Graphs the old code already rendered horizontally stay byte-identical (spec decision).

Spec: `../spec.md` (Decisions: visual contract, never loses information). Findings: `../findings/widget-findings.md` A1–A3 and the scenario matrix (2, 3, 5, 10, 12); fixtures in `../findings/repro-graph-widget.ts`. Re-verify every cited line against the code before editing.

**Blocked by:** 02

**Delegation tier:** agy `gemini-4-hydrogen-high`

**Status:** not started

- [ ] Scenarios 2 (diamond-of-diamonds), 3 (asymmetric branches with skip edges), 10 (`K2,2`) and 12 render horizontally at width 160, and each connector joins its neighbours (structure test, not only snapshot).
- [ ] Scenario 5 (the 18-node DAG) renders horizontally when it fits at width 160, or falls back losslessly (every node drawn or counted) when it does not.
- [ ] Every graph rendered horizontally by the code before this ticket renders byte-identically (existing snapshots plus a recorded corpus of the fixtures that rendered horizontally before).
- [ ] Property test over generated DAGs (random fan-out/fan-in, skip edges, up to 20 nodes): no line exceeds `width`, no node lost, no overwritten connector, deterministic output for equal input.
- [ ] Planning-time cost stays bounded: rendering the 18-node fixture takes under 50 ms in the test machine's run, recorded in the verification note.
- [ ] `bootstrap/README.md`, `bootstrap/HOST.md` and `GRAPH-SPEC.md` §9 contain no claim contradicted by this change.
- [ ] Follow-ups from ticket 02 review: in a horizontal layout cut by the height limit the last drawn node keeps its `↺` badge row (one root fanning out to 12 loop nodes at w=40 shows `n10` without its badge above `+1 more`); vertical edge-annotation lines do not silently cut an edge list.
