# Choose module boundaries for decomposing factory operations and run lifecycle

Type: grilling
Status: closed
Assignee: scarlet_bean
Blocked by: none

## Question

[`factory/operations.ts`](../../../factory/operations.ts) (8,013 lines) and [`bootstrap/lifecycle.ts`](../../../bootstrap/lifecycle.ts) (6,587 lines) concentrate critical durability, fencing, and state-projection invariants in two monolithic files before `P0`–`P3` add **Write scope** enforcement, **Factory blueprints**, two-half telemetry, and lazy institutional memory.

Inspect the internal call graphs, transaction boundaries (`BEGIN IMMEDIATE` super-journal commits across `factories.sqlite` and `factory-coordination.sqlite`), lock scopes, and existing test import seams across `factory/` and `bootstrap/`, then decide:

1. What deep-module boundaries should split `factory/operations.ts` (for example: storage/migrations & row digests, version publication/restore, FIFO reservation & release gate, direction/exhaustion requests, **Constraint proposals**, settlement/clearance/deletion, and read-only inspection/telemetry projections) so each module hides its internal SQL/state invariants behind a small interface without duplicating authority or hot-journal guards?
2. What deep-module boundaries should split `bootstrap/lifecycle.ts` (for example: plan normalization/staging, **Host** launch & partial-failure handle draining, status/report/steering read projection, and cancellation/recovery/cleanup) while preserving `BootstrapService`'s public surface and existing deterministic/runtime test imports?
3. Which module seams will own upcoming read-only telemetry rollups and launch-time snapshot/memory hooks so downstream work lands cleanly without re-growing either facade?

## Resolution

The operator approved the module split, the downstream seams, and a behavior-preserving refactor. The P0 spec should carry the following decisions.

### Factory operations

Keep [`factory/operations.ts`](../../../factory/operations.ts) as the existing callable facade. Use one internal storage module for SQLite connection policy, attachment, migrations, and row integrity; reuse the existing record codecs rather than creating a second authority. Keep passive opens separate from writer recovery and launch preflight. Passive inspection must not recover a hot journal or upgrade a database, and receipt lookup must not require the coordination database.

Split workflows by responsibility: version publication/restore; input admission and FIFO launch (reservation, exact retry, and release authorization); direction/exhaustion requests; constraint proposals; settlement/clearance and retirement; and passive inspection. Preserve manager authority, deletion guards, and shared release-evidence validation as single sources of truth. Keep the constraint proposal checkout lock and the durable pending-write/file-sync protocol.

Each mutating workflow owns its complete transaction. Reservation and release authorization remain **separate** commits; each uses one connection with the coordination database attached. Settlement and Operator clearance each recheck their own evidence and commit the attempt/input transition, deletion of both Capacity holds and the managed-run association, and request fencing together. Proof that a launch never released remains distinct from settlement and can retain the holds for exact retry. Don’t turn these atomic workflows into a sequence of independently committing repositories. See [reservation and release](../../../factory/operations.ts#L6777), [settlement and clearance](../../../factory/operations.ts#L4752), and [passive database access](../../../factory/operations.ts#L2152).

### Bootstrap lifecycle

Keep [`BootstrapService` and existing exports](../../../bootstrap/lifecycle.ts) as the compatibility interface. Put normalization, definition preparation, and staged-plan validation/replay in planning; use the prepared launch data, not the preview, as the interface to launch. Launch owns the request-key-then-run lock order, evidence preparation, Host startup/readiness, draining in-flight launches and retaining partial handles, and exclusive `release.json` publication. Reuse the existing Host seam.

Factory owns SQLite release authorization; Bootstrap owns marker publication. Preserve the synchronous handoff with no async gap and distinguish an uncertain commit from a definite pre-release failure: the uncertain path must not write definite abort evidence. Keep cancellation, recovery, repair, and cleanup on the existing run-lock protocol, including the direct-run pre-lock cancellation intent that the readiness barrier observes. Separate passive status/report/steering observation from repair and auto-cleanup. See [launch locking](../../../bootstrap/lifecycle.ts#L2432), [release handoff](../../../bootstrap/lifecycle.ts#L2830), and [status observation and repair](../../../bootstrap/lifecycle.ts#L3462).

### Downstream seams

- **Telemetry:** Derive rollups in a separate read-only projection shared by inspect and the web viewer, from verified Factory records and durable Bootstrap run evidence. Do not call `waitForStatus` or a repair-capable status path. Missing or damaged metric evidence is report-only; it cannot affect admission, routing, or settlement. A future operator outcome action writes through a separate workflow.
- **Launch-time memory:** Follow the [existing learned-constraints precedent](../../../bootstrap/lifecycle.ts#L1314): preparation resolves and carries typed, digest-pinned evidence; launch persists matching evidence before any Host starts; worker admission verifies the binding. Keep capture out of `beforeRelease`. The memory decision owns the representation and exact timing relative to Factory reservation.
- **Working-tree snapshots:** Keep capture in the [agent worker](../../../bootstrap/worker.ts#L2139) and [command runner](../../../bootstrap/command-runner.ts#L851), through shared snapshot code, at the per-attempt before/after points. A run-wide baseline is not a substitute for attempt or revision evidence. The snapshotting and Write scope decisions own the algorithm, writer attribution, and enforcement policy.

### Refactor acceptance

Preserve existing imports and sync/async contracts, lock order, persisted formats, and dispatcher tool surface. Add no hook framework or schema changes just for this split. Verify behavior through the existing crash-window, [hot-journal](../../../bootstrap/factory-release-gate.test.ts#L904), [settlement](../../../bootstrap/factory-cancel.test.ts#L132), [cancellation](../../../bootstrap/cancel-service.test.ts#L201), and [passive-read](../../../bootstrap/factory-release-gate.test.ts#L471) regressions. Adapt source-layout checks to preserve their coverage rather than pin implementation bodies to a facade.

This closes the design decision only; no implementation has changed.
