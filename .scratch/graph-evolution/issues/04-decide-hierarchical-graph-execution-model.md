# Choose the hierarchical graph execution model: static subgraphs, dynamic decomposition, or bounded hybrid

Type: grilling
Status: resolved
Assignee: scarlet_bean
Blocked by: none

## Question

Bootstrap's current **Run graph** ([`GRAPH-SPEC.md`](../../../GRAPH-SPEC.md)) is a flat, statically declared DAG of up to 32 **Nodes** executed by the agents themselves with no central scheduler ([ADR 0001](../../../docs/adr/0001-agents-drive-graph-execution.md)), where all nodes launch eagerly at release and static `max_total_attempts`, capacity holds, and immutable **Factory definition versions** depend on knowing the graph up front.

Decide the founding architecture for a hierarchical graph of nodes where tasks propagate from the root node down to the leaves and leaves report back up to their parents, across both **Direct runs** and **Software factories**:

1. **Hierarchy model:** Compare three architectures and choose one:
   - **Static nested subgraphs / tree plans:** Parent and child nodes (or reusable subgraphs) are declared statically at plan time; execution propagates top-down and rolls up bottom-up.
   - **Dynamic runtime task decomposition:** A parent node decomposes its assignment at runtime by spawning child nodes/subtrees (potentially recursively) and awaiting their completion.
   - **Bounded hybrid:** Static budget/depth/template/persona envelopes declared at plan time (preserving factory version immutability, static attempt/concurrency ceilings, and capacity holds) within which a parent node may instantiate bounded child subtrees at runtime.
2. **ADR 0001 & launch posture:** If child nodes can be spawned or expanded after release, how does execution remain durable and crash-recoverable — does a parent node launch children directly through the **Host** / runner seam, or is a lightweight runtime coordinator/lazy-launch seam required (and does that warrant a new ADR amending [ADR 0001](../../../docs/adr/0001-agents-drive-graph-execution.md))?
3. **Bounds & factory immutability:** How are depth limits, fan-out ceilings, total-attempt budgets, write-path ownership, and immutable **Factory definition versions** enforced so a recursive hierarchy cannot run away or drift from its bound version?
4. **Canonical vocabulary:** Name the hierarchical concepts (root, parent/composite node, child node, subtree, delegation vs. **Subagent** in [`GLOSSARY.md`](../../../GLOSSARY.md)) so hierarchy stays unambiguously distinct from Pi's non-node **Subagents**.

## Answer

Recorded in [ADR 0011](../../../docs/adr/0011-bounded-hierarchical-child-expansion.md) and hardened in [`GLOSSARY.md`](../../../GLOSSARY.md):

1. **Bounded hybrid model inside a single-run tree with active Parent nodes:**
   - **Execution model:** Adopt the **Bounded hybrid** architecture across both **Direct runs** and **Software factories** — freeze the structural **Delegation envelope** at plan/publish time and allow authorized **Parent nodes** to instantiate bounded **Child expansions** at runtime (static trees work naturally as a constrained case).
   - **Run containment:** Every **Root node** and **Child node** executes inside **one `Run`** (`one task_id`, one session directory, one checkout **Capacity hold**, one shared attempt/node budget, one **Cancellation intent**, one atomic two-axis **Settlement** per [ADR 0010](../../../docs/adr/0010-shared-node-runner-seam-and-two-axis-settlement.md), and one unified **Run graph**). Nested child `Run`s are rejected.
   - **Parent node role:** Standardize on **active Parent nodes** as the single runtime primitive (an executing node decomposes its task, dispatches bounded children, awaits their completion, and synthesizes their outputs upward). Reusable static sub-pipelines remain plan-time **Factory blueprints**/templates rather than a separate passive container runtime.
   - **Orthogonal `NodeKind` representation:** Keep [ADR 0010](../../../docs/adr/0010-shared-node-runner-seam-and-two-axis-settlement.md)'s closed 4-value `NodeKind` (`"agent" | "command" | "delegate" | "cicd"`). Hierarchy is an orthogonal static `delegation` envelope/capability (`delegation: true` on Pi **Agents** initially; any allowed `NodeKind` may participate as a **Child node**).
   - **Child batch topology:** Each **Child expansion** may form an **acyclic child mini-DAG** (supporting both parallel 0-edge tree fan-out and intra-batch sibling `depends_on` edges via Bootstrap's existing DAG/join engine), with cross-subtree edges strictly forbidden to preserve clean subtree boundaries.

2. **Parent-driven durable expansion under `run.lock` (ADR 0011 extending ADR 0001):**
   - No central scheduler or run-local coordinator daemon is added. Authorized **Parent nodes** receive a worker-only delegation tool (zero dispatcher tool-schema cost, preserving [ADR 0010](../../../docs/adr/0010-shared-node-runner-seam-and-two-axis-settlement.md)'s 8-tool ceiling).
   - Under `run.lock`, the shared expansion module validates the **Delegation envelope** and **Cancellation intent**, commits an idempotent append-only **Child expansion** record under the `v12` manifest hierarchy extension **before** launching anything, and then launches children directly via the run's frozen **Host backend** (`herdr`/`hc` independent tabs/terminals via `--no-parent --no-notify`) or `headless_process` runner seam, recording each child's `host_ref` and durable **Execution handle**.
   - Every reader (`bootstrap_status`, `bootstrap_cancel`, `bootstrap_recover`, `factory-settlement.ts`, `graph-view.ts`) projects root `manifest.json` plus committed expansion records as one unified **Run graph** (preserving [ADR 0003](../../../docs/adr/0003-handoff-offer-is-the-only-authority.md): crash recovery, cancellation, and settlement see all committed children even if the parent dies mid-expansion).
   - Every expansion carries a deterministic `expansion_id` scoped to `(parent_node_id, parent_attempt_id, expansion_key)` so replays finish unlaunched children rather than double-spawning. Child `node_id` / `instance_id` values remain strictly filesystem-safe (`NODE_ID_PATTERN`, no `/`, no `.`-suffix attempt ambiguity), while structured lineage metadata (`parent_node_id`, `parent_attempt_id`, `expansion_id`, `depth`, `local_id`) is the sole authoritative tree link.

3. **Frozen child profile catalog, monotonic ceilings, and Write-scope attenuation:**
   - **Run-level `child_profiles` catalog:** Plans and `factory_versions` freeze a flat run-level `child_profiles` map (resolved personas with pinned models, thinking levels, tools, extensions, **Allowed skills**, runner configs, and optional `allowed_children?: string[]` catalog references for bounded self-similar recursion). Parents select strictly from allowed profiles and supply `sub_task`, optional narrower `write_paths`, and intra-batch wiring — zero ad-hoc personas, models, tools, skills, or commands at runtime.
   - **Five hard monotonic ceilings (enforced under `run.lock`, capped by `bootstrap.json` operator ceilings):**
     - `max_depth` (root = `0`; recursion terminates mechanically at `depth === max_depth` by withholding the delegation tool and rejecting expansion),
     - `max_children_per_node` (fan-out limit per parent),
     - `max_total_nodes` (total static + expanded nodes, defaulting to `32` and configurable up to the `bootstrap.json` ceiling),
     - `max_concurrent_nodes` (ceiling on simultaneously active/live nodes to prevent local terminal exhaustion),
     - `max_total_attempts` (run-wide attempt ceiling; expansion is rejected before commit if remaining attempts cannot cover at least one attempt per newly spawned child).
   - **Monotonic Write-scope attenuation:** `child.write_paths` must be a mechanical subset of the parent's `delegation.write_paths` (never escalating), and a **Parent node** defaults to `write_paths: []` (read-only coordinator) to avoid parent/child snapshot collisions on `shared_cwd`.

4. **Canonical vocabulary ([`GLOSSARY.md`](../../../GLOSSARY.md)):**
   - Added **Root node**, **Parent node**, **Child node**, **Delegation envelope**, **Child expansion**, and **Subtree** (and updated **Node**), keeping first-class **Child nodes** unambiguously distinct from Pi's non-node **Subagents**.
