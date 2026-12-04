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

**Status:** not started

- [ ] Every graph that renders cleanly in horizontal mode before this change (the existing 23 snapshot tests) renders byte-identically, except snapshots that encode a defect named in this ticket, which are updated deliberately and listed in the verification note.
- [ ] In horizontal mode no connector glyph (`┬ ┴ ┘ └ ┌ ┐ │`) is overwritten by annotation text and every drawn connector joins its neighbours, checked by a test over Samples A, B, C and the §9 example at widths 100 and 160.
- [ ] `up_skew` draws a connected glyph pair, and a test asserts the connected shape.
- [ ] A property test over generated and fixture graphs at widths 60, 100 and 160 asserts that every node is drawn or counted in an explicit `+N more`, no line exceeds the width, and ANSI colour survives truncation (Sample F's 12-node level keeps `svc-11` and `svc-12` or counts them).
- [ ] A vertical-mode loop badge appears next to its own node (Sample E and F cases).
- [ ] A cycle through a loop keeps loop order (`build` above `review`) and the cut edge is the feedback edge (Sample G).
- [ ] Loop-body nodes show `↺ n/m`; only the decision node shows its verdict, in the widget and in `GRAPH-SPEC.md` §9.
- [ ] `bootstrap/README.md` and `bootstrap/HOST.md` contain no claim contradicted by this change.
