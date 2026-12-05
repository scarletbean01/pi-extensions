# 05: Widget width compaction before vertical fallback

**What to build:** Before `renderHorizontal` gives up on width, compact in order and stop at the first fit (finding A4, `graph-view.ts` ~429, ~483, ~487-496, ~634-688): (a) full labels and full decision verdict; (b) drop the verdict text, keeping the `↺ n/m` loop badge (spec decision: the verdict goes first); (c) narrow the gaps; (d) truncate labels proportionally down to a readable floor that keeps the status glyph and the start of the label. Only then fall back to vertical. The result must not flip between horizontal and vertical at every timer tick: a live timer growing from `00:59` to `01:00` must not change the chosen tier for a graph that fits with margin.

Also let the vertical fallback use the height cap sensibly (finding B9): `graph-widget.ts` should pass a height derived from the terminal when it knows one, and the `+N more` line must count nodes, not lines.

Spec: `../spec.md`. Findings: `../findings/widget-findings.md` A4, B9, scenarios 1, 4, 5, 9, 12. Re-verify every cited line against the code before editing.

**Blocked by:** 04

**Delegation tier:** agy `gemini-4-hydrogen-high`

**Status:** not started

- [ ] Each tier in the order above is exercised by a test that shows the first tier that fits is chosen, at widths 60, 100 and 160, and that nothing else changes in the drawing.
- [ ] Graphs that already fit at full width render byte-identically.
- [ ] A label truncated by tier (d) keeps its status glyph, never ends mid-grapheme, and keeps ANSI colour.
- [ ] A live timer change that crosses a digit boundary does not change the tier for a graph with at least 8 columns of slack (test).
- [ ] The vertical fallback's `+N more` counts hidden nodes and every other node is drawn (extends the ticket 02 property test).
- [ ] `bootstrap/README.md`, `bootstrap/HOST.md` and `GRAPH-SPEC.md` §9 contain no claim contradicted by this change.
- [ ] Verdict text is dropped progressively (per node, least important first) before the whole layout loses its verdicts or falls back to vertical (ticket 02 currently drops all verdicts at once).
- [ ] Follow-ups from ticket 04 review: put the dead-lane `✗` on the lane's own first segment; when the dense layout cannot fit, retry the extended layout with width compaction before falling back to vertical.
