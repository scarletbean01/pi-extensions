# Run independent Model ladder branches in parallel

Status: ready-for-agent. Decisions and test seams confirmed. See [ADR 0022](../../docs/adr/0022-separate-ladder-ownership-from-checkout-observation.md), [ADR 0020](../../docs/adr/0020-climb-a-persona-model-ladder-before-persona-fallback.md), and the [glossary](../../GLOSSARY.md).

## Problem Statement

An operator can assign the same ladder-backed Persona to independent Nodes in a Run graph, but the Nodes serialize on a shared checkout even in `warning_only` mode with disjoint write paths. Ladder-backed Agents take exclusive Checkout observation from admission, and succession can preserve or re-create it between Attempts. This defeats graph fan-out even for read-only work. Choosing different Personas does not help, and choosing single-model Personas gives up Model escalation.

## Solution

In `warning_only`, when Risk lanes do not require exclusivity, let independent branches use shared Checkout observation for each active Attempt. Keep Write-path ownership across the Model ladder and, inside a review loop, until Finalization. Each Node still executes its own ladder sequentially. A replacement Agent in one branch can start after its predecessor is proven stopped while another branch is working. A Join still waits for its configured prerequisites to settle.

Use these rules within Direct and Software factory Runs. Preserve exclusive observation for blocking Write scope and active Risk lanes. When a writer may still be active and cannot be fenced, stop new participating admissions on that checkout and expose `needs_attention`; do not automatically cancel already-admitted work solely because of the fencing failure.

## User Stories

1. As a graph author, I want independent Nodes that reuse the same Persona to execute concurrently, so that I can fan out without duplicating Personas.
2. As a graph author, I want concurrent Nodes to retain their Model ladders, so that parallelism does not force me to choose one model per assignment.
3. As a graph author, I want disjoint declared writers to overlap in `warning_only`, so that parallelism applies to implementation work, not just scouting.
4. As a graph author, I want read-only ladder Nodes to overlap under the same policy, so that scouting does not unnecessarily hold up other work.
5. As a graph author, I want a failed branch to retry or escalate while its sibling is still executing, so that I get concurrency beyond initial admission.
6. As a dispatcher, I want each Node to have its own rung, Attempt history, and final outcome, so that one branch's failure cannot advance another branch's ladder.
7. As a dispatcher, I want a replacement to inherit its own Node's assignment, history, and checkout changes, so that it does not restart the Run or confuse sibling work with its own.
8. As a graph author, I want a Join to use settled branch outcomes under its existing dependency policy, so that an intermediate failed Attempt neither satisfies nor prematurely kills the Join.
9. As a graph author, I want overlapping declared writers to wait even between rungs, so that the replacement can continue work on paths still owned by its Node.
10. As a graph author, I want two independent review loops to run concurrently, so that a rejection and Model escalation in one loop do not pause the other loop.
11. As a reviewer, I want to judge the correct builder Attempt after a replacement, so that concurrent loops and late results do not confuse review pairing.
12. As a graph author, I want a safely parked loop member to end its shared observation window without releasing its Loop body's Write-path ownership, so that a disjoint branch can proceed while an overlapping one still waits.
13. As an operator, I want an idle branch waiting for safe succession to stop observing the checkout in `warning_only`, so that its idle time alone does not make an independent Attempt's evidence unknown.
14. As an operator, I want actual shared-observation overlap to show unknown attribution, so that disjoint declarations are not presented as proof of who changed the checkout.
15. As an operator, I want unknown Write scope attribution alone not to fail a `warning_only` Attempt, so that useful concurrent work can still complete under the configured policy.
16. As an operator using blocking Write scope, I want exclusive observation even for disjoint ladder branches, so that I do not trade attributable evidence for concurrency.
17. As an operator using Risk lanes, I want the existing cumulative observation window and approval requirements to remain intact, so that parking or replacing a builder does not weaken enforcement.
18. As a Factory operator, I want the same concurrency behavior inside a Factory-managed Run, so that changing how a Run is managed does not change how its independent Nodes can execute.
19. As a Factory operator, I want existing checkout reservations and bound Write scope policy to remain in force, so that another Factory Run cannot enter my checkout and blocking definitions are not silently weakened.
20. As an operator, I want `warning_only` to be sufficient without a new feature flag, so that I can use the behavior through the existing policy.
21. As an operator, I want proof that the old Agent stopped before its replacement starts, so that a single Node never has two Agents executing the assignment at once.
22. As an operator who cannot prove a writer stopped, I want `needs_attention` and retained Write-path ownership, so that the problem is visible and conflicting work is not admitted.
23. As an operator facing an uncertain writer, I want new participating work on the same physical checkout to wait, so that it is not admitted into an unresolved overlap.
24. As an operator with independent work already running, I want fencing failure by itself not to cancel that work, so that it can settle without claiming clean attribution for the overlap.
25. As an operator recovering a Run, I want new admission to be possible after verified settlement of the uncertain writer, so that the safety hold does not become a permanent checkout lock.
26. As a dispatcher, I want Run-wide Attempt budgets and failure policies to keep their existing meaning during parallel escalation, so that concurrency cannot overspend the cap or treat a retryable Attempt as a settled Node failure.
27. As an operator cancelling or cleaning up a Run, I want every rung Agent to remain accounted for, so that safe resources are released but a possibly live writer is not forgotten.
28. As a Factory operator, I want settlement to retain capacity while an Agent may still act, so that an idle manager or unclear Host state does not release the checkout early.
29. As a graph author, I want required checks to retain their existing verification and freshness rules, so that parallel execution does not substitute advisory Write scope evidence for a verification gate.

## Implementation Decisions

- **One observation policy for admission and succession.** Derive observation from the effective Write scope mode and active Risk lanes, not from the presence of a Model ladder or a replacement. Apply the same policy to first Attempts, same-rung retries, model changes, review-loop revisions and replacements, and planned Persona fallback where applicable. A normal shared-mode succession must not install, preserve, or promote a checkout-wide exclusive hold merely to reserve its next Agent.
- **Separate lifetimes.** Write-path ownership transfers without an admission gap when the Agent changes. Overlapping declared writers keep their existing order. A Loop body keeps ownership until Finalization. Shared Checkout observation spans an active Attempt's evidence window and ends once the Attempt has settled and the Agent is safely parked or proven stopped; idle time between Attempts is not itself observation overlap. Preserve existing exclusive continuity in blocking and Risk-lane cases, including the cumulative guard for Risk-lane Loop bodies.
- **Treat overlap as evidence loss, not a verdict.** Use existing shared observation semantics for Attempts whose windows overlap; even disjoint `write_paths` cannot establish attribution. Show `unknown` under existing Write scope reporting, without failing an Attempt solely for this in `warning_only`. Do not relax required checks, freshness, blocking Write scope, or Risk-lane decisions.
- **Fence uncertainty separately from normal progression.** Preserve proof of predecessor stop before replacement and existing recovery rules for claimed work. If a writer may survive and cannot be fenced, record `needs_attention`, retain ownership, and prevent new participating admission for that physical checkout until verified settlement. This applies even to otherwise-compatible shared admissions, across Run boundaries. An already-admitted peer need not be cancelled merely because fencing failed, but any observation that overlapped the uncertain writer must not be accepted as clean. Repeated inspection, recovery, cancellation, or cleanup must not create a replacement or release the safety hold without the required evidence.
- **Preserve graph and ladder contracts.** No change to Persona syntax, Rung accounting, assignment or review-history handoffs, review pairing, Persona fallback rules, dependency policies, or Run Attempt budgets. A Node that can still climb is not a final failure. Keep existing Join routing and failure-policy behavior, including on final outcomes. The dispatcher or authorized Factory manager still advances succession; no new scheduler is required.
- **Use effective policy in both run types.** The rules apply inside a Direct or Factory-managed Run. Preserve Factory authority, version binding, live policy strengthening, checkout reservations, and settlement checks. There is no new opt-in, no change to Factory blueprint defaults, and no downgrade of published blocking modes.
- **Document what operators can rely on.** Replace the documented blanket serialization of ladder Nodes with the mode-dependent rule, distinguish observation from ownership in operator guidance, and describe the checkout wait caused by unresolved writer uncertainty. Keep status and reports tied to actual Attempt, wait, and settlement evidence.

## Testing Decisions

Test externally observable admission, Attempt ordering, graph routing, Write scope evidence, and settlement through two existing seams. Use controlled worker/Host events or barriers to prove overlap and waiting, not total elapsed time or the presence of an internal lease field. No live model endpoints are needed for the acceptance cases.

1. **Direct Run graph through the Bootstrap service and worker fixture.** Fan out to two distinct Nodes using the same two-rung Persona with disjoint declared write paths. Prove both first Attempts enter the worker before either exits. End one Attempt unsuccessfully, prove its Agent stopped, and prove the next-rung Agent enters while the sibling is still active. Verify both branches' own histories and the Join's single admission only after both branches settle successfully. Check that overlapping Write scope evidence is `unknown` without failing the warning-only work. Also cover read-only Nodes and a non-overlapping Attempt that is not made unknown just because another branch is safely parked or between Attempts.
2. **Review-loop case at the same Direct Run seam.** Run disjoint builder/reviewer loops; drive a rejection and replacement in one while the other is active. Check that each review judges its own builder Attempt. Verify a writer with overlapping declarations cannot enter during a rung transition or while its conflicting Loop body is parked, but can enter after Finalization. Keep the downstream Join gated on settled loop outcomes.
3. **Policy and fencing controls at the same Direct Run seam.** Show that a disjoint peer cannot overlap a blocking or Risk-lane observation, including through a ladder transition, and that existing blocking violations and lane approvals are still enforced. In a separate shared-mode scenario, force unproven predecessor stop after a sibling is admitted; verify no replacement, `needs_attention`, retained ownership, and no admission of a new otherwise-compatible participant on the same checkout. Verify that the sibling is not cancelled solely for uncertainty, reports unknown attribution for the overlap, and that verified recovery or cleanup clears the admission hold. Exercise cancellation between Attempts without spending another try or clearing an uncertain writer.
4. **Factory managed-run fixture.** Prove intra-run overlap across a rung change under manager authority in `warning_only`; verify the manager cannot release capacity while an Agent may still act. Confirm the same-checkout reservation still excludes a second Factory Run and a resolved blocking Factory policy still serializes disjoint branches. Use existing Factory settlement and recovery tests as guards against different behavior after resumption.

Prior art: [Direct ladder lifecycle](../../bootstrap/model-ladder-run.test.ts), [review pairing and Risk-lane ladder coverage](../../bootstrap/model-ladder-review-loop.test.ts), [uncertain succession and cancellation](../../bootstrap/model-ladder-safety.test.ts), [shared observation and blocking controls](../../bootstrap/write-scope.test.ts), and [manager-driven Factory ladder lifecycle](../../bootstrap/factory-model-ladder.test.ts).

## Out of Scope

- Racing rungs or executing more than one Agent for the same Node at once.
- Parallel participating observation on one checkout under blocking Write scope or active Risk lanes; path-local enforcement, stronger attribution, and filesystem sandboxing.
- Creating or merging worktrees, changing Run topology or the Persona declaration format, or changing the Factory rule for checkout reservations.
- Changing non-participating processes, adding a new admission flag, downgrading Factory blueprint defaults, or redesigning existing verification, review, and Attempt budgets.
- Adding full ladder execution to widget subagents or changing which external harnesses support ladders.

## Further Notes

The acceptance test must keep one branch alive until the other branch's replacement has entered execution. Proving only that both roots start would miss an exclusive hold introduced at succession. The current ladder-only exclusivity assertions are prior behavior, not the desired contract: preserve exclusive-hold assertions for strict policies and uncertain writers, and preserve Write-path ownership assertions in both shared and exclusive modes.
