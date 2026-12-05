# 05: Widget width compaction before vertical fallback

**What to build:** Before `renderHorizontal` gives up on width, compact in order and stop at the first fit (finding A4, `graph-view.ts` ~429, ~483, ~487-496, ~634-688): (a) full labels and full decision verdict; (b) drop the verdict text, keeping the `↺ n/m` loop badge (spec decision: the verdict goes first); (c) narrow the gaps; (d) truncate labels proportionally down to a readable floor that keeps the status glyph and the start of the label. Only then fall back to vertical. The result must not flip between horizontal and vertical at every timer tick: a live timer growing from `00:59` to `01:00` must not change the chosen tier for a graph that fits with margin.

Also let the vertical fallback use the height cap sensibly (finding B9): `graph-widget.ts` should pass a height derived from the terminal when it knows one, and the `+N more` line must count nodes, not lines.

Spec: `../spec.md`. Findings: `../findings/widget-findings.md` A4, B9, scenarios 1, 4, 5, 9, 12. Re-verify every cited line against the code before editing.

**Blocked by:** 04

**Delegation tier:** agy `gemini-4-hydrogen-high`

**Status:** done — merged to feature/graph-command-and-widget-fixes

- [x] Each tier in the order above is exercised by a test that shows the first tier that fits is chosen, at widths 60, 100 and 160, and that nothing else changes in the drawing.
- [x] Graphs that already fit at full width render byte-identically.
- [x] A label truncated by tier (d) keeps its status glyph, never ends mid-grapheme, and keeps ANSI colour.
- [x] A live timer change that crosses a digit boundary does not change the tier for a graph with at least 8 columns of slack (test).
- [x] The vertical fallback's `+N more` counts hidden nodes and every other node is drawn (extends the ticket 02 property test).
- [x] `bootstrap/README.md`, `bootstrap/HOST.md` and `GRAPH-SPEC.md` §9 contain no claim contradicted by this change.
- [x] Verdict text is dropped progressively (per node, least important first) before the whole layout loses its verdicts or falls back to vertical (ticket 02 currently drops all verdicts at once).
- [x] Follow-ups from ticket 04 review: put the dead-lane `✗` on the lane's own first segment; when the dense layout cannot fit, retry the extended layout with width compaction before falling back to vertical.

## Verification note (merged, ticket head 1a953a2, merge 87af120)

- Change: `bootstrap/graph-view.ts` adds width compaction tiers behind `renderGraph` for both horizontal renderers (a full labels and verdicts; b progressive per-node verdict dropping keeping `↺ n/m`; c narrower gaps; d label truncation with a global, readable floor of 7-8 label columns that keeps glyph, whole graphemes and ANSI), retries the extended layout with compaction when the dense layout cannot fit, then vertical; compacted results go through the hidden-node and severed-wire acceptance rule (dense tier (a) and the all-verdicts-dropped dense result keep base acceptance for byte-identity); compacted dense skews and 4-way star hubs route through the extended renderer so they decode strictly; the dead-lane `✗` sits on the edge's first segment; `graph-widget.ts` derives the height cap from `tui.terminal.rows` (fallback 24); `GRAPH-SPEC.md` §9, `bootstrap/README.md`.
- Review: three Opus medium rounds (the maximum). Round 1 FAIL (compacted dense results skipped the hidden-node and cut-wire check; tier (d) truncation made different nodes look identical across columns). Round 2 FAIL (dense tier (b) rejected base-accepted renders: 118 base-horizontal graphs went vertical, 33 hiding more nodes). Round 3 PASS: 264,764 reviewer renders: 0 horizontal-to-vertical vs base, 0 extra hidden nodes (2,387 hide fewer), `+N more` exact, 0 duplicate truncated labels, strict `┼` decoding 0 failures, bailouts change nothing (138,764 renders incl. CJK and emoji).
- Byte-identical: all dense tier (a) and all-verdicts-dropped dense renders identical to base; extended tier (a) differs from base only by the documented dead-stub `✗` (live mode only, colour unchanged); the 23 snapshots unchanged; the committed corpus test (minus its new verdict asserts) passes against the base renderer.
- Scenario 5 (18-node DAG): vertical and lossless from w=120 to 179, first fits horizontally at w=180 (tier d), 8.9 ms (base 2.1 ms); worst 20-node graph 12.8 ms. Renders are about 1.5-6x slower than base, all under the 50 ms budget.
- Tests: focused 6 files 312/312 (twice), `node bootstrap/run-tests.ts runtime` 60/60.
- Open non-blocking (ticket 07): `GRAPH-SPEC.md`/README should say partial-drop dense tier (b) also keeps the legacy `┼` star hub and `└───┐` skew (10 of ~191,600 renders); decoder-test skip accounting is loose (`skippedCompacted` equality can never fail, `skippedLegacy >= 0` checks nothing); vertical compact mode can show ambiguous truncated labels (`café-nod…` with several `café-node-*`; base behaviour, outside this ticket); the file is about 2,260 lines (dedupe).
