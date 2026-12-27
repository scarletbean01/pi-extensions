# Escalate a bounded review loop and diagnose stalls without routing on them

Status: ready-for-agent. The first [structured-review spec](spec.md) and its [Luna-high pilot](issues/03-pilot-structured-review-with-luna-high.md) come first. This spec defines opt-in escalation for Direct runs. The diagnostic track is gated on pilot and replay evidence; `ready-for-agent` does not authorize picking a detection rule before that evidence exists. Decisions come from [ideas.md](ideas.md), use the [glossary](../../GLOSSARY.md), and follow [ADR 0013](../../docs/adr/0013-bind-structured-review-to-the-plan.md) and [ADR 0020](../../docs/adr/0020-climb-a-persona-model-ladder-before-persona-fallback.md).

## Problem Statement

As a Bootstrap operator, I want a scoped assignment to get one more chance with a different builder when the ordinary review loop runs out of revisions, without resubmitting my brief, losing partial fixes, or letting two Agents write at once. I also want to see when the loop may be stalled. A blocker that appears in two reviews can be a sign of trouble, but it can also mean a failing check went from 12 failures to one. Treating both cases as reason to stop or escalate would interrupt useful work.

## Solution

Let a planner opt one structured-review loop in a Direct run into a single fallback pass. When a valid rejection reaches the ordinary revision limit, start the planned fallback Agent for the same builder Node. It inherits the original assignment, current checkout, and saved review history. The same reviewer judges the result in a new Attempt. Protect the attempt capacity and ownership needed to finish that pass. Separately, use the structured-review pilot and replayable histories to establish a report-only diagnostic that can explain suspected stalls without affecting execution.

## User Stories

1. As a planner, I want to opt in for one two-Agent Loop body, so that existing loops remain unchanged and other ordinary loops can still run in the same graph.
2. As a planner, I want dry-run to reject unsupported loops, missing structured review, and an unresolved fallback Persona, so that configuration errors surface before release.
3. As a planner, I want the fallback Persona and its resolved model, Thinking level, and tool policy bound to the Run, so that a later settings edit cannot select a different builder.
4. As a planner, I want the entire fallback pass to fit the shared attempt cap, so that the fallback builder cannot start with no capacity left to review it.
5. As a planner, I want a cap that makes escalation unreachable to be rejected before launch, so that I do not configure a fallback that can never run.
6. As an operator of a Run with other loops, I want the fallback's reserved capacity protected while it is reachable and returned when it is no longer needed, so that ordinary loops can use the rest of the budget without consuming the fallback.
7. As an operator, I want the fallback to start only on a valid structured rejection at the ordinary revision limit, so that a failure, invalid review, cancellation, suspected stall, or shared-budget exhaustion does not get disguised as a request for a stronger builder.
8. As an operator, I want the fallback started only when needed, so that an ordinary approval does not launch another Agent.
9. As a fallback builder, I want the original assignment, current checkout, and saved findings, so that I can inspect and build on partial fixes without reconstructing them from a transcript.
10. As a reviewer, I want a new review Attempt with the same criteria, so that the fallback work is held to the same standard and cannot reuse an earlier human approval.
11. As an operator, I want the original builder unable to act before the fallback is admitted, so that two Agent instances cannot write under the same Node.
12. As the owner of an unrelated writer, I want overlapping paths to remain owned by the loop through the change of builder, so that my work cannot slip in between its two phases.
13. As a downstream recipient, I want to wait for the final loop result, so that I cannot start from a parked result or from the rejection that triggered escalation.
14. As an operator recovering a Run, I want a known, unclaimed Handoff to be redeliverable without starting another Agent or replaying claimed work, so that interruption does not duplicate changes.
15. As an operator, I want uncertain startup to surface as `needs_attention`, so that I can investigate instead of discovering that a second writer was started.
16. As an operator, I want a fallback rejection to apply `on_exhausted`, so that one fallback pass does not lead to another loop or a new submission.
17. As an operator, I want status and reports to distinguish the Verdict, fallback phase, and Run outcome, so that I can tell who actually ran and whether the work is finished or uncertain.
18. As an operator, I want reservations kept separate from Attempts that started, so that reports do not claim an Agent did work it never began.
19. As a Factory operator, I want publication to reject this option until Factory support exists, so that a published definition cannot promise escalation it cannot honor.
20. As an operator looking at a suspected stall, I want the underlying evidence shown, so that I can distinguish the same unresolved blocker with real progress from a loop making no progress.
21. As an operator, I want the diagnostic to leave budgets, routing, and ownership alone, so that a false positive cannot change the Run.
22. As a maintainer, I want the pilot and contrasting replay histories before a detection rule is chosen, so that we do not mistake repeated wording for a reliable signal.

## Implementation Decisions

### Opt-in and plan binding

- Support at most one escalating Loop body per Direct run. That Loop body must contain exactly two Agent Nodes: the builder at the feedback target and the reviewer. The reviewer must opt in to structured review. Reject Command nodes, intervening nodes, and any topology the existing loop planner disallows. Other nodes and ordinary review loops elsewhere in the graph remain supported under existing rules.
- Declare the fallback at plan time. Validate its Persona, model, Thinking level, and tool policy with existing planning rules; bind the resolved fallback at launch and honor that binding on recovery. Recheck live prerequisites as applicable without substituting another model or Persona. The fallback is not an initial Agent; launch it only if escalation is due. Legacy Direct runs and Command decisions do not acquire fallback behavior. Factory publication rejects the escalation option and existing Factory defaults do not change.

### Trigger and budget

- Escalate only after a valid successful review Attempt records a rejection under the bound structured-review policy and reaches `loop_limit`. A valid human-bound rejection with a Blocker finding also qualifies wherever such a binding is supported. Do not add another human confirmation just to begin the fallback. `run_budget`, invalid completion, failure, cancellation, and diagnostic output never trigger it.
- Protect two attempts (one build and one review) inside `max_total_attempts`. The built-in default includes the fallback pass, subject to existing ceilings. Reject a resolved cap that cannot cover all initial Attempts, the escalating loop's full ordinary revision allowance, and its fallback pass, assuming no other loop uses revisions. For a Run consisting only of builder and reviewer with three ordinary revisions, that is `2 + 6 + 2 = 10`. Other loops may consume the unreserved capacity at runtime; if a required ordinary revision cannot fit before the loop reaches `loop_limit`, ordinary `run_budget` behavior applies.
- Other work cannot borrow protected capacity while escalation remains possible. Return it to the shared budget once escalation is durably ruled out, such as by ordinary approval. Once escalation commits, charge the entire pass once even if only one or neither of its Attempts ultimately starts. Recovery must not allocate it again. Report reservations separately from actual Attempts.

### Admission, ownership, and finalization

- One committed escalation starts a fresh Agent with a distinct identity and Attempt for the same builder Node, not a new graph branch, a model change in the original session, or a new Factory input. Keep the Node's dependencies, assignment and write scope. Carry forward the current checkout without automatic rollback, and make the saved structured findings and review history available through the existing Handoff and input-reading paths. The fallback inspects the checkout before editing and verifies its result. Prior output, checks, and review history are not substitutes for applicable current verification.
- Keep write ownership with the loop throughout the transition. Prove the original builder can no longer act before admitting the fallback. A durable transition records the authority for this pass; a wake-up or host observation alone never admits work. Recovery may redeliver the same demonstrably unclaimed Handoff. Never replay a claimed Attempt. Uncertain startup or inability to prove the old writer can no longer act must not start a second writer or free contested ownership as if nothing happened. Surface uncertainty as `needs_attention`; show a known failure to start explicitly. Existing cancellation fences apply.
- After the fallback builder, run exactly one new Attempt of the same reviewer. Preserve the existing verification and Risk lane rules, including fresh human approval when required; a previous Routing choice cannot bind the new Attempt. Approval follows the normal forward route. A valid rejection of the fallback applies the existing `on_exhausted` outcome. Other failures and unresolved Attempts keep their existing behavior. No second fallback, and no automatic new submission. External dependents wait through escalation and use finalized results under existing dependency rules.
- Show escalation in status and reports, separately from the Verdict and Run outcome. Show the trigger, fallback Agent identity when known, and whether it was admitted, completed, failed, or left uncertain. Preserve prior Attempt history and distinguish started Attempts from committed capacity. The rejection that triggers fallback remains a rejection but is not terminal exhaustion.

### Evidence-gated stall diagnostics

- Review the structured-review pilot and collect replayable histories of both a genuine stall and measurable progress under a recurring blocker. Agree on what identifies a recurring blocker and what evidence distinguishes a stall from partial progress before implementing the rule. If the pilot or replays do not support that choice, record the gap and stop at evidence gathering. Do not assume stable finding IDs or fingerprinting free text is the answer.
- The first detector is report-only. Show a suspected stall and the evidence behind it. Identical wording or repeating or shrinking sets of blockers are not sufficient on their own. A return to an earlier repository state is a candidate to investigate, not an agreed trigger. The diagnostic neither stops nor delays execution, changes a Verdict, routes work, reserves an attempt, nor triggers fallback.

## Testing Decisions

Assert observable behavior rather than internal flags, record layout, or exact prompt text. Use scripted results for deterministic lifecycle tests; pilot observations provide diagnostic evidence, not a benchmark or a substitute for scripted coverage.

1. **Direct-run dry-run and Factory publication.** Extend the existing planner/topology and Factory definition fixtures. Accept one eligible opt-in loop alongside unrelated work and reject unsupported topology, missing structured review, a second escalation policy, unresolved fallback settings, and an unreachable cap. Exercise the 10-attempt minimum example, the default and existing ceiling rules, and Factory refusal without publishing a definition. Include a no-opt-in regression.
2. **Scripted review-loop and recovery.** Use the existing graph-loop, ownership, status/report, and Handoff recovery fixtures. Exercise the following through admissions, Handoffs, outcomes, and reported evidence:
   - Ordinary approval starts no fallback and frees unused protected capacity. A valid rejection at `loop_limit` starts one fallback Agent under the original Node; run-budget depletion, an invalid completion, cancellation, and an ordinary attempt failure do not. Verify an unrelated loop cannot consume protected capacity and can use it once released.
   - The fallback sees prior fixes, its original assignment, and saved blockers, and the same reviewer makes a new review Attempt. Cover approval, final rejection under `on_exhausted`, and explicit startup failure. Assert no downstream admission before finalization, no inherited approval or check bypass, and no second pass. Cover applicable human-bound rejection and fresh approval semantics where intervention is supported; do not add Factory escalation to enable these tests.
   - An overlapping writer cannot enter between builders. Interrupt around fallback admission and exercise redelivery of one known unclaimed Handoff, an already-claimed Attempt, and an uncertain launch; assert that none creates a duplicate writer or a second budget charge. Verify status and reports preserve history and distinguish an unused or committed reservation from started Attempts.
   - Once the diagnostic evidence gate is met, replay a genuine stall and a recurring blocker with real progress. Assert the report distinguishes the cases and that diagnostic output changes neither routing nor attempt spend. Include a repeated-text case that supplies no independent evidence of a stall.

## Out of Scope

- Escalation in Factory runs, changes to Factory blueprints or defaults, or new Factory exhaustion actions. A later Factory slice must bind the fallback to the published definition and distinguish an active fallback from terminal exhaustion.
- Multiple escalating loops per Run, arbitrary multi-node fallback bodies, live model swaps, a second fallback pass, automatic rollback, or replay of uncertain work.
- Automatic non-convergence stops, model-driven routing or status, setting blocker identity fields or detector thresholds in advance of evidence, and claims of reduced revision count based on one pilot.
- Mechanical enforcement of local-model roles, warnings inferred from task prose or graph shape, or model-assisted extraction without a named input and a comparison to the current approach.

## Further Notes

Deliver structured review and its pilot first. Direct-run escalation consumes validated structured findings and does not depend on the detector. If the evidence does not yet justify a diagnostic rule, escalation can proceed on its separately defined trigger without the detector. Maintain bounded local-model assignments as a planner convention and leave routing and status deterministic.
