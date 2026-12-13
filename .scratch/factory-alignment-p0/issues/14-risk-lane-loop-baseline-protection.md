# 14: Risk lane loop baseline protection

**What to build:** A review loop's cumulative **Risk lane** baseline stays valid through finalization, so a parked revision cannot absorb a sibling's changes and `contained` means what it says. See the Write scope decisions in the [P0 spec](../../factory-alignment/spec-p0.md).

**Blocked by:** 09, 13.

**Status:** done

- [x] Outside work on the checkout is excluded from the cumulative loop baseline through finalization, including parked periods, revisions and human waits; the per-attempt scope check stays separate from the cumulative comparison.
- [x] Within a loop, members run in dependency order with non-overlapping observation windows and do not re-acquire a conflicting loop hold, so a loop never deadlocks itself.
- [x] Unknown scope keeps the existing floor (`closed` with a configured closed lane, otherwise `wide`).
- [x] Tests show a parked revision cannot pick up a sibling's changes in the lane and a loop completes without self-deadlock.
- [x] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.

**Evidence:** Landed on `main` via `p0-t14`; final SHA `4b6d8bed07fa55f6ab7f4a2d304c24d8ba2ecbef` (initial `1adde48` + review fix round `4b6d8be`). External review (Claude Code Opus medium): round 1 `CHANGES REQUESTED` (nine new `any` in `lanes.test.ts`; lane-observation-error written after the after-snapshot; undocumented live-continuity limitation); delta review `CLEAN` — all three verified fixed, types confirmed sound by a standalone `tsc` probe, no assertions weakened. Orchestrator verification at `4b6d8be`: focused suites 294/294; deterministic aggregate 2071/2071 (first aggregate run had one failure matching the known pane-wake B2 parallel-load flake; rerun alone 18/18, saved rerun clean); strict typecheck 0 diagnostics (baseline); `git diff --check` clean. Unverified: `runtime`/`live` suites (outside the P0 gate).

**Follow-ups (out of this ticket's scope):** (1) non-reviewer loop members do not call `observationError()` at completion, so continuity marking there is indirect — consider having every loop member check and mark continuity at completion (ticket-13 machinery); (2) `assessRiskLane` consults only the current attempt's error file — safe while loop members are always exclusive, but earlier-attempt errors would need carrying forward if shared mode ever applies; (3) test-typing nits in `lanes.test.ts` (tests are outside the production typecheck gate): `TS18048` possibly-undefined `req1`/`req2` in the older closed-lane intervention test, and `TS7006` implicit `any` on `.then(prompt => ...)` callbacks added by `1adde48`.
