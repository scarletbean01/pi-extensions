# 06: Split run lifecycle, part 1: planning and launch

**What to build:** Planning (normalization, definition preparation, staged-plan validation/replay) and launch (lock order, evidence preparation, Host startup/readiness, in-flight draining, release marker publication) become separate modules behind the existing service interface. See the Module boundaries decisions in the [P0 spec](../../factory-alignment/spec-p0.md).

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] The existing service and exports are the compatibility interface and are unchanged; existing deterministic and runtime test imports keep working.
- [ ] Launch consumes the prepared launch data, not the preview, and keeps the request-key-then-run lock order, evidence preparation before Host start, and retention of partial handles when draining in-flight launches.
- [ ] The factory owns SQLite release authorization and Bootstrap owns marker publication; the synchronous handoff has no async gap, and an uncertain commit never writes definite abort evidence.
- [ ] A launch-time evidence seam follows the learned-constraints precedent (typed, digest-pinned evidence persisted before any Host starts, verified at worker admission) and is left ready for later memory work without changing behavior now.
- [ ] No schema, format, lock-order or dispatcher-surface change; release-handoff and launch regressions pass.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.
