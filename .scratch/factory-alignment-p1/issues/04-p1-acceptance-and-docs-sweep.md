# 04: P1 acceptance and documentation sweep

**What to build:** P1 is verified as a whole and its documentation tells the truth. Every bundled blueprint validates together, the dispatcher budget is unchanged, and the operator guide explains the three model-alias roles, the Write scope posture, and the deferred concentric-loop option. See the Cross-cutting and Testing decisions in the [P1 spec](../../factory-alignment/spec-p1.md).

**Blocked by:** 01, 02, 03.

**Status:** ready-for-agent

- [ ] One suite-level check runs all three bundled templates through the launch planner as dry runs, asserts each validates and carries blocking **Write scope**, and asserts the serialized dispatcher tool schemas gain zero bytes against the existing ceiling.
- [ ] `docs/factory-guide.md` documents `/factory publish --template`, the three blueprints, and the three alias roles (`fast` for scouting and structural indexing, `build` for implementation and test authoring, `reason` for planning, review and auditing) with an example `modelAliases` block, and says a missing alias fails publication.
- [ ] The guide states that all three blueprints publish with blocking **Write scope**, that operator policy may only strengthen it, and that overriding to warning-only removes the protected-test guarantee.
- [ ] The guide says where **Risk lane** approval depth applies (the `reviewer` in `code-droid-verified`), that templates ship no lane globs, that the mutation probe is detection against a scratch copy and not a sandbox, and that audit gaps are advisory unless the operator adds a human **Direction request** step.
- [ ] `GRAPH-SPEC.md` and the guide record the deferred strictly-concentric shared-target loop option: when it would be revisited and what it would touch (one-loop-per-node, loop-long ownership, revision budgeting, finalization, loop badge).
- [ ] `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` are checked for stale claims about templates, persona delivery, loop topology and Write scope, and the orchestrator skill guides outside the repository are updated.
- [ ] No SQLite or manifest version bump is present anywhere in P1, and the P1 spec's checklist of decisions is walked and each is traced to a passing test or a documented statement.
