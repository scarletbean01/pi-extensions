# 05: Split factory operations, part 2: admission, requests, proposals, settlement

**What to build:** The remaining factory workflows move into their own modules behind the same facade: input admission and FIFO launch, direction/exhaustion requests, constraint proposals, and settlement/clearance/retirement. See the Module boundaries decisions in the [P0 spec](../../factory-alignment/spec-p0.md).

Note from part 1: move the workflow-specific code that part 1 left in `factory/storage.ts` (manager authority, settlement/clearance codecs, retirement/non-release reconciliation, input validation, queue helpers) into its workflow modules.

**Blocked by:** 04.

**Status:** ready-for-agent

- [ ] Each mutating workflow owns its complete transaction; reservation and release authorization remain separate commits, each on one connection with the coordination database attached.
- [ ] Settlement and Operator clearance each recheck their own evidence and commit the attempt/input transition, deletion of both Capacity holds and the managed-run association, and request fencing together; they are not turned into independently committing repositories.
- [ ] Proof that a launch never released stays distinct from settlement and can retain holds for exact retry.
- [ ] The constraint-proposal checkout lock and the durable pending-write/file-sync protocol are kept.
- [ ] A separate read-only projection seam exists (or is left clearly reserved) for later telemetry rollups, without calling a repair-capable path.
- [ ] Public interfaces, sync/async contracts, lock order and persisted formats are unchanged; the settlement, clearance, cancel and release-gate regressions pass; layout checks adapted, not weakened.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.
