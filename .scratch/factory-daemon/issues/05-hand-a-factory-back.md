# 05: Hand a factory back

**What to build:** `pi-factory remove <factory>` makes the daemon give up a factory while it keeps running, so that a Pi session can manage it again. No existing operation does this: today another process can take over only after the managing process has died. See the [spec](../spec.md) (user stories 15-17; releasing management is new) and ADR 0021.

**Blocked by:** 02

**Status:** done

- [x] Only the live manager can release management, and the release is durable.
- [x] After `remove`, a Pi session can `/factory resume` the factory, and the daemon neither schedules it nor takes it back after a restart.
- [x] Queued inputs, running work, capacity holds and a stop are unchanged, and nothing is deleted.
- [x] Releasing with work running leaves evidence that the next manager can settle.
- [x] Any storage change follows the versioned, upgrade-on-explicit-write rules, and older stores stay readable.

Verification: reviewer first delta CLEAN at cb62f1bb5a8339b0d8d3368e5bad8ca134cdb408; strict typecheck clean; deterministic 3113 passed/5 skipped with known compiler failure and delegate-runner flake, which passed isolated (1/1); diff checks passed.
