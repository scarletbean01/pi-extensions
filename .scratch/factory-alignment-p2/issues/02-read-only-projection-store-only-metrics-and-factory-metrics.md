# 02: Read-only projection, store-only metrics and `/factory metrics`

**What to build:** An operator can run `/factory metrics <factory>` and see queue wait, cycle time, blocked-head time by blocking kind, exhaustion rate and **Operator clearance** rate, as a readable report or as JSON. The numbers come from a new read-only projection seam, built on the module split from P0, which later tickets and the web viewer share. Each metric is typed with its value, its sample size and an unavailable breakdown by reason, and a metric no run can contribute to shows "evidence unavailable" with no number. See the Read-only projection decisions in the [P2 spec](../../factory-alignment/spec-p2.md).

**Blocked by:** The P0 build must be merged.

**Status:** ready-for-agent

- [ ] `/factory metrics <factory>` prints a human report; the same data is available as JSON (for example via a flag), produced by one shared projection.
- [ ] Store-only metrics are computed from the current SQLite store and are always computable: queue wait, cycle time, blocked-head time by blocking kind, exhaustion rate, **Operator clearance** rate.
- [ ] Every metric is typed with value, sample size and an unavailable count by reason. A rate never renders without its denominator and unavailable count. An empty contributor set renders "evidence unavailable" and no number, never zero.
- [ ] The projection never calls a waiting or repair-capable status path, performs no writes, and never influences admission, routing or settlement.
- [ ] The projection lives in its own module behind the seam chosen by the module-boundaries decision, so inspect and the viewer can share it without importing the operations facade internals.
- [ ] No new dispatcher tool, no new `factory_inspect` action, and zero added dispatcher schema bytes.
- [ ] Tests, on a fixture factory with a prepared store: rollups match the raw timestamps; blocked-head time is split by blocking kind; an empty set reports "evidence unavailable" with no number; the projection performs no writes and calls no repair-capable status path; the JSON and the human report agree.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/factory-guide.md` is updated where this ticket changes it (the new command and its output), and stale claims are removed.
