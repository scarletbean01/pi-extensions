# 05: Recover an interrupted fallback without replay

**What to build:** After an interruption during escalation, let the operator recover a known, unclaimed Handoff to the already bound fallback without starting another Agent. If the original builder or fallback may still act, keep ownership fenced and make the uncertainty visible. See the [follow-on spec](../spec-follow-ons.md).

**Blocked by:** [04 — Run one planned fallback to a Verdict](04-run-one-planned-fallback-to-a-verdict.md).

**Status:** ready-for-agent

- [ ] With a valid, demonstrably unclaimed Handoff and a verified live fallback destination, recovery redelivers the same offer. Only the destination's matching claim admits work. Recovery neither creates a new Agent nor charges the pass again.
- [ ] After claim, even with an acknowledgement lost or no result recorded, recovery does not replay the Attempt. Verify that interrupted startup with uncertain execution, an unprovable old-writer stop, and contradictory admission evidence fail closed as `needs_attention` instead of creating a writer or releasing contested ownership.
- [ ] Exercise interrupt and recovery cases through the existing scripted Handoff, ownership, and report fixtures. An overlapping writer stays blocked through a successful handover and through unresolved ownership. Status and reports distinguish pending admission, claimed work, known failure, and uncertainty without dropping history.
- [ ] Retry and repeated inspection do not create a second launch, Handoff claim, or attempt charge. Cancellation still fences any unadmitted work, including during recovery.
