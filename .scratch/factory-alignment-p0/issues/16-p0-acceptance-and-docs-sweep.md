# 16: P0 acceptance and docs sweep

**What to build:** P0 is verified end to end and its documentation is truthful. See the Testing Decisions in the [P0 spec](../../factory-alignment/spec-p0.md).

**Blocked by:** 03, 05, 07, 11, 12, 14, 15.

**Status:** ready-for-agent

- [ ] `all` (including `typecheck`) is green in strict mode; the dispatcher tool surface is unchanged (8 tools, serialized schema within the existing ceiling) and no SQLite `v13` or manifest `v9` bump occurred.
- [ ] The spec's Write scope scenarios pass together: legitimate and out-of-scope change, omitted scopes, required artifact outside scope, rename across the boundary, warning-only and incomplete evidence, surviving writer, disjoint-branch and Direct-versus-factory exclusion, unrelated checkout continuing, parked revision isolation, violation creating no handoff or revision while an expected test rejection still does, and a queued input using its bound version.
- [ ] Docs sweep: `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md`, `GRAPH-SPEC.md` and the roadmap are checked for stale claims and corrected.
- [ ] The orchestrator skill guides outside the repository (not in git) are updated for the new suite, snapshot and Write scope behavior.
- [ ] The map's remaining open items are reviewed and the map is updated to record that P0 is built.
