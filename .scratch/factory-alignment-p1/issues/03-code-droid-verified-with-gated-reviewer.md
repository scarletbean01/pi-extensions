# 03: `code-droid-verified` with a gated LLM reviewer

**What to build:** An operator can publish `code-droid-verified`, a code blueprint in which an LLM `reviewer` only ever sees code that has already passed its required checks. It adds a `planner` ahead of the shared `test-author`, and the implementer's required checks gate the reviewer's decision loop. See the Loop topology and Write scope decisions in the [P1 spec](../../factory-alignment/spec-p1.md).

**Blocked by:** 02.

**Status:** ready-for-agent

- [ ] `code-droid-verified` is in the bundled catalog: `scout` (`fast`), a `planner` (`reason`) that emits structured subgoals and an acceptance map and may use an optional human **Direction request** step before code edits begin, the shared `test-author`, an `implementer` (`build`) running with required checks (including the `typecheck` suite once P0 provides it), a `reviewer` (`reason`) decision loop that sends changes back to the implementer, and the shared `acceptance-auditor` sink. It reuses the `test-author` and `acceptance-auditor` definitions from ticket 02.
- [ ] A failing required check never wakes the `reviewer`: the reviewer is admitted only for code that passed its checks.
- [ ] It publishes with blocking **Write scope**; implementer edits under test paths fail mechanically, and a defective test exhausts the loop to `needs_attention` as in ticket 02.
- [ ] The template ships no **Risk lane** globs. The `reviewer` is the node where lane approval depth applies, and a closed lane still needs a recorded human approval at it.
- [ ] **Loop bodies** stay disjoint; strictly concentric shared-target loops are not introduced, and there is no engine or `GRAPH-SPEC.md` rule change.
- [ ] No ambient skills, zero added dispatcher schema bytes, and no SQLite or manifest version bump.
- [ ] Tests, using deterministic stand-in agents: the template dry-runs and validates; its frozen draft has blocking **Write scope**; a failing check never admits the `reviewer`; a passing check does; an expected reviewer rejection still routes a revision under the existing budget; a defective test exhausts to `needs_attention`.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.
