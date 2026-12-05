# 04: Widget layout: stay horizontal for skip edges, planar fan-out and general joins

**What to build:** Stop `renderHorizontal` (`bootstrap/graph-view.ts`) returning `null` for graphs that fit the terminal. Extend the existing layout and gap routing behind the same `renderGraph(model, width, theme)` interface; do not rewrite the renderer.

1. **Skip edges across rows (finding A1, ~447-449).** Allow any number of skip edges in multi-row graphs by routing each through the intermediate levels as a pass-through lane (a virtual node), instead of refusing when `numRows > 1` or there is more than one.
2. **Planar fan-out (A2, ~242-256, ~473).** Align rows to parents and children (sparse rows) so planar graphs such as a diamond-of-diamonds (1→2→4→2→1) no longer produce overlapping gap components.
3. **General joins (A3, ~390-406, ~472).** Draw a connected group of `m` sources and `n` destinations in one gap (`K2,2` and larger bipartite bundles, crossings with `┼`) using one routing column per bundle edge, instead of accepting only straight, star and the 3-edge 2×2 skews.

Fall back to vertical only when the result genuinely cannot fit `width`. Graphs the old code already rendered horizontally stay byte-identical (spec decision).

Spec: `../spec.md` (Decisions: visual contract, never loses information). Findings: `../findings/widget-findings.md` A1–A3 and the scenario matrix (2, 3, 5, 10, 12); fixtures in `../findings/repro-graph-widget.ts`. Re-verify every cited line against the code before editing.

**Blocked by:** 02

**Delegation tier:** agy `gemini-4-hydrogen-high`

**Status:** done — merged to feature/graph-command-and-widget-fixes

- [x] Scenarios 2 (diamond-of-diamonds), 3 (asymmetric branches with skip edges), 10 (`K2,2`) and 12 render horizontally at width 160, and each connector joins its neighbours (structure test, not only snapshot).
- [x] Scenario 5 (the 18-node DAG) renders horizontally when it fits at width 160, or falls back losslessly (every node drawn or counted) when it does not. (verified: scenario 5 needs width 206 and renders vertical and lossless at 160; ticket 05 compaction is expected to make it fit)
- [x] Every graph rendered horizontally by the code before this ticket renders byte-identically (existing snapshots plus a recorded corpus of the fixtures that rendered horizontally before).
- [x] Property test over generated DAGs (random fan-out/fan-in, skip edges, up to 20 nodes): no line exceeds `width`, no node lost, no overwritten connector, deterministic output for equal input.
- [x] Planning-time cost stays bounded: rendering the 18-node fixture takes under 50 ms in the test machine's run, recorded in the verification note.
- [x] `bootstrap/README.md`, `bootstrap/HOST.md` and `GRAPH-SPEC.md` §9 contain no claim contradicted by this change.
- [x] Follow-ups from ticket 02 review: in a horizontal layout cut by the height limit the last drawn node keeps its `↺` badge row (one root fanning out to 12 loop nodes at w=40 shows `n10` without its badge above `+1 more`); vertical edge-annotation lines do not silently cut an edge list. (qualified by review: the badge row is kept only when that does not hide an extra node, "never hide more nodes than base" wins)

## Verification note (merged, ticket head c4fbc90, merge 3f40599)

- Change: `bootstrap/graph-view.ts` gains an extended horizontal layout (skip-edge pass-through lanes, planar row alignment, general m×n joins with one routing column per edge; `┼` is a strict crossing in the new layout) tried after the old dense layout fails and chosen only when it hides no more nodes than the old behaviour; vertical `↓` edge lists wrap or compact (`,+K` marker) and never cut an id; loop badge row kept under the height cap only when that hides no extra node; `GRAPH-SPEC.md` §9 and `bootstrap/README.md` updated.
- Review: three Opus medium rounds (the maximum). Round 1 FAIL (ambiguous `┼` drew edges not in the model; the horizontal layout hid more nodes than vertical; the badge rule hid an extra node). Round 2 FAIL (fork points still drawn as `┼`; the badge rule still hid a node at default height). Round 3 PASS. Reviewer harness over 212,652 height-sweep renders and 41,411 base-horizontal renders: 0 byte changes, 0 extra hidden nodes, `+N more` exact; strict decoder 0 bad over 8,734 new horizontal drawings plus a 6,000-graph adversarial sweep. Timing: scenario 5 about 2 ms at w=160, worst random 20-node render 3.7 ms.
- Byte-identical: all 198 base-horizontal corpus cases (builder) and all 41,411 base-horizontal reviewer renders identical; 23 snapshots unchanged; the committed corpus test passes against the base renderer, so it pins base output.
- Tests: focused 6 files 301/301 (twice); `node bootstrap/run-tests.ts runtime` 60/60.
- **For the user:** `graph-view.ts` grew from 1,093 to 1,943 lines; about 680 are a second horizontal renderer (own row assignment and grid router) beside the old dense one, kept only so base output stays byte-identical. This is closer to the router the spec rejected than the spec intended; ticket 07 lists dedupe options (shared edge styling, shared loop-annotation widening, one barycenter helper, possibly migrating clean dense layouts onto the new renderer when byte-identity can be proven or the transitions are accepted).
- Open non-blocking: a dead skip lane that ends in a merge has no plain-text `✗` of its own (the single `✗` lands on the destination's shared tail; colour still shows it): put the `✗` on the lane's first segment (ticket 05); when the dense renderer returns nothing the older extended layout is never tried again after compaction (ticket 05 should retry the extended layout with compaction); legacy dense drawings still use `┼` as a fork in stars and some legacy merge shapes read right-to-left (Sample C): say so explicitly in `GRAPH-SPEC.md` (ticket 07); at widths of 25 or less the `,+K` marker can be cut with an over-long source id (accepted).
- Ticket 07 leaves dense-to-extended migration out of scope: the dense and extended routing remain separate to keep legacy drawings byte-identical.
