# 02: `code-droid-fast` with protected tests and the acceptance auditor

**What to build:** An operator can publish `code-droid-fast`, a zero-token-verification code blueprint in which a `test-author` writes the specification tests, an `implementer` writes only source, a command decision sends failing code back to the implementer, and a read-only `acceptance-auditor` closes the run by reporting which acceptance criteria are covered. Under blocking **Write scope** the implementer cannot weaken the tests it is judged by. See the Loop topology, Protected tests and audit, and Write scope decisions in the [P1 spec](../../factory-alignment/spec-p1.md).

**Blocked by:** 01.

**Status:** ready-for-agent

- [ ] `code-droid-fast` is in the bundled catalog and publishes through the mechanism from ticket 01: a read-only `scout` (`fast`), a `test-author` (`build`) authorized to write only test paths and sitting upstream of the **Loop body**, an `implementer` (`build`) authorized to write only source paths, a command decision node that routes a failing check back to the implementer, and the `acceptance-auditor` (`reason`) as a terminal sink. It publishes with blocking **Write scope** and ships no **Risk lane** globs.
- [ ] For bug-fix regression tests, a pre-build command check runs the new test against the unfixed source. It admits the implementer only on the expected behavioral failure; an already-passing test, setup error, or unrecognized failure blocks admission. The post-build command gate requires that same protected test to pass. No separate digest lock or schema change.
- [ ] An `implementer` edit under a test path fails the **Attempt** mechanically; the implementer cannot weaken the specification tests.
- [ ] A failing post-build command check sends the implementer back with zero LLM tokens spent on verification.
- [ ] A defective test is not repairable by any loop member: it either blocks admission at the pre-build check or, if first discovered inside the loop, can exhaust revisions and settle `needs_attention`. The graph has no re-entry edge back to the `test-author`, and **Loop bodies** stay disjoint with no engine or `GRAPH-SPEC.md` rule change.
- [ ] The `acceptance-auditor` is read-only with no decision, and reads the task input, the diff and the executed tests. Its result reports `covered_criteria`, `uncovered_criteria` and `tautological_or_weak_tests`. Gaps appear in its result and the run report and are never auto-approved; a hard gate exists only through an operator-added optional human **Direction request** step.
- [ ] The `test-author` and `acceptance-auditor` definitions are written for reuse by ticket 03 (one definition each, not copies).
- [ ] No ambient skills, zero added dispatcher schema bytes, and no SQLite or manifest version bump.
- [ ] Tests, using deterministic stand-in agents (no real models): the template dry-runs and validates; its frozen draft has blocking **Write scope**; an implementer edit under `test/**` fails mechanically; the expected regression failure admits the builder and the same test passes after the fix; an already-green test and a setup error block the builder; a failing post-build check routes back without LLM involvement; a defective test discovered inside the loop exhausts it to `needs_attention` and is not rewritten; the auditor result shape is validated and gaps are not auto-approved.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.
