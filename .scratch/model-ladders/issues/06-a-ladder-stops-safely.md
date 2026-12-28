# 06: A ladder stops safely

**What to build:** Cancelling, closing Pi or losing an agent mid-climb never leaves two agents working as the same node, and never loses the run without explanation. See the spec's *Starting the next agent* and ADR 0020.

**Spec:** [spec.md](../spec.md). User stories: 25, 27–29, 45–48.

**Blocked by:** [05: A node climbs its ladder after its own failures](05-a-node-climbs-its-ladder-after-its-own-failures.md)

**Status:** ready-for-agent

- [ ] Cancelling the run or node before, during or after a succession step prevents any further agent from starting, and never uses up a try.
- [ ] A **Write scope** violation in blocking mode ends the ladder as `needs_attention` instead of starting another agent. In warning-only mode the ladder is unaffected.
- [ ] If the previous agent can't be proven stopped, the ladder ends as `needs_attention` and write paths stay held.
- [ ] With the dispatcher closed, no agent starts. When it returns, the climb continues from the durable records without repeating or skipping an attempt.
- [ ] Tests interrupt the dispatcher at each succession step. Every case either continues safely or needs attention; none starts a second writer.
- [ ] Recovery can resend an unclaimed handoff to the current agent without using up a try, and refuses once it has been claimed.
- [ ] Cleanup closes the terminals of every agent the ladder started.
- [ ] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.

## Notes

- From ticket 05 review r2 (finding I): `bootstrap/recovery.ts:165` (`assessHandoff`) reads the source result by root instance key (`recordKey(manifest, source)`). After a rung-2 win, `recover` `inspect` reports `incompatible_plan` and suggests a new run (`N13`). Update `assessHandoff` (and any recovery sender/readiness checks) to use `resolveLadderNodeSpeaker` from `bootstrap/ladder-speaker.ts`.
- From ticket 05 review r3 (D1): A node cancel between two attempts is not recorded. In `bootstrap/repair-cleanup.ts`, the early exits for a saved result and for a `cancelled` disposition run before any cancel record is written, so `service.cancel` answers `already_completed` (after a failure) or `already_settled` (after a timeout) and the next status call commits a new agent (`T3failure`, `T3timeout`). An unfinished ladder must record the cancel first.
- From ticket 05 review r3 (D2): If committing the next agent keeps failing (for example, a damaged `<root>.ladder-specs.json`), status keeps saying "waiting for next agent" with no error (`T4`). Show the commit error from `advanceModelLadders` in status, and end as `needs_attention` when it cannot succeed.
- From ticket 05 review r3 (D3): A `partial` finalized by the dispatcher (`finalizeLadderNode` in `bootstrap/ladder-runner.ts`) writes the offer but sends no notification, so waiting dependents time out (`U1dispatcher`, `T7`). Wake the dependent when the dispatcher publishes an offer.
- From ticket 05 review r3 (D4): Steering cannot reach a later agent (`bootstrap/steering.ts:759`, `V1`) because it checks the root agent's readiness instead of the active ladder speaker. Resolve the current agent before checking and addressing a note (either here or in ticket 11).
- From ticket 05's approving review (non-blocking), follow-ups in `bootstrap/`:
  - N1: in a chain, a dead middle step is reported late while the first step is queued for a checkout, because `evaluateDependentWait` applies the checkout-wait check to the whole path. HEAD before ticket 05 had a rule against this (`worker.test.ts`, "a live root cannot excuse a dead middle node"), and that test now covers only the unused `hasLiveChainCheckoutWait`. Restore the rule or adopt the graph rule, and move the test.
  - N2: a chain dependent no longer gets a fresh limit after a live checkout wait ends.
  - N4: no test fails if the launch owner is always treated as alive, the chain predecessor map is removed, the limit is not counted from readiness, or an accepted handoff stops counting as start evidence. Add a dead-owner case in `fencing_original` and `launching`, and a three-step chain with a human wait on the first step.
  - N5: unused imports in `worker.ts` and `node-runner.ts`; `hasLiveChainCheckoutWait` and `workingChainPredecessor` have no production caller; the doc comment for `interruptedSuccessionReason` sits above `launchOwnerPath`; a `try` block in `succession.ts` is not indented.
  - N6: a stale `<root>.launch-owner.json` is left after a dispatcher crash, and the README's version 13 file list omits it.
