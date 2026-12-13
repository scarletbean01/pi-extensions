# 13: Checkout-exclusive observation

**What to build:** With blocking Write scope or active Risk lanes, no other participating work overlaps an **Attempt**'s observation window on the same physical checkout, so changes are attributable; unrelated checkouts keep running. See the Write scope decisions in the [P0 spec](../../factory-alignment/spec-p0.md).

**Blocked by:** 06, 10.

**Status:** done

- [x] Coordination is keyed to the physical checkout (not run ID, path spelling, Git repository or declared glob); Agents and Command nodes are treated as potential writers even with no `write_paths`.
- [x] Both Direct runs and factory launches on the updated harness participate, even in warning-only mode, so a non-enforcing run cannot overlap an exclusive observation; with no exclusivity needed, existing concurrency, Capacity holds and overlapping-path ownership are unchanged.
- [x] Built on existing admission and recovery mechanisms; no dispatcher scheduler is introduced.
- [x] Disjoint branches, and a Direct run against a factory run, cannot overlap an exclusive window on one checkout; a different checkout continues.
- [x] Interference or loss of valid observation reports unknown scope rather than blaming a node; the hold is kept while a writer may be active (`needs_attention`, existing recovery and settlement), and incomplete snapshots alone do not keep a checkout held once execution is known to have stopped.
- [x] Documentation states plainly that this is cooperation among participating runs, not a filesystem sandbox.
- [x] Tests cover each case above, including a surviving writer holding the checkout.
- [x] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.

**Evidence:** Confirmed done by the user. Work landed on `main` via `p0-t13` (commits `65e3c85`..`950b2fc`, merges `659b1eb`, `2e14f43`, `5c8ffb6`): new `bootstrap/checkout-observation.ts`, coordination in `worker.ts`/`lanes.ts`/`recovery.ts`/`node-admission.ts`, tests in `command-node.test.ts`, `lanes.test.ts`, `ownership.test.ts`, `write-scope.test.ts`, `worker.test.ts`, and doc updates in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md`, `GRAPH-SPEC.md`.
