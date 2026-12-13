# 16: P0 acceptance and docs sweep

**What to build:** P0 is verified end to end and its documentation is truthful. See the Testing Decisions in the [P0 spec](../../factory-alignment/spec-p0.md).

**Blocked by:** 03, 05, 07, 11, 12, 14, 15.

**Status:** done

- [x] `all` (including `typecheck`) is green in strict mode; the dispatcher tool surface is unchanged (8 tools, serialized schema within the existing ceiling) and no SQLite `v13` or manifest `v9` bump occurred.
- [x] The spec's Write scope scenarios pass together: legitimate and out-of-scope change, omitted scopes, required artifact outside scope, rename across the boundary, warning-only and incomplete evidence, surviving writer, disjoint-branch and Direct-versus-factory exclusion, unrelated checkout continuing, parked revision isolation, violation creating no handoff or revision while an expected test rejection still does, and a queued input using its bound version.
- [x] Docs sweep: `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md`, `GRAPH-SPEC.md` and the roadmap are checked for stale claims and corrected.
- [x] The orchestrator skill guides outside the repository (not in git) are updated for the new suite, snapshot and Write scope behavior.
- [x] The map's remaining open items are reviewed and the map is updated to record that P0 is built.

**Evidence:** Landed on `main` via `p0-t16`; commits `eb1e067` (acceptance + docs sweep), `c114175` (internal-review doc clarifications), `0bcc52f` (advisory qualification). Builder report `t16-report.md` (+ fix rounds in `t16-fix-report.md`); external Opus reviews `review-t16.md` (CHANGES REQUESTED: B1 routed orchestrator sub-guides stale, S1 schema v11, N1 advisory wording), `review-t16-delta.md` (B1/S1/N1 fixed; NS1 trust-boundary caveat dropped), `review-t16-delta-r2.md` (CLEAN). Internal bootstrap review: 3 doc blockers fixed, approved `c114175`.
- Checkbox 1: `all --strict` green on the supported Pi 1.8.0 / TypeScript 5.9.3 install — deterministic 2071/2071, typecheck 0 diagnostics, runtime 64/64, zero skips (builder and reviewer both, reviewer via `taskset -c 0-5`). Tool surface: 8 tools, 24,591 serialized chars, 291 under the 24,882 ceiling (`bootstrap/tools.test.ts:92-103`); docs figure corrected from the stale 24,582. No SQLite v13 / manifest v9 bump (`session-store.ts:32-34`, `storage.ts`). Caveat: system Pi 1.10.0 fails one runtime exact-prompt fixture (adds a `<model>` prompt block); 1.10.x equivalence unverified — follow-up.
- Checkbox 2: combined 9-suite run 387/387, zero skips, one run; reviewer spot-checked the violation-routing, parked-revision, bound-version and rename scenario rows against the tests.
- Checkbox 3: all five tracked docs swept and corrected; no stale claims remain (reviewer greps + internal-review blocker fixes).
- Checkbox 4: standalone `~/.agents/skills/{bootstrap,orchestrator,factory}/SKILL.md` AND the routed `orchestrator/{bootstrap,factory}/GUIDE.md` updated in place (uncommitted); NS1 restored the forgeable-`.pi/agent-sessions` trust-boundary caveat in both factory copies.
- Checkbox 5: `map.md` records P0 as built; conditional Risk-lane skipping deferred with lazy launch.
- Orchestrator verification at `0bcc52f`: strict typecheck 0 diagnostics (baseline); deterministic 2070/2071 with the one failure the known pane-wake B2 flake, rerun alone 1/1 (builder and reviewer both got 2071/2071 with `taskset -c 0-5`); `git diff --check` clean.

**Follow-ups:** Pi 1.10.x support (exact-prompt fixture + typecheck range); pane-wake B2 timing flake under unrestricted CPU affinity; deduplicate the standalone SKILL.md copies vs the orchestrator GUIDE.md sub-skills (NS1 was drift); cosmetic stray space at `bootstrap/README.md:638`; `spec-p0.md` header still says "Status: ready-for-agent".
