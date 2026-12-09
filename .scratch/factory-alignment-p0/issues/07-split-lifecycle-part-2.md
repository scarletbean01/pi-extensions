# 07: Split run lifecycle, part 2: observation, cancellation, recovery, cleanup

**What to build:** Passive status/report/steering observation is separated from repair, cancellation, recovery and cleanup, with cancellation/recovery/cleanup still on the existing run-lock protocol. See the Module boundaries decisions in the [P0 spec](../../factory-alignment/spec-p0.md).

**Blocked by:** 06.

**Status:** ready-for-agent

- [ ] Passive status/report/steering observation never repairs or auto-cleans; repair and auto-cleanup are a separate seam.
- [ ] Cancellation, recovery, repair and cleanup keep the run-lock protocol, including the direct-run pre-lock cancellation intent that the readiness barrier observes.
- [ ] The existing service interface and exports are unchanged.
- [ ] Cancellation, recovery and cancel-service regressions pass; layout checks are adapted to keep their coverage.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.
