# Decide review-loop topology and protected-test structure for factory blueprints

Type: grilling
Status: closed
Assignee: scarlet_bean
Blocked by: 04

## Question

Once mechanical **Write scope** rules settle in [Define mechanical write-scope enforcement and shared-checkout writer attribution](04-define-mechanical-write-scope-and-writer-attribution.md), [`bootstrap/decisions.ts`](../../../bootstrap/decisions.ts) and [`GRAPH-SPEC.md`](../../../GRAPH-SPEC.md) enforce disjoint **Loop bodies**: two **Decision nodes** cannot share the same `on_reject` target, and a non-decision **Command node** that exits non-zero settles `failed` (`dead` outbound edges) rather than routing a revision. As a result, a **Factory blueprint** today must choose between a zero-token command decision loop (`implementer -> verify-cmd`) and an LLM review decision loop (`implementer [with bootstrap_verify required_checks] -> reviewer`), rather than gating an expensive LLM reviewer behind a zero-token command decision loop targeting the same `implementer`.

Decide:

1. Should **Factory blueprints** stay strictly within the existing disjoint-loop invariant (shipping separate fast command-loop and verified LLM-review blueprints, or sequential disjoint loops), or should [`GRAPH-SPEC.md`](../../../GRAPH-SPEC.md) and [`bootstrap/decisions.ts`](../../../bootstrap/decisions.ts) add an ADR-backed allowance for **strictly concentric shared-target loops** (`implementer -> command-decision -> agent-decision`, both targeting `implementer` under `max_total_attempts`) so compile/test failures never wake the LLM reviewer?
2. How should protected specification tests (`test-author` owning `test/**` vs. `implementer` owning `src/**` under enforced **Write scope**), scratchpad mutation-probe review, and the read-only `acceptance-auditor` **Node** (reporting uncovered brief acceptance criteria back to the intent author without self-approving) be structured across starter **Factory blueprints**?
3. How should `/factory publish` discover and materialize a **Factory blueprint** (and companion starter **Personas** / `modelAliases` tiers) with zero `factories.sqlite` schema changes and zero added bytes to the 8 dispatcher LLM tool schemas?

## Resolution

The operator confirmed both decision rounds. This closes the design decision only; no runtime behavior, schema, or template exists yet.

### Loop topology

- Keep the disjoint-loop invariant ([`GRAPH-SPEC.md`](../../../GRAPH-SPEC.md) rule 5, [`bootstrap/decisions.ts`](../../../bootstrap/decisions.ts)). No ADR and no engine change in P1.
- `code-droid-verified` gates its LLM `reviewer` with `implementer [bootstrap_verify required_checks] -> reviewer`, so the reviewer only sees code that already passed the checks. `code-droid-fast` is the separate zero-token variant (`implementer -> verify-cmd` command decision).
- Strictly concentric shared-target loops (`implementer -> command-decision -> agent-decision`) stay a recorded, deferred option. Revisit with its own ADR and spec only when a real blueprint cannot be expressed without it; it would touch the one-loop-per-node rule, loop-long ownership, revision budgeting, finalization, and the loop badge.

### Protected tests and audit

- `test-author` (`write_paths`: `test/**`, `**/*.test.*`) sits upstream and outside the loop body; `implementer` writes `src/**` only, so under blocking **Write scope** it cannot weaken the specification tests.
- A defective test is not repairable by any loop member. The loop exhausts its revisions and settles `needs_attention`; that is the intended human gate. No test-author re-entry edge.
- `acceptance-auditor` (`reason`, read-only) is a terminal sink with no decision. It reports `covered_criteria`, `uncovered_criteria`, and `tautological_or_weak_tests` from the task input, the diff, and executed tests; gaps appear in its result and `bootstrap_report` and are never auto-approved. A hard gate comes only from an optional `bootstrap_request_direction` human step.
- The scratchpad mutation probe exists only on `mutation-probe-reviewer` in `review-droid`'s parallel fan-out (`bash` limited to a scratch copy), never inside the code-droid loops. Its safety rests on the snapshot check of the real checkout plus a persona instruction; no new sandbox (P4, out of scope).

### Blueprint catalog and publishing

- Exactly three starter blueprints in P1: `review-droid`, `code-droid-fast`, `code-droid-verified`.
- `/factory publish --template <name>` pre-fills the existing editor from bundled reference JSON in the extension repo, with persona bodies embedded in the template. The existing validation and human confirmation remain the only commit path. Zero `factories.sqlite` or manifest changes, zero added dispatcher schema bytes, no ambient skills ([ADR 0008](../../../docs/adr/0008-no-ambient-skills-by-default.md)).
- All three templates publish with blocking **Write scope**; operator policy may only strengthen it. Read-only nodes have empty `write_paths`, so any write fails them. Overriding to warning-only removes the protected-test guarantee, and the guide says so.
- Templates reference only the aliases `fast`, `build`, and `reason`. A missing alias fails publication with a message naming it; there is no fallback to the session model. [`docs/factory-guide.md`](../../../docs/factory-guide.md) documents the three roles with an example `modelAliases` block.
- `review-synthesizer` uses `join_policy: "all_success"`: a failed reviewer blocks it with a named cause, and its structured result (summary, risk class, inline findings, uncovered gaps) is advisory with no verdict.
- Templates ship no **Risk lane** globs; projects configure lanes in `.pi/bootstrap.json`. The guide notes that `code-droid-verified`'s `reviewer` is where lane approval depth applies.

### What the P1 spec must test

A deterministic test runs each template through the launch planner as a dry run and asserts it validates, and asserts the dispatcher tool schemas gain zero bytes against the `24,882`-character ceiling. Show that each template's frozen draft has blocking **Write scope**, that publishing fails naming a missing model alias, that an `implementer` edit under `test/**` fails mechanically, that a failing check never wakes the `reviewer`, and that a defective test exhausts the loop to `needs_attention` rather than being rewritten.
