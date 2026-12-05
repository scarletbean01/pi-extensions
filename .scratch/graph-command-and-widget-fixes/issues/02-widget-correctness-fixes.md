# 02: Widget correctness: connectors, glyph, vertical losslessness, cycle cut, loop badge

**What to build:** Fix the defects in `bootstrap/graph-view.ts` (and `graph-widget.ts` where noted) that corrupt or hide information, without changing which graphs render horizontally.

1. **Loop text over connectors (finding B5).** In horizontal mode loop annotations (`annotationLine`, ~622-640; column widening ~493) overwrite the vertical trunks (`┬`/`┘`) of fan-out and fan-in gaps, including the `GRAPH-SPEC.md` §9 parallel-loops example. Draw the vertical continuation through annotation rows and keep annotation text inside its own column.
2. **`up_skew` glyph (B6, ~653-657).** It draws `┌───┘`, which connects to neither end; it must connect `┬` above to `┴` below (`└───┐`).
3. **Vertical mode must be lossless (B7, B8; ~139-143, 725-746).** Never silently drop nodes: wrap an over-wide level onto further rows (or count the rest in an explicit `+N more`), record only the nodes actually drawn in each line's `nodeIds`, keep ANSI colour when truncating (do not strip), and place each loop badge under or beside its own node.
4. **Cycle cut (B10, ~214-240).** When a defensive cut breaks a cycle, cut the feedback edge, not the forward edge, so loop order (`build` before `review`) is preserved; the "cycle edge:" note names the cut edge.
5. **Loop badge (spec decision).** A loop-body node shows the compact `↺ n/m`. Only the decision node also shows its latest verdict (`graph-widget.ts` ~69-73 currently attaches the full text to every body node). Update the §9 text where it describes the annotation.

Spec: `../spec.md` (Decisions: widget never loses information, visual contract, loop badge, cycle cut). Findings: `../findings/widget-findings.md` B5–B10, Samples A, B, C, F, G; fixtures in `../findings/repro-graph-widget.ts` (read-only reference; copy what you need into `graph-view.test.ts`). Re-verify every cited line against the code before editing.

**Blocked by:** None

**Delegation tier:** agy `gemini-4-hydrogen-high`

**Status:** done — merged to feature/graph-command-and-widget-fixes

- [x] Every graph that renders cleanly in horizontal mode before this change (the existing 23 snapshot tests) renders byte-identically, except snapshots that encode a defect named in this ticket, which are updated deliberately and listed in the verification note.
- [x] In horizontal mode no connector glyph (`┬ ┴ ┘ └ ┌ ┐ │`) is overwritten by annotation text and every drawn connector joins its neighbours, checked by a test over Samples A, B, C and the §9 example at widths 100 and 160.
- [x] `up_skew` draws a connected glyph pair, and a test asserts the connected shape.
- [x] A property test over generated and fixture graphs at widths 60, 100 and 160 asserts that every node is drawn or counted in an explicit `+N more`, no line exceeds the width, and ANSI colour survives truncation (Sample F's 12-node level keeps `svc-11` and `svc-12` or counts them).
- [x] A vertical-mode loop badge appears next to its own node (Sample E and F cases).
- [x] A cycle through a loop keeps loop order (`build` above `review`) and the cut edge is the feedback edge (Sample G).
- [x] Loop-body nodes show `↺ n/m`; only the decision node shows its verdict, in the widget and in `GRAPH-SPEC.md` §9.
- [x] `bootstrap/README.md` and `bootstrap/HOST.md` contain no claim contradicted by this change.

## Verification note (merged, ticket head f4ef773, merge 5abc770)

- Change: `bootstrap/graph-view.ts` (annotation rows keep trunks and stay inside their column; `up_skew` draws `└───┐`; vertical mode wraps, never drops a node or loop badge, keeps ANSI colour, records only drawn nodes; cycle cut removes the feedback edge; tight horizontal layouts retry without verdict text before falling back to vertical; verdict-free chains keep the old column-width rule); `bootstrap/graph-widget.ts` (compact `↺ n/m` on body nodes, verdict only on the decision node); `GRAPH-SPEC.md` §9, `bootstrap/README.md`; tests in `graph-view.test.ts`, new `graph-widget.test.ts`, two assertions in `review-loop.test.ts` updated for the loop-badge decision (the verdict moves to the decision node; reviewer confirmed the other frame is the base renderer's own spacing).
- Review: three Opus medium rounds (the maximum before asking the user). Round 1 FAIL (vertical squeeze dropped badges; live graphs fell back to vertical instead of dropping verdicts; clean chains not byte-identical). Round 2 FAIL (squeeze dedup ignored the state glyph). Round 3 PASS. Reviewer sweeps: 98,400 vertical renders and 141k base-vs-head renders with no unexplained diff; mutation checks fail the new tests without each fix.
- Byte-identical: all 25 render calls behind the 23 snapshot tests are identical to base; the only diffs against base in the extra probes are the named defects (`up_skew` glyph, connector overwrite, vertical badge/ANSI, verdict dropped under tight width).
- Tests: focused graph-view, graph-widget, docs, review-loop, tools, automatic-cleanup 289/289; `node bootstrap/run-tests.ts runtime` 60/60; deterministic suite 1723/1727 (3 known `hc-live-isolation`, 1 `lanes.test.ts:1832`, reproduced on base).
- Follow-ups: ticket 04/05: vertical edge-annotation lines (`↓ ...`) can still cut off part of the edge list; verdict dropping is all-or-nothing across columns (progressive per-node dropping belongs to ticket 05); in a horizontal layout cut by the height limit the last drawn node can lose its `↺` badge row (e.g. one root fanning out to 12 loop nodes at w=40, base behaviour); scenario 12 at w=100 with verdicts on all three columns now renders horizontally only with verdicts dropped. Minor: GRAPH-SPEC.md §9 still describes some vertical wording to re-check in ticket 07.

> Correction (ticket 07): the `lanes.test.ts:1832` failure mentioned above was not a pre-existing baseline; it is a stale fixture exposed by ticket 00 and fixed in ticket 07 (see its final verification note).
