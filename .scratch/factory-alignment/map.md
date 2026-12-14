# Wayfinder: Factory alignment

## Destination

Buildable specifications for aligning the Bootstrap **Software factory** across the local-engine arc (`P0`–`P3` of [`docs/factory-alignment-roadmap.md`](../../docs/factory-alignment-roadmap.md)): a typechecked and modularized verification substrate with scalable working-tree snapshots and mechanical **Write scope** enforcement (`P0`), **Factory blueprints** with protected specification tests and upstream acceptance-gap auditing (`P1`), two-half throughput and quality/value telemetry (`P2`), and digest-pinned lazy institutional memory with held-out proposal checks (`P3`).

## Notes

- Consult [`GLOSSARY.md`](../../GLOSSARY.md), [`docs/factory-alignment-roadmap.md`](../../docs/factory-alignment-roadmap.md), [`docs/factory-guide.md`](../../docs/factory-guide.md), [`GRAPH-SPEC.md`](../../GRAPH-SPEC.md), [`bootstrap/README.md`](../../bootstrap/README.md), and [`docs/adr/`](../../docs/adr/) (`0001`–`0009`); verify current source files rather than relying on older `.scratch/` plans.
- Consult the engineering `wayfinder`, `domain-modeling`, `codebase-design`, and `prototype` guides plus the productivity `grilling` guide when working tickets on this map.
- **Tracker convention:** Local markdown under `.scratch/factory-alignment/` (`map.md` + `issues/NN-<slug>.md`). Refer to every ticket by its full title wrapping its link, never by bare numbers or slugs.
- **P0 spec:** [spec-p0.md](spec-p0.md) collapses the four resolved P0 decisions; tickets are in [`.scratch/factory-alignment-p0/`](../factory-alignment-p0/README.md).
- **P1–P3 specs:** [spec-p1.md](spec-p1.md) (blueprints, protected tests, acceptance auditing), [spec-p2.md](spec-p2.md) (telemetry and outcome recording), and [spec-p3.md](spec-p3.md) (lazy factory knowledge and held-out checks) collapse the resolved P1–P3 decisions. P0 and P1 precede the shipped P2; P3 follows P2 and takes its own manifest/task-input bump (v11). P3 tickets are in [`.scratch/factory-alignment-p3/`](../factory-alignment-p3/README.md).
- **P0 and P1 are built; P2 is shipped:** `all` includes strict production typechecking; factory/lifecycle facades are split by workflow; verification v3 and lane snapshot v2 share bounded byte-exact capture; per-attempt Write scope and cooperative checkout-exclusive observation are wired; and P1 factory blueprints include protected tests and acceptance auditing. P2 adds read-only metrics, the `WorkerCompletion` v10 usage ledger, and SQLite v14 outcomes. Manifest v9 remains current; P3 is the next separate implementation phase.
- **Standing architectural guardrails:** Preserve ADRs `0001`–`0009`; current stores are `factories.sqlite` v14 and `WorkerCompletion` v10, while manifests remain v9. Batch future schema changes deliberately rather than bumping per feature. The dispatcher tool schemas remain eight tools, exactly pinned at 24,591 serialized characters / 24,597 UTF-8 bytes in [`bootstrap/tools.test.ts`](../../bootstrap/tools.test.ts); any future change needs an explicit resolved decision and budget review.
- **Settled prior art:** Runtime **Steering notes** (`/bootsteer`, [ADR 0009](../../docs/adr/0009-file-backed-steering-notes-in-turn-messages.md), [`.scratch/node-steering-notes/`](../node-steering-notes/spec.md)) are shipped on `main` (`46eafd1`); downstream telemetry and **Constraint proposal** decisions consume their durable `steering/` records as-is.
- **Forward compatibility with worktrees:** Even though multi-worktree concurrency is out of scope for this map, the snapshot and **Write scope** implementations are rooted per physical checkout; preserve that boundary and avoid single-checkout assumptions that would block per-run git worktrees later.

## Decisions so far

<!-- the index: one line per closed ticket, enough to judge relevance, then zoom the link for the detail the ticket holds -->

- [Define the static typecheck gate and zero-install dependency resolution](issues/01-define-static-typecheck-gate.md#resolution): Clear the strict production baseline, then run the zero-install check as a named suite included in `all`.
- [Choose module boundaries for decomposing factory operations and run lifecycle](issues/02-choose-module-boundaries-for-operations-and-lifecycle.md#resolution): Keep the existing facades, split by workflow without changing transaction or lock ownership, and give telemetry, launch memory, and attempt snapshots separate seams.
- [Specify scalable working-tree snapshotting across Git and non-Git checkouts](issues/03-specify-scalable-working-tree-snapshotting.md#resolution): Use bounded byte-exact filesystem snapshots across checkout types and version the evidence locally.
- [Define mechanical write-scope enforcement and shared-checkout writer attribution](issues/04-define-mechanical-write-scope-and-writer-attribution.md#resolution): Use checkout-exclusive observation for blocking enforcement and Risk lanes; fail a proven violation without routing a revision.
- [Decide review-loop topology and protected-test structure for factory blueprints](issues/05-decide-blueprint-loop-topology-and-protected-tests.md#resolution): Keep disjoint loops (concentric deferred); three bundled blueprints with blocking Write scope, test-author outside the loop, and a sink acceptance-auditor.
- [Define two-half factory telemetry and post-settlement outcome recording](issues/06-define-two-half-telemetry-and-outcome-recording.md#resolution): Read-only Tier A rollups with typed unavailability, a v10 usage field plus a v14 human-only outcome table in one P2 bump, surfaced on `/factory metrics` and the viewer with no dispatcher schema growth.

- [Choose the lazy institutional-memory model and held-out proposal check](issues/07-choose-lazy-institutional-memory-and-held-out-checks.md#resolution): Human-curated, digest-pinned `.pi/factory-knowledge/` copied into the session and read via `bootstrap_read_input` `kind: "knowledge"`; advisory held-out checks from a human-declared allow-list with checkout-change detection; one P3 manifest bump, no SQLite.

## Not yet specified

Nothing open.

## Out of scope

- Conditional node skipping by **Risk lanes**. Lanes gate approval at **Decision nodes** only. Skipping would need lazy node launch, which is a separate effort.
- Re-designing or modifying `/bootsteer` runtime **Steering notes** ([ADR 0009](../../docs/adr/0009-file-backed-steering-notes-in-turn-messages.md)), which are already implemented and merged on `main`.
- `P4` boundary expansions from [`docs/factory-alignment-roadmap.md`](../../docs/factory-alignment-roadmap.md): per-run git worktree concurrency (`workspace_strategy: "worktree"`), Linux OS worker sandboxing (`bwrap`/Landlock/cgroups), and external Jira/Linear/GitHub intake or draft-PR CLI adapters.
- Autonomous post-merge deployment, autonomous incident remediation, or unattended comment-triggered PR auto-fix loops (`/autofix-pr`-style workflows).
