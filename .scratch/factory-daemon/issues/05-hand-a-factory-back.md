# 05: Hand a factory back

**What to build:** `pi-factory remove <factory>` makes the daemon give up a factory while it keeps running, so that a Pi session can manage it again. No existing operation does this: today another process can take over only after the managing process has died. See the [spec](../spec.md) (user stories 15-17; releasing management is new) and ADR 0021.

**Blocked by:** 02

**Status:** ready-for-agent

- [ ] Only the live manager can release management, and the release is durable.
- [ ] After `remove`, a Pi session can `/factory resume` the factory, and the daemon neither schedules it nor takes it back after a restart.
- [ ] Queued inputs, running work, capacity holds and a stop are unchanged, and nothing is deleted.
- [ ] Releasing with work running leaves evidence that the next manager can settle.
- [ ] Any storage change follows the versioned, upgrade-on-explicit-write rules, and older stores stay readable.
