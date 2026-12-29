# 03: Verify parallel ladders in Factory-managed Runs

**What to build:** Make the parallel Model ladder behavior available under the same effective observation policy inside a Factory-managed Run. An authorized manager can drive a replacement in one review loop while an independent loop is executing. Factory checkout reservations, bound Write scope policy, and settlement remain intact. Reuse the Direct Run policy rather than creating a separate managed path. See the [parent spec](../spec.md).

**Blocked by:** 02 — Keep parallel review loops independent through escalation (which depends on 01).

**Status:** ready-for-agent

- [ ] In the managed-run fixture with effective `warning_only` and no active Risk lanes, hold one branch of a review-loop graph active while the authorized manager starts a higher-rung replacement in the other branch. Show the replacement begins before the sibling exits, its review judges the right Attempt, and downstream admission uses settled branch outcomes.
- [ ] A stopped predecessor is required before replacement. Manager loss before replacement leaves work safely waiting; verified resume or takeover advances the exact released Run without duplicating an Attempt or substituting a different definition version.
- [ ] A second Factory Run cannot reserve that same physical checkout while the first holds it. A resolved blocking policy still serializes disjoint Nodes, whether blocking is bound in the version or applied by live policy strengthening. No changes to Factory blueprint defaults or reservations. The bundled templates use blocking mode, so their Nodes intentionally stay serialized.
- [ ] When a ladder Agent may still act, show the managed Run retains its capacity and refuses unsafe settlement. An unfenced writer blocks every new Attempt on the checkout, including a sibling branch's next rung or reviewer, without cancelling a previously admitted sibling solely for fencing failure; verified recovery permits admission and normal capacity release after the Run settles.
- [ ] Document Factory parity and the distinction between concurrent Nodes within one Run and checkout reservations between Runs. State that runs from the bundled templates do not gain parallelism because they use blocking mode. Change ADR 0022's status from "accepted design, not yet implemented" to accepted. Run the managed lifecycle, Direct ladder, review-loop, Write scope, and Risk-lane regression checks together and record the results. The acceptance fixture does not require live model endpoints.
