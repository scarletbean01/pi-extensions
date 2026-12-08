# Decide review-loop topology and protected-test structure for factory blueprints

Type: grilling
Status: open
Blocked by: 04

## Question

Once mechanical **Write scope** rules settle in [Define mechanical write-scope enforcement and shared-checkout writer attribution](04-define-mechanical-write-scope-and-writer-attribution.md), [`bootstrap/decisions.ts`](../../../bootstrap/decisions.ts) and [`GRAPH-SPEC.md`](../../../GRAPH-SPEC.md) enforce disjoint **Loop bodies**: two **Decision nodes** cannot share the same `on_reject` target, and a non-decision **Command node** that exits non-zero settles `failed` (`dead` outbound edges) rather than routing a revision. As a result, a **Factory blueprint** today must choose between a zero-token command decision loop (`implementer -> verify-cmd`) and an LLM review decision loop (`implementer [with bootstrap_verify required_checks] -> reviewer`), rather than gating an expensive LLM reviewer behind a zero-token command decision loop targeting the same `implementer`.

Decide:

1. Should **Factory blueprints** stay strictly within the existing disjoint-loop invariant (shipping separate fast command-loop and verified LLM-review blueprints, or sequential disjoint loops), or should [`GRAPH-SPEC.md`](../../../GRAPH-SPEC.md) and [`bootstrap/decisions.ts`](../../../bootstrap/decisions.ts) add an ADR-backed allowance for **strictly concentric shared-target loops** (`implementer -> command-decision -> agent-decision`, both targeting `implementer` under `max_total_attempts`) so compile/test failures never wake the LLM reviewer?
2. How should protected specification tests (`test-author` owning `test/**` vs. `implementer` owning `src/**` under enforced **Write scope**), scratchpad mutation-probe review, and the read-only `acceptance-auditor` **Node** (reporting uncovered brief acceptance criteria back to the intent author without self-approving) be structured across starter **Factory blueprints**?
3. How should `/factory publish` discover and materialize a **Factory blueprint** (and companion starter **Personas** / `modelAliases` tiers) with zero `factories.sqlite` schema changes and zero added bytes to the 8 dispatcher LLM tool schemas?
