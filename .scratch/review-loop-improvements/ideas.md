# Review-loop improvements

The first slice has its own [structured-review spec](spec.md) and tickets. The [follow-on spec](spec-follow-ons.md) covers Direct-run escalation and the evidence gate for stall diagnostics. The notes below retain the rationale and deferred ideas.

Origin: orchestrating the Factory alignment P0 tickets (2026-12-09). Local `qwen4-worker` (Qwen4 35B-A3B, Q5) builder nodes paired with a `reviewer` node (Sol) in a Bootstrap review loop. The reviewer kept returning `changes_requested` (ticket 09's graph went several rounds) and builders degrade over long local-model loops. These notes compare the proposed improvements with current Bootstrap behavior. Only the first slice has implementation tickets.

## Status against current Bootstrap (checked 2026-12-09 against `bootstrap/README.md` and `~/.pi/agent/agents/`)

| Idea | Status today |
| --- | --- |
| Hard iteration limit | Implemented: `decision.max_revisions` (1-10, default 3), per-run `max_total_attempts`, planning ceilings that fail closed. |
| Explicit exit conditions beyond approval | `on_exhausted` is `needs_attention` or `failed`. A non-successful decision does not route; an earlier `partial` result can reach an eligible reviewer under `allow_partial`. Gaps below. |
| Accumulated feedback history | Implemented: the builder stays on the same live agent (session context kept), gets the reviewer's latest findings once plus compact earlier-attempt history; full detail via `bootstrap_read_input`. The reviewer gets its own earlier verdicts. |
| Two-tier review severity | Prompt-only. `reviewer.md` says to report defects by severity and separate design suggestions from defects, but the loop only sees `verdict: approve \| changes_requested`. |
| Qwen4 on scoped execution, planning on frontier models | Convention only: `qwen4-worker.md` targets the local model and tells it to stay inside assigned paths. Nothing enforces the split. |
| Qwen4 as herder-layer workhorse (parsing, routing, status checks) | Not applicable today: status, routing and parsing are deterministic code with no LLM. Would need a concrete pipeline to benchmark first. |

## Gaps worth a ticket

### 1. Structured review findings (first slice)

Problem: a reviewer that finds something new each pass keeps the loop alive on polish.

Agreed in grilling:
- Keep the **Verdict** binary. Record **Blocker findings** and **Advisory findings** separately from the verdict; no `approve_with_notes` verdict. An advisory finding never spends a revision.
- An opted-in successful review cannot report `changes_requested` without a blocker finding or `approve` with an unresolved blocker finding. Approval still requires the existing verification and risk-lane gates.
- Opt in per agent decision node; leave existing loops and command decisions unchanged. Bind the policy at direct-run launch or Factory definition publication, so queued inputs, revisions, and recovery use the original policy. Dry-run and publication reject unsupported combinations; recovering an opted-in review cannot route missing or invalid saved findings. See [ADR 0013](../../docs/adr/0013-bind-structured-review-to-the-plan.md).
- Deliver this slice before adding automatic non-convergence detection or model escalation. Revisit local-model role enforcement only with a concrete case.

Agreed for each opted-in review attempt:
- A successful review supplies an explicit list of current findings, including an empty list when there are none. A blocker names the violated requirement or constraint, cites concrete evidence, and says what would resolve it. A file and line are optional when a check result, acceptance criterion, or other evidence is more appropriate. Resolved blockers stay in prior attempts, not the current list; stable finding IDs are deferred.
- Malformed findings or a verdict–finding mismatch are correctable completion errors on the same attempt. They do not publish a verdict, route, or spend a revision. A reviewer unable to complete validly can report failure without a verdict. Never silently change the verdict or discard a finding.
- Keep both finding kinds in the saved review output and use existing report and handoff paths. Rejection feedback distinguishes blockers that require revision from advisories that don't. No automatic tickets or notifications.
- Validate against the effective verdict, including a human routing choice that binds it. Human approval can satisfy the risk-lane requirement but cannot suppress a blocker; human rejection can supply a concrete, in-scope reason to record as a blocker. If the binding and findings conflict and cannot be reconciled, report failure without a verdict or route.

Pilot: automated tests with scripted results first (advisory-only approval spends no revision, a valid blocker can request revision, and mismatches open neither route). Then run one manually launched review loop with the `builder` persona (`luna`, thinking `high`) and the existing `reviewer` persona. Use it to assess how useful the findings are on real work, not to estimate revision savings. Leave Factory defaults unchanged for now.

## Follow-on slices

These decisions guide follow-on design, not implementation. Structured review and its pilot remain the first slice.

### 2. Non-convergence detection

Problem: the revision budget is the only brake. A builder and reviewer can oscillate (revert and re-apply, or the reviewer re-raises a finding already addressed) and burn the whole budget.

Agreed: A recurring blocker is a candidate signal, not proof of non-convergence. Repeating or shrinking blocker sets and identical wording are not sufficient to stop a loop. For example, a check can remain a blocker while its failures fall from 12 to 1. Examine real blocker histories from the pilot before choosing a detection rule.

The first detector is diagnostic only: it reports suspected stalls and the evidence behind them, but does not stop a loop, spend an attempt, or trigger escalation. Use the pilot and replayable examples of both a genuine stall and meaningful progress under a recurring blocker. Review false positives before considering an automatic stop. Blocker identity and which evidence distinguishes progress from a stall remain open. A repeated repository state after a revert is another candidate, not an agreed trigger.

### 3. Escalation on exhaustion

Problem: `on_exhausted` can only stop (`needs_attention` or `failed`). For a local-model builder the natural move is to hand the work to a stronger model.

Agreed: Automatic model escalation is an opt-in continuation of the same Run, using a fallback declared in the plan. Start a fresh fallback Agent with the original assignment and saved review history. Do not switch the parked Agent's model in place or submit a new Factory input. The Run's overall attempt cap still applies.

The first escalation policy triggers only when a valid rejection reaches the ordinary loop's revision limit (`loop_limit`). Overall budget depletion (`run_budget`), crashes, invalid review, cancellation, and suspected stalls do not trigger escalation. Only the Agent at the feedback target is replaced; keep the reviewer and the acceptance criteria. Carry forward the checkout as-is, with no automatic rollback. The fallback Agent inspects the current state before editing and verifies its result.

- Limit the first version to a two-Agent loop body: builder → reviewer. Other Nodes may exist elsewhere in the graph. A fresh fallback builder makes one pass, followed by a new Attempt of the same reviewer. Approval routes forward; a valid rejection applies the existing `on_exhausted` outcome. Other failures and unresolved Attempts retain their existing behavior. No second fallback.
- Protect capacity for the full fallback pass (one build and one review) inside `max_total_attempts`. No regular revision or other loop can borrow that capacity while the fallback remains possible. Reject plans that cannot fit the full pass.
- A human-bound rejection with a valid blocker is eligible for the same fallback, with no extra confirmation just to begin. Any required approval for the fallback's review must be recorded for that new Attempt.
- Deliver as an opt-in for direct runs first. Factory publication rejects escalation until it can bind the fallback to the published version and distinguish active escalation from terminal exhaustion. Do not change Factory defaults.
- Require structured review for escalation. Leave legacy loops unchanged; the fallback needs a valid blocker with evidence and a resolution.
- The fallback is a fresh Agent with a distinct identity and Attempt under the same builder Node. Preserve the original builder's history. External dependents stay waiting through escalation and use the finalized results under the existing dependency rules.
- Validate and bind the fallback Persona, model, thinking level, and tool policy at planning time. Launch it only when needed. Report inability to start it, with no automatic model substitution.
- Keep checkout ownership with the loop across a durable transition. Prove the original builder can no longer act before the fallback is admitted. Recovery may deliver the same unclaimed Handoff, but uncertain fallback startup requires `needs_attention`, never a second writer.
- Return unused reserved capacity to the shared budget when escalation is durably ruled out. Once the fallback commits, charge the full pass even if it fails. An unused reservation does not count as Attempt history.
- Allow one escalating loop per Run in the first version. Other ordinary loops may coexist. Include the fallback pass in the default attempt budget, subject to existing ceilings. Reject an effective cap that cannot cover all initial Attempts, the escalating loop's full ordinary revision allowance, and its fallback pass even if other loops take no revisions. A two-Agent loop with three ordinary revisions and one fallback pass needs at least 10 attempts. Other loops can still deplete the unreserved budget at runtime; `run_budget` does not trigger fallback.
- Show escalation separately from the Verdict and Run outcome in status and reports: the trigger, actual fallback Agent, and whether it was admitted, completed, failed, or remained uncertain. Distinguish reserved capacity from Attempts that started. A rejection that starts fallback is not terminal exhaustion.

See [ADR 0020](../../docs/adr/0020-climb-a-persona-model-ladder-before-persona-fallback.md) for the same-Run decision.

### 4. Narrow the focus of later reviews

Later attempts focus on prior blockers and changed code. A newly discovered issue can still block approval if the reviewer names the violated requirement, cites concrete evidence, and explains why fixing it cannot wait. Defer newly discovered polish. Do not restrict blockers strictly to changed lines: a later review can uncover a serious problem missed on the first pass.

Keep this separate from protected regression tests and requirement IDs. No fixed review-round count or findings-schema change is decided here.

### 5. Role split enforcement for local models (lower priority)

- Keep bounded local-model work (localized code generation, extraction) as a planner convention. Do not infer role violations from task wording or graph shape. Revisit explicit role declarations only after a concrete, reliably detectable misassignment.
- Keep routing and status decisions deterministic. Consider model-assisted extraction separately, only after identifying a specific unstructured input that current code handles poorly. Benchmark that task against the current approach before designing an integration; model output is not routing authority.

## Evidence to keep in mind

- Local-model builders lose context over long revision loops, which motivates studying stalls and testing a bounded fallback rather than just raising `max_revisions`.
- Ticket 09's qwen4-worker graph needed multiple reviewer rounds; one follow-up was an out-of-scope change the ticket never asked for. A reviewer that separates blockers from nits would also help catch scope creep as a blocker rather than as noise.
- Nothing here should change persisted formats without a spec; if turned into tickets, follow the P0 pattern (spec decisions first, then tickets with acceptance criteria and a dependency table).
