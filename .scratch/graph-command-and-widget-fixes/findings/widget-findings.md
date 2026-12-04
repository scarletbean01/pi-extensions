# Live Graph Widget Diagnosis & Fix Plan

- **Repro script**: `/home/deplague/.hermes/cache/scratch/claude-1000/s/606838357113/scratchpad/repro-graph-widget.ts`
- **Repro run command**: `node --experimental-strip-types /home/deplague/.hermes/cache/scratch/claude-1000/s/606838357113/scratchpad/repro-graph-widget.ts`
- **Full captured output**: `/home/deplague/.hermes/cache/scratch/claude-1000/s/606838357113/scratchpad/repro-output.txt`
- **Inspected sources & contracts**: `bootstrap/graph-view.ts`, `bootstrap/graph-widget.ts`, `bootstrap/graph-view.test.ts`, `bootstrap/reporting.ts`, `GRAPH-SPEC.md` (§9), `.scratch/graph-topology/spec.md`, `docs/adr/0001-agents-drive-graph-execution.md`–`0007`.

---

## 1. Executive Summary

The reported symptom ("for a convoluted graph — many fan-outs, joins, loops/feedback edges, crossing edges — the live widget draws vertically and overlapping") is caused by **two compounding failure layers** in `bootstrap/graph-view.ts` (amplified by `bootstrap/graph-widget.ts`):

1. **Hair-trigger horizontal bailouts (`renderHorizontal` returns `null`)**: Almost any non-trivial DAG falls back to vertical **even at width 160**, including completely planar graphs with zero crossings:
   - Any skip-level edge (`l2 - l1 > 1`) in a multi-row graph — i.e., **any two parallel branches of unequal depth** (`graph-view.ts:447-449`).
   - Any gap with two components whose row intervals touch or overlap — including a **planar diamond-of-diamonds** (`1→2→4→2→1`), because `computeLayout` packs every column densely from row 0 instead of aligning rows (`graph-view.ts:242-256`, `473`).
   - Any gap component with `≥ 2` sources and `≥ 2` targets except exact adjacent 2×2 3-edge skews (`graph-view.ts:390-406`, `472`), rejecting even a 4-node `K_{2,2}` join.
   - Zero horizontal compaction/truncation before giving up (`graph-view.ts:634, 638, 665, 688`): live elapsed timers (`+6` chars) and `changes_requested` loop annotations (`25` chars per loop-body node, attached to every loop-body node by `graph-widget.ts:69-73`) blow past 100 columns and snap the layout from horizontal to vertical mid-run.
2. **Literal overlapping, severed connectors, and silent clipping in BOTH modes**:
   - **In horizontal mode**: Loop annotations (`annotationLine`, `graph-view.ts:622-640`) never draw vertical connector continuations (`│`), and column widening (`graph-view.ts:493`: `visibleLength(annotation) + 1 - gapWidths[l]`) deliberately lets annotation text bleed into `gapWidths[l]`, overwriting the `┬`→`└`/`┘` vertical trunks (even on `GRAPH-SPEC.md`'s own §9 example!). Furthermore, `up_skew` draws disconnected corners `┌───┘` instead of `└───┐` (`graph-view.ts:655-656`), and loop + skip-edge detaches the `└────┘` bypass below the annotation line (`graph-view.ts:670-690`).
   - **In vertical mode**: Wide parallel levels cram all nodes onto a single row (`perNodeBudget = Math.max(4, ...)`, `graph-view.ts:725-739`); once `count * 6 - 2 > width` (11+ nodes at width 60), `truncateVisible` silently slices off rightmost nodes (while `nodeIds` still claims all were shown, breaking `+N more`) and strips all ANSI colors (`graph-view.ts:139-143`). Loop annotations are joined left-aligned on an unattributed line directly under the wrong nodes (`graph-view.ts:741-746`). Dense edge-annotation walls (`↓ a→...`) exhaust `DEFAULT_MAX_HEIGHT = 24` (`graph-view.ts:57`, `842-877`), chopping off bottom stages.
   - **Defensive cycle edges**: DFS cycle cutting (`graph-view.ts:214-240`) cuts whichever edge closes the DFS stack — for `start → build → review → build`, it cuts the **forward** edge `build→review`, inverting `review` to level 0 ahead of `build`.

---

## 2. Repro Matrix & Sample Bad Outputs

Summary across widths `60 / 100 / 160` from `repro-graph-widget.ts`:

| Scenario | w=60 | w=100 | w=160 | Observed defects |
| --- | --- | --- | --- | --- |
| 1. Wide fan-out/in (1→6→6→1, 14 nodes) | VERTICAL | HORIZONTAL | HORIZONTAL | w=60: all 6 workers collapse to `● worke…`, edge list truncated (`wo…`), ANSI stripped |
| 2. Diamond-of-diamonds (1→2→4→2→1, planar) | VERTICAL | VERTICAL | VERTICAL | **Vertical at w=160** despite zero crossings (`comps[1].minR <= comps[0].maxR`) |
| 3. Asymmetric branches + skip edges (6 nodes) | VERTICAL | VERTICAL | VERTICAL | **Vertical at w=160** (`skipEdges.length > 0 && numRows > 1`) |
| 4. Parallel loops (`GRAPH-SPEC.md` §9 example) | VERTICAL | HORIZONTAL | HORIZONTAL | **Horizontal overlap**: `↺ 2/4 (changes_requested)` stomps right through `┬`/`┘` join trunk |
| 5. Convoluted 18-node DAG | VERTICAL | VERTICAL | VERTICAL | **Vertical at w=160**, misaligned loop text under `migrate-db`, **height-capped (`+1 more`)** at w=60 |
| 6. 12-node DAG w/ explicit feedback edges | VERTICAL | VERTICAL | VERTICAL | **Inverts level order**: `review-a`/`review-b` placed at level 0 before `build-a`/`build-b` |
| 7. `up_skew` + loop annotation (4 nodes) | HORIZONTAL | HORIZONTAL | HORIZONTAL | **Disconnected `┌───┘`** (should be `└───┐`) AND loop text severs `┬` from spacer |
| 8. Diamond + loop annotations (4 nodes) | HORIZONTAL | HORIZONTAL | HORIZONTAL | **Both fan-out & fan-in vertical trunks overwritten** by `↺ 2/4 (changes_requested)` |
| 9. Ultra-wide level (12 parallel nodes) | VERTICAL | VERTICAL | VERTICAL | w=60: **nodes `svc-11`, `svc-12` silently vanish** (no `+2 more`), ANSI stripped, `svc-6`'s loop under `svc-1` |
| 10. 2×2 complete bipartite `K_{2,2}` (4 nodes) | VERTICAL | VERTICAL | VERTICAL | **Vertical at w=160** (`kind === "complex"`) |
| 11. Chain + skip edge + loop (3 nodes) | HORIZONTAL | HORIZONTAL | HORIZONTAL | Bypass `└────────────────┘` detached below `↺ 2/3 (reject)` |
| 12. 3-node loop body parallel graph (9 nodes) | VERTICAL | HORIZONTAL | HORIZONTAL | Width swells from 66→91 chars on reject (1 more column snaps to vertical at w=100); `review-a` loop stomps join trunk |

### Sample Bad Outputs (exact stdout, ANSI stripped)

#### Sample A — Horizontal trunk collision on the `GRAPH-SPEC.md` §9 example (Scenario 4, w=100 & w=160)
```text
● run r-loops · graph · 8 nodes · running · 02:14
✓ scout-a ──▶ ● build-a 00:45       ╌╌▶ ⏸ review-a ╌╌┬╌╌▶ ◌ merge ╌╌▶ ◌ next
              ↺ 2/4 (changes_requested) ↺ 2/4 (changes_requested)
✓ scout-b ──▶ ⏸ build-b             ──▶ ✓ review-b ──┘
              ↺ 1/4                     ↺ 1/4 (approve)
3 pending · 0 errors · bootstrap_status
```
Notice `changes_requested)` sits directly across the vertical join channel between `┬` and `┘` and bleeds under `◌ merge`.

#### Sample B — Double horizontal trunk overwrite (Scenario 8, w=100 & w=160)
```text
● run r-hbug-loop-trunk · graph · 4 nodes · running · 00:20
✓ root             ──┬──▶ ● left 00:10 ╌╌┬╌╌▶ ◌ merge
↺ 2/4 (changes_requested) ↺ 2/3 (changes_requested)
                     └──▶ ✓ right      ──┘
2 pending · 0 errors · bootstrap_status
```
Both `┬`→`└` (col 21) and `┬`→`┘` (col 41) are severed and overwritten by the two loop annotations.

#### Sample C — Broken `up_skew` Z-bar + severed `┬` (Scenario 7, w=100 & w=160)
```text
● run r-hbug-upskew · graph · 4 nodes · running · 00:10
✓ a ──┬──────▶ ● c 00:05
↺ 2/4 (changes_requested)
      ┌───┘
✓ b ──────┴╌╌▶ ◌ d
2 pending · 0 errors · bootstrap_status
```
`┌───┘` connects neither upward to `┬` (col 6) nor downward to `┴` (col 10); it must be `└───┐`.

#### Sample D — Planar diamond-of-diamonds forced vertical even at width 160 (Scenario 2, w=160)
```text
● run r-dod · graph · 10 nodes · running · 01:32
✓ root
↓ root→branch-a✓,branch-b✓
✓ branch-a  ✓ branch-b
↓ branch-a→a1✓,a2✓ · branch-b→b1✓,b2✓
✓ a1  ● a2 00:18  ✓ b1  ● b2 00:24
↓ a1→join-a✓ · a2→join-a… · b1→join-b✓ · b2→join-b…
◌ join-a  ◌ join-b
↓ join-a→final… · join-b→final…
◌ final
4 pending · 0 errors · bootstrap_status
```

#### Sample E — Convoluted 18-node DAG: vertical at w=160, misaligned loops, height-capped at w=60 (Scenario 5, w=60)
```text
● run r-conv18 · graph · 18 nodes · running · 06:52
✓ intake
↓ intake→scout-fe✓,scout-be✓,scout-db✓,smoke-check✓
✓ scout-fe  ✓ scout-be  ✓ scout-db
↓ scout-fe→contract✓,impl-fe✓ · scout-be→contract✓,schema✓
  scout-db→schema✓
✓ contract  ✓ schema
↓ contract→impl-fe✓,impl-be✓,rev-be✓,release-notes✓
  schema→impl-be✓,migrate-db✓,security✓
● impl-fe 00:55  ✗ migrate-db  ⏸ impl-be
↺ 2/4 (changes_requested)  ↺ 1/4
↓ impl-fe→rev-fe… · migrate-db→e2e-test✗ · impl-be→rev-be✓
⏸ rev-fe  ● rev-be 00:22
↺ 2/4 (changes_requested)  ↺ 1/4
↓ rev-fe→e2e-test…,perf-bench…
  rev-be→e2e-test…,security…,perf-bench…
⊘ e2e-test  ◌ security  ◌ perf-bench
↓ e2e-test→stage-env✗ · security→stage-env…
  perf-bench→stage-env…
⊘ stage-env
↓ stage-env→smoke-check✗,release-notes✗
◌ smoke-check  ◌ release-notes
+1 more
9 pending · 1 error · bootstrap_status
```
`↺ 1/4` (for `impl-be`, 3rd column) renders under `✗ migrate-db` (2nd column, not in a loop). At w=60, `deploy-prod` is hidden behind `+1 more` because edge-annotation walls consume 11 of the 22 body lines.

#### Sample F — Silent node disappearance, ANSI loss, and unattributed loop in vertical mode (Scenario 9, w=60)
```text
● run r-drop12 · graph · 15 nodes · running · 00:50
✓ root
↓ root→svc-1✓,svc-2✓,svc-3✓,svc-4✓,svc-5✓,svc-6✓,svc-7✓,svc…
● s…  ✓ s…  ◌ s…  ● s…  ✓ s…  ◌ s…  ● s…  ✓ s…  ◌ s…  ● s… …
↺ 2/4 (reject)
↓ svc-1→sink… · svc-2→sink… · svc-3→sink… · svc-4→sink…
  svc-5→sink… · svc-6→sink… · svc-7→sink… · svc-8→sink…
  svc-9→sink… · svc-10→sink… · svc-11→sink… · svc-12→sink…
◌ sink
↓ sink→after…
◌ after
10 pending · 0 errors · bootstrap_status
```
Only 10 of 12 parallel nodes fit (`● s…` × 10 + `…`); `svc-11` and `svc-12` vanish with no `+2 more`, all ANSI colors on that line are stripped, and `svc-6`'s `↺ 2/4 (reject)` renders under `svc-1`.

#### Sample G — Defensive cycle handling inverts loop order (Scenario 6, w=100)
```text
● run r-cycles · graph · 12 nodes · running · 01:30
cycle edge: build-a→review-a
cycle edge: build-b→review-b
⏸ review-a  ✓ start  ● review-b 00:08
↺ 2/3 (reject)  ↺ 1/3
↓ review-a→build-a…,join-1… · start→build-a…,build-b…,verify-2… · review-b→build-b…,join-2…
● build-a 00:12  ⏸ build-b
```
The forward edge `build-a→review-a` was cut instead of the feedback edge `review-a→build-a`, flipping `review-a` to level 0 before `build-a`.

---

## 3. Root Causes (with `file:line`)

### A. Why convoluted graphs fall back to vertical
1. **Skip-edge ban on any multi-row graph** — `bootstrap/graph-view.ts:447-449`:
   `if (skipEdges.length > 0) { if (numRows > 1 || skipEdges.length > 1) return null; }`
   Any graph with two parallel branches of different lengths (e.g., 1-step vs 2-step joining at a merge) creates a skip-level edge (`l2 - l1 > 1`) with `numRows ≥ 2`, forcing vertical fallback regardless of terminal width.
2. **Dense row packing + single-channel gap overlap rejection** — `bootstrap/graph-view.ts:242-256`, `473`:
   `computeLayout` appends nodes densely into `levels[lvl]` at indices `0..k-1` with no sparse alignment to parents/children. `renderHorizontal` then enforces `if (i > 0 && comps[i].minR <= comps[i - 1].maxR) return null` because each gap has only a single vertical routing column. Even a planar `1→2→4→2→1` diamond-of-diamonds fails because `branch-a (row 0) → [0,1]` and `branch-b (row 1) → [2,3]` share row 1 (`comp1.minR = 1 <= comp0.maxR = 1`). Any edge crossing also triggers this line.
3. **Hardcoded 4-pattern gap classifier rejects general bipartite bundles** — `bootstrap/graph-view.ts:390-406`, `472`:
   `classifyGapComponents` only recognizes `straight`, `star`, and exact adjacent 2×2 3-edge `down_skew`/`up_skew`. Any connected component with `|srcs| ≥ 2 && |dsts| ≥ 2` (even a 4-node `K_{2,2}` or planar 2×3) becomes `"complex"` and immediately returns `null`.
4. **No horizontal width compaction + live width inflation** — `bootstrap/graph-view.ts:429`, `483`, `487-496`, `634/638/665/688`; `bootstrap/graph-widget.ts:69-73`:
   - `colWidths[l]` always uses full untruncated label + `+6` chars for live ` 00:15` timers; `gapWidths` are fixed at `5/8/12`.
   - `graph-widget.ts:69-73` attaches `loop` to **every** loop-body node (`attempt_limit > 1`), and `graph-view.ts:487-496` widens every column before another annotated column by `visibleLength(annotation) + 1 - gapWidths[l]` (`↺ 2/4 (changes_requested)` = 25 chars).
   - Exceeding `width` by 1 character on any line aborts horizontal rendering completely instead of compacting annotations, gaps, or labels first.

### B. Why output overlaps, disconnects, or silently loses data
5. **Loop annotations overwrite vertical connectors and bleed across columns** — `bootstrap/graph-view.ts:493`, `622-640`:
   - Line 493 subtracts `gapWidths[l]` from the widened column width, intentionally allowing `loopText` to spill into the gap column where vertical connectors live.
   - `annotationLine` (lines 622-640) never renders `│` continuations for `star`/`skew` components spanning row `r`→`r+1`, nor does it reserve space below `┬` before `spacerAfterRow` (lines 642-667) or `skipEdge` bypass (lines 670-690).
6. **Broken `up_skew` box-drawing glyph** — `bootstrap/graph-view.ts:653-657`:
   Both `down_skew` (lines 597, 601) and `up_skew` (lines 609, 613) place `┬` at gap col 3 and `┴` at gap col 7, yet `up_skew` draws `┌───┘` instead of `└───┐`, disconnecting both ends.
7. **Vertical single-row cramming silently drops nodes and strips ANSI color** — `bootstrap/graph-view.ts:139-143`, `725-739`:
   `perNodeBudget = Math.max(4, Math.floor((safeWidth - totalGap) / count))` floors at 4 chars per node. When `count * 6 - 2 > safeWidth` (≥11 nodes at width 60), `formattedNodes.join("  ")` exceeds `safeWidth`; `truncateVisible` calls `stripAnsi` (destroying all color) and slices off the rightmost nodes, while `lines.push({ text: row, nodeIds: col.map(n => n.id) })` still marks all nodes visible so `applyHeightCap` never counts them in `+N more`.
8. **Unattributed vertical loop annotations** — `bootstrap/graph-view.ts:741-746`:
   All loop annotations in a level are filtered and joined from column 0 (`loopAnnotations.join("  ")`), aligning them under unrelated nodes.
9. **Vertical edge-annotation explosion hits `DEFAULT_MAX_HEIGHT = 24`** — `bootstrap/graph-view.ts:57`, `768-810`, `842-877`:
   In live mode, multi-branch levels emit `↓ src→dst1✓,dst2…` wrapped across 1–4 lines per level; single `outParts` wider than `safeWidth` are hard-truncated with ANSI stripped (lines 799, 807). Combined with `DEFAULT_MAX_HEIGHT = 24` (hardcoded; `graph-widget.ts:189` never overrides it), 7+ levels push final stages past the cap into `+N more`.
10. **Order-dependent DFS cycle cutting inverts feedback loops** — `bootstrap/graph-view.ts:214-240`:
    DFS walks `inboundEdges` in input order; when `build` precedes `review` and lists `review` in `inboundEdges`, `computeLevel("build") → computeLevel("review") → visiting.has("build")` cuts `build→review` instead of `review→build`.

---

## 4. Recommended Fix Approach

### Chosen Architecture: **Sugiyama Virtual-Node Layout + Multi-Track Orthogonal Cell-Grid Renderer + Lossless Wrapped Vertical Fallback**

Keep all rendering pure, deterministic, and dependency-free inside `bootstrap/graph-view.ts` (zero changes to persisted records, runtime execution, or ADR 0001; fully satisfies `GRAPH-SPEC.md` §9).

Why this approach:
- **Eliminates every structural fallback cause at the root**:
  1. **Virtual pass-through nodes** for skip edges (`l2 - l1 > 1`) unify skip edges with adjacent-level routing and barycenter crossing reduction — asymmetric diamonds and multi-skip DAGs stay horizontal cleanly.
  2. **Sparse row assignment** aligns parents with children (e.g., `branch-a` on row 0, `branch-b` on row 2 in diamond-of-diamonds), eliminating artificial component overlaps on planar fan-outs.
  3. **Multi-track orthogonal channel routing on a 2D styled cell grid** handles arbitrary `m×n` bipartite bundles (`K_{2,2}`, crossings, multiple overlapping stars) by assigning each vertical trunk to an interval-colored track column inside the gap and composing Unicode box-drawing bitmasks (`N/S/E/W` connectivity + edge state precedence) on crossings (`┼`). No more hardcoded `"complex"` bailout or broken `up_skew` special case.
  4. **Band-aware 2D grid composition for loop annotations**: Each grid row renders into a vertical band (node row + optional annotation sub-row(s)); vertical routing tracks in every gap automatically draw `│` across the annotation sub-row, and annotations are bounded to their column's cell range (never bleeding into gap tracks).
  5. **Progressive horizontal width compaction** before falling back to vertical: (a) full labels + full loop annotations → (b) compact loop annotations (`↺ 2/4` or abbreviated verdict) → (c) compact gaps + proportional label truncation down to a readable floor (`MIN_HORIZONTAL_LABEL = 8`, keeping glyph + status visible). This stops mid-run horizontal↔vertical snapping when timers or `changes_requested` appear.
  6. **Lossless wrapped vertical fallback + ANSI-safe truncation**: When a graph genuinely cannot fit horizontally (narrow terminal or very deep DAG), `renderVertical` wraps wide levels across multiple sub-rows (recording only actually rendered `nodeIds` per line), attaches loop badges inline per node (`● impl-fe 00:55 ↺2/4`), wraps long `src→dst1,dst2,…` lists cleanly across targets instead of truncating, and uses an ANSI-preserving truncator so colors never vanish.

### Rejected Alternatives

1. **Patch the existing string-concatenation renderer (add `k22` / `cross` cases + fix `up_skew` + splice `│` into `annotationLine`)**
   - *Rejected*: Combinatorial dead end. Hardcoding more bipartite shapes still breaks on 3×3 bundles, 3-way overlapping stars, or multi-row skip edges. String-concatenation offsets between `padNode`, `connector`, `annotationLine`, `spacer`, and `bypassLine` are inherently fragile and already caused bugs #5, #6, and #11.
2. **Drop horizontal box-drawing for complex graphs and default to a vertical text list**
   - *Rejected*: Contradicts `GRAPH-SPEC.md` §9 (left-to-right lane view with vertical fallback only when lanes don't fit in `width`) and sacrifices the primary operator value on wide (100–160 col) terminals where parallel lane progress and join bottlenecks are easiest to scan horizontally.

---

## 5. Concrete Implementation Plan

### Modules & Files Touched
- **Primary**: `bootstrap/graph-view.ts` (all layout, routing, horizontal grid, vertical fallback, ANSI-safe truncation).
- **Optional minor adjustment**: `bootstrap/graph-widget.ts` (only if human approves decoupling loop verdict display from every non-decision loop-body node or passing a dynamic height cap — see §7).
- **Tests**: `bootstrap/graph-view.test.ts` (preserve all 23 existing snapshot tests; add convoluted graph, regression, and property-invariant tests).

### Key Internal Interfaces / Data Structures (in `bootstrap/graph-view.ts`)

```ts
interface LayoutNode {
	id: string;
	node?: GraphViewNode;       // undefined for virtual skip-edge pass-through nodes
	virtualEdge?: { srcId: string; dstId: string; state?: GraphEdgeState };
	level: number;
	gridRow: number;            // sparse vertical lane index (may have empty rows between nodes)
	inbound: string[];          // layout-level IDs in level - 1 (real or virtual)
	outbound: string[];         // layout-level IDs in level + 1 (real or virtual)
}

interface StyledCell {
	ch: string;
	color?: string;
	// 4-bit box-drawing mask (N=1, E=2, S=4, W=8) + style (solid/dashed/dead) during routing
	mask?: number;
	edgeState?: GraphEdgeState;
}

interface GapTrackPlan {
	width: number;              // 5 (straight), 8 (simple star), or 4 + 2 * numTracks (general)
	tracks: Array<{
		colOffset: number;
		minRow: number;
		maxRow: number;
		edges: GapEdge[];
		kind: "fanout" | "fanin" | "single";
	}>;
}
```

### Ordered Implementation Steps

1. **Step 1 — ANSI-preserving truncation (`truncateStyled`)**:
   - Replace ANSI-stripping `truncateVisible` (`graph-view.ts:139-143`) with a grapheme-aware truncator that tracks active SGR escape codes, stops at `maxWidth - ellipsisWidth`, appends `…` + `\x1b[0m` if colored.
   - Keep `clipGraphText` exported signature unchanged.

2. **Step 2 — Root-seeded cycle breaking & Sugiyama virtual-node layout (`computeLayout`)**:
   - Break defensive cycles by peeling roots (in-degree 0) first, falling back to minimum in-degree / input order so backward feedback edges (`review→build`) are cut instead of forward edges (`build→review`).
   - Expand every edge with `level(dst) - level(src) > 1` into a chain of virtual nodes (`__v:<src>:<dst>:<lvl>`), preserving `edgeState`.
   - Run 4 forward/backward barycenter sweeps + adjacent-pair crossing-reduction swaps on each level (including virtual nodes) with deterministic tie-breaking by `orderIndex`.
   - Assign sparse `gridRow` coordinates per level (preserving relative order within each level) so children align with parent rows where possible without colliding, eliminating unnecessary vertical spans in planar trees/diamond-of-diamonds.

3. **Step 3 — Multi-track orthogonal gap router + 2D styled cell grid (`renderHorizontal`)**:
   - Fast-path clean gaps (`straight` width 5, single non-overlapping `star` width 8) onto the same 2D cell grid so all existing simple snapshot outputs remain byte-identical!
   - For any gap with overlapping components, crossings, or `|srcs| ≥ 2 && |dsts| ≥ 2`:
     - Group edges by source (for fan-out) or destination (for fan-in) into vertical spans `[minRow, maxRow]`.
     - Color intervals greedily into `K` non-overlapping vertical tracks (`colOffset = 3 + 2 * trackIndex`), giving gap width `4 + 2 * K + 2` (or compact `2 + 2 * K + 2` under compaction).
     - Rasterize horizontal stubs, vertical tracks, arrows (`▶`), dead cuts (`✗`), and bitmask-merged junctions (`─`, `│`, `┌`, `┐`, `└`, `┘`, `├`, `┤`, `┬`, `┴`, `┼`) into the 2D cell grid. This handles `down_skew`, `up_skew` (fixing the `┌───┘` bug automatically), `K_{2,2}`, diamond-of-diamonds, and crossings with zero overlapping text.
     - Render virtual nodes in intermediate columns as continuous horizontal edge tracks (`────` / `╌╌╌╌` / `──✗─`) matching their skip-edge state, so skip edges flow cleanly through multi-row graphs!
   - Render loop annotations in a sub-row band underneath each grid row:
     - Vertical tracks crossing from `gridRow` to `gridRow + 1` automatically paint `│` in every gap column on that sub-row.
     - Clip/compact each annotation to `colWidths[l]` (never spilling into `gapWidths[l]`).

4. **Step 4 — Progressive horizontal width fitting**:
   - Evaluate total horizontal width (`sum(colWidths) + sum(gapWidths)`).
   - If `> width`, try compaction tiers in order before returning `null`:
     1. Compact loop verdict text (`(changes_requested)` → `(chg…)` or omit verdict if needed, keeping `↺ n/m`).
     2. Compact non-essential gap padding (straight 5→4/3, star 8→6) while preserving track legibility.
     3. Proportionally truncate widest node labels down to a readable floor (`minLabelWidth = 8` chars + glyph + optional timer, or drop timer before shrinking label below 6).
   - Return `null` (falling back to `renderVertical`) only if the compacted horizontal layout still exceeds `width` or exceeds a sane vertical track budget (e.g., `tracks > 6` in one gap on a narrow terminal).

5. **Step 5 — Lossless wrapped vertical fallback (`renderVertical`) & `applyHeightCap`**:
   - Wrap nodes in a level across multiple sub-rows when `formattedNodes` exceed `safeWidth` at a readable per-node minimum (e.g., 14 chars, or single node per line if narrower), pushing **only the `nodeIds` rendered on each sub-row** into `BodyLine.nodeIds`.
   - Render loop info inline with its owning node (`● impl-fe 00:55 ↺2/4`) or on a node-keyed sub-line (`  impl-fe ↺ 2/4 (changes_requested)`) — never unattributed under another column.
   - Wrap long `src→t1,t2,...` target lists at comma boundaries across indented continuation lines instead of hard-truncating targets.
   - Keep `applyHeightCap` exact: `+N more` reflects actual unrendered nodes; optionally reserve 1 line for a compact summary when height-capped.

### Test Strategy
1. **Backwards-compatibility gate**: All 23 existing snapshot tests in `bootstrap/graph-view.test.ts` (plus `tools.test.ts` and `review-loop.test.ts` widget tests) must pass untouched.
2. **Regression snapshots for every repro scenario**:
   - Diamond-of-diamonds (`1→2→4→2→1`) stays **horizontal** at w=100 and w=160 with zero overlapping characters.
   - Asymmetric-depth branches + multiple skip edges stay **horizontal** at w=100 and w=160.
   - `K_{2,2}` and crossing 2×2 stay **horizontal** at w=60/100/160 with valid box-drawing junctions.
   - `up_skew` draws `└───┐` (or valid orthogonal route) connecting both `┬` and `┴`.
   - `GRAPH-SPEC.md` §9 parallel-loop example and diamond-with-loops preserve unbroken `│` trunks across loop annotation rows with zero text/connector collisions.
   - Defensive cycle (`start → build → review → build`) cuts `review→build` and keeps `build` before `review`.
   - 12-node wide level at w=60 wraps cleanly, retains ANSI color, shows all 12 nodes (or accurately counts hidden nodes in `+N more`), and keeps loop badges attached to `svc-6`.
3. **Structural property tests** (randomized / parametric DAGs across widths `20, 40, 60, 100, 160`):
   - **Width invariant**: Every output line has `visibleLength(line) <= Math.max(4, width)`.
   - **Height invariant**: Output line count `<= Math.max(1, maxHeight)`.
   - **No silent node loss**: `(visible distinct node IDs in body) + (parsed "+N more" or 0) === model.nodes.length` (when `maxHeight >= 3`).
   - **No unclosed ANSI**: Every `\x1b[...m` color sequence is closed by `\x1b[0m` on the same line.
   - **Determinism**: Repeated calls produce identical strings; permuting `nodes` with fixed IDs produces valid graphs without panics.
   - **Connector integrity**: No box-drawing trunk cell (`┬`, `│`, `┴`, `┌`, `└`, `┐`, `┘`, `├`, `┤`, `┼`) in a gap column is overwritten by alphanumeric/annotation text.

---

## 6. Risks & Invariants

### Invariants That Must Hold
- `renderGraph(model, width, theme)` remains **100% pure, synchronous, deterministic**, with no filesystem/Pi dependencies (reused by both `formatPlan` and `graph-widget.ts`).
- Every rendered line satisfies `visibleLength(line) <= Math.max(4, Math.floor(width))` and never splits a grapheme cluster or leaves an unclosed ANSI escape sequence.
- `lines.length <= Math.max(1, Math.floor(maxHeight))`.
- Edge states (`fired` / `pending` / `dead`) remain visually distinguishable both with and without a `theme` (live monochrome fallback).
- Existing snapshot contracts for chains, teams, diamonds, parallel-chain joins, and single-row skip edges stay clean and readable.
- No silent node drops: every node in `model.nodes` is either rendered or counted in `+N more`.

### Risks
- **Track explosion on dense bipartite gaps**: A 6×6 all-to-all bipartite gap could request up to 6 vertical tracks (~16 chars wide) per gap; if too wide for `width`, the track cap must cleanly trigger compaction or vertical fallback rather than producing unreadable spaghetti.
- **Row-count inflation from virtual skip-edge lanes**: Many long skip edges add virtual rows, increasing horizontal height and potentially hitting `DEFAULT_MAX_HEIGHT = 24`. Mitigate by packing non-overlapping skip edges onto shared virtual lanes (interval packing across levels).
- **Snapshot churn**: Changing gap routing or loop-annotation truncation for already-passing tests in `bootstrap/graph-view.test.ts` (and `tools.test.ts:1675`) could break existing assertions unless the fast path preserves exact output for simple `straight`/`star`/`single-skip` cases.
- **TUI reflow stability**: Even with progressive compaction, a running node gaining `+6` chars (` 00:01`) near a width boundary can shift column widths. Reserving or prioritizing label truncation over layout flipping avoids jarring horizontal↔vertical jitter during a live run.

---

## 7. Decisions That Belong to the Human

1. **Loop annotation verbosity on non-decision loop-body nodes**: `bootstrap/graph-widget.ts:69-73` currently attaches `↺ attempt/max (changes_requested)` to **every** node in the loop body (e.g., `build-a`, `test-a`, AND `review-a`), repeating `(changes_requested)` 2–3 times on the same row. Should non-decision body nodes show only `↺ 2/4` while the decision node shows the verdict `↺ 2/4 (changes_requested)` (or abbreviate `changes_requested` → `reject`)?
2. **Height cap (`DEFAULT_MAX_HEIGHT = 24`) for large live graphs (12–32 nodes)**: When a convoluted graph exceeds 24 lines, should the widget (a) keep strict top-down slicing with `+N more`, (b) raise/make `maxHeight` configurable, or (c) collapse all-`succeeded` upstream levels into a single summary line (`✓ 6 upstream nodes done`) so active `running`/`failed`/`blocked` downstream nodes stay visible inside 24 lines?
3. **Crossing edges in horizontal mode**: When a gap has true topological crossings (e.g., `K_{2,2}`), is an orthogonal multi-track `┼` crossing acceptable in horizontal mode, or should gaps exceeding a crossing threshold (e.g., `> 2` crossings or `> 4` tracks) prefer the cleaner wrapped vertical view?
4. **Snapshot compatibility vs. unified orthogonal style**: Should simple graphs (`down_skew`, `star`, single-row `skip`) keep their exact current glyphs so existing snapshot tests pass untouched, or is updating `down_skew`/`up_skew` snapshots acceptable if unified under the multi-track router?
