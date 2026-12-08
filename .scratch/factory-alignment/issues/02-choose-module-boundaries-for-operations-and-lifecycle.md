# Choose module boundaries for decomposing factory operations and run lifecycle

Type: grilling
Status: open
Blocked by: none

## Question

[`factory/operations.ts`](../../../factory/operations.ts) (8,013 lines) and [`bootstrap/lifecycle.ts`](../../../bootstrap/lifecycle.ts) (6,587 lines) concentrate critical durability, fencing, and state-projection invariants in two monolithic files before `P0`–`P3` add **Write scope** enforcement, **Factory blueprints**, two-half telemetry, and lazy institutional memory.

Inspect the internal call graphs, transaction boundaries (`BEGIN IMMEDIATE` super-journal commits across `factories.sqlite` and `factory-coordination.sqlite`), lock scopes, and existing test import seams across `factory/` and `bootstrap/`, then decide:

1. What deep-module boundaries should split `factory/operations.ts` (for example: storage/migrations & row digests, version publication/restore, FIFO reservation & release gate, direction/exhaustion requests, **Constraint proposals**, settlement/clearance/deletion, and read-only inspection/telemetry projections) so each module hides its internal SQL/state invariants behind a small interface without duplicating authority or hot-journal guards?
2. What deep-module boundaries should split `bootstrap/lifecycle.ts` (for example: plan normalization/staging, **Host** launch & partial-failure handle draining, status/report/steering read projection, and cancellation/recovery/cleanup) while preserving `BootstrapService`'s public surface and existing deterministic/runtime test imports?
3. Which module seams will own upcoming read-only telemetry rollups and launch-time snapshot/memory hooks so downstream work lands cleanly without re-growing either facade?
