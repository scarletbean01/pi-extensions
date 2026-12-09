# 14: Risk lane loop baseline protection

**What to build:** A review loop's cumulative **Risk lane** baseline stays valid through finalization, so a parked revision cannot absorb a sibling's changes and `contained` means what it says. See the Write scope decisions in the [P0 spec](../../factory-alignment/spec-p0.md).

**Blocked by:** 09, 13.

**Status:** ready-for-agent

- [ ] Outside work on the checkout is excluded from the cumulative loop baseline through finalization, including parked periods, revisions and human waits; the per-attempt scope check stays separate from the cumulative comparison.
- [ ] Within a loop, members run in dependency order with non-overlapping observation windows and do not re-acquire a conflicting loop hold, so a loop never deadlocks itself.
- [ ] Unknown scope keeps the existing floor (`closed` with a configured closed lane, otherwise `wide`).
- [ ] Tests show a parked revision cannot pick up a sibling's changes in the lane and a loop completes without self-deadlock.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.
