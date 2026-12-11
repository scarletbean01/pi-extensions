# 05: Recover an interrupted fallback without replay

**What to build:** After an interruption during escalation, let the operator recover a known, unclaimed Handoff to the already bound fallback without starting another Agent. If the original builder or fallback may still act, keep ownership fenced and make the uncertainty visible. See the [follow-on spec](../spec-follow-ons.md).

**Blocked by:** [04 — Run one planned fallback to a Verdict](04-run-one-planned-fallback-to-a-verdict.md).

**Status:** done (commits `2f4430c`, `8acb1ed`; final Claude Code Opus medium review: CLEAN on Standards and Spec)

- [x] With a valid, demonstrably unclaimed Handoff and a verified live fallback destination, recovery redelivers the same offer. Only the destination's matching claim admits work. Recovery neither creates a new Agent nor charges the pass again.
- [x] After claim, even with an acknowledgement lost or no result recorded, recovery does not replay the Attempt. Verify that interrupted startup with uncertain execution, an unprovable old-writer stop, and contradictory admission evidence fail closed as `needs_attention` instead of creating a writer or releasing contested ownership.
- [x] Exercise interrupt and recovery cases through the existing scripted Handoff, ownership, and report fixtures. An overlapping writer stays blocked through a successful handover and through unresolved ownership. Status and reports distinguish pending admission, claimed work, known failure, and uncertainty without dropping history.
- [x] Retry and repeated inspection do not create a second launch, Handoff claim, or attempt charge. Cancellation still fences any unadmitted work, including during recovery.

Verification on `8acb1ed`: deterministic suite 2,010/2,010; strict typecheck against Pi 1.8.0 reported the same eight diagnostics as the pinned base, with no new diagnostics. The late-round review probes also covered recovery over Coms and pane fallback followed by a valid claim.

Non-blocking review follow-ups: align the local `interruptedReason` names with the broader uncertainty check and use the shared Attempt key formatter at the remaining pre-existing fallback call sites.
