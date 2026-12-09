# Define hierarchical Run graph rendering, widget display, and Factory Web Viewer UX

Type: grilling
Status: open
Assignee: unassigned
Blocked by: 04, 05

## Question

With [Choose the hierarchical graph execution model: static subgraphs, dynamic decomposition, or bounded hybrid](04-decide-hierarchical-graph-execution-model.md) ([ADR 0011](../../../docs/adr/0011-bounded-hierarchical-child-expansion.md)) and [Define parent-child task propagation, bottom-up reporting, loops, and failure/cancellation propagation](05-define-parent-child-handoff-reporting-and-failure-semantics.md) ([ADR 0012](../../../docs/adr/0012-hierarchical-propagation-waiting-and-cascade.md)) settled, define how Bootstrap's read-only observation surfaces render hierarchical **Run graphs** without regressing flat-graph readability or breaking strict read-only guarantees:

1. **Unified tree + DAG projection (`bootstrap/graph-view.ts`):** How should `graph-view.ts` project root `manifest.json` plus `<session_dir>/expansions/*.json` into a deterministic hierarchical view showing **Parent nodes**, **Child wait** state, multi-wave **Child expansions**, intra-batch mini-DAG edges, attempt-scoped expansions inside outer **Loop bodies**, and rolled-up **Subtree** progress/status?
2. **Terminal widget and `/bootgraph` compact layout (`bootstrap/graph-widget.ts`):** How should nested trees render inside narrow terminal widths (indentation, depth/wave badges, default collapse/expand behavior for completed vs. active/failed subtrees, and bounding line count so large 32-node trees stay legible)?
3. **Factory Web Viewer UX and inspection:** How should the read-only Factory Web Viewer present collapsible **Subtree** nesting, per-expansion lineage (`parent_node_id`, `parent_attempt_id`, `expansion_id`, `depth`), child **Attempt outputs** / **Direction requests** / **Steering notes**, and fail-closed blocking **Write scope** violation provenance?
4. **Status & report summaries (`bootstrap_status`, `bootstrap_report`, `reporting.ts`):** What rolled-up hierarchy counts, active **Child wait** summaries, and descendant failure causes appear in compact status/report outputs while keeping existing flat-run outputs clean and backward-compatible?
