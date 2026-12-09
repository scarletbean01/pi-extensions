# Keep advisory findings from spending review-loop revisions

Status: ready-for-agent. Scope: the first slice of [review-loop improvements](ideas.md). Terminology follows the [glossary](../../GLOSSARY.md); policy binding follows [ADR 0013](../../docs/adr/0013-bind-structured-review-to-the-plan.md).

## Problem Statement

As a Bootstrap operator, I want a reviewer to tell me about useful polish without sending the work through another revision. Today the reviewer can describe different severities in prose, but Bootstrap routes on a binary Verdict without checking its relationship to the findings. A rejection over polish can rerun the whole Loop body, not just the builder. As an operator, I also need a recorded Blocker finding to prevent approval, including when a person has selected an approval Routing choice.

## Solution

Allow individual Agent Decision nodes to opt in to structured review. A successful opted-in review records a list of current findings alongside its existing binary Verdict. If the only finding is a suggested rename that the assignment does not require, the reviewer can record it as advisory and approve; the suggestion alone cannot justify rejection. Rejection requires at least one Blocker finding, such as an unmet acceptance criterion. Existing checks, Risk lanes, budgets, and Handoff rules still apply. A bad submission is correctable within the same Attempt and opens neither route. Full findings stay in the saved result; the revision assignment distinguishes required fixes from optional advice. Bind the opt-in to the Run or published Factory definition version, not the current persona or settings.

## User Stories

1. As a run planner, I want to opt in per Agent Decision node so I can pilot the policy without changing other loops.
2. As a run planner, I want dry-run or publication to name invalid opt-ins so I can fix the plan before it runs.
3. As a Factory operator, I want queued inputs to keep the policy of their bound Factory definition version after publication of a newer version.
4. As a direct-run operator, I want revisions and recovery to keep the launch policy even after settings or persona edits.
5. As an operator with an existing loop, I want it to work without supplying findings unless its plan opts in.
6. As an operator with a Command node that decides by exit code, I want its routing to stay unchanged.
7. As a reviewer, I want to submit an explicit empty list when there are no current findings.
8. As a reviewer, I want to report an Advisory finding without requesting another revision.
9. As a reviewer, I want to cite a failing check or an unmet acceptance criterion when there is no useful file and line.
10. As a builder, I want each Blocker finding to identify the requirement, the evidence, and what would resolve it so I know what to change.
11. As a builder, I want the feedback to distinguish Blocker findings from Advisory findings so I don't treat advice as extra scope.
12. As an operator, I want a later approval to omit fixed blockers without deleting them from the earlier Attempt's history.
13. As a reviewer, I want a precise error when findings are malformed or contradict the Verdict so I can correct the same Attempt.
14. As an operator, I want invalid submissions to publish no Verdict, open neither route, and spend no revision.
15. As a reviewer who cannot finish a valid review, I want to report failure without inventing a finding or a Verdict.
16. As an operator, I want approval with advisory-only findings to remain subject to verification and Risk lane requirements.
17. As a Factory operator, I want an approval Routing choice to satisfy the applicable human gate without concealing an unresolved Blocker finding.
18. As a Factory operator, I want a rejection Routing choice with a concrete in-scope reason to be recordable as a Blocker finding, so that the revision is actionable.
19. As a reviewer bound to a Routing choice that conflicts with the evidence, I want to be able to fail without routing.
20. As an operator, I want only a valid rejection to reach the existing revision budget logic and no change to exhaustion behavior.
21. As a downstream recipient or operator, I want both kinds of finding available in the existing Handoff or report rather than as new work items.
22. As an operator recovering a Run, I want missing or invalid findings under an opted-in policy to be reported, never used to open a new route.
23. As a maintainer, I want deterministic routing tests and a separate real-agent pilot so one live Run is not mistaken for a benchmark.

## Implementation Decisions

### Policy and binding

- Opt in per Agent Decision node. Dry-run and Factory publication reject malformed opt-ins and opt-ins on other kinds of node, naming the affected node. Keep the existing configurable Verdict field and two values. With opt-in enabled, structured review reserves `outputs.findings`; reject plans that also use `findings` as the Verdict field or declare it separately in the node's output contract. Command and non-opted-in Agent decisions keep their existing contracts, including any existing use of `findings`.
- Bind the policy in the authoritative plan at direct-run launch or Factory definition publication. Factory admission and launch honor the input's bound definition. Revisions, reload, and recovery use the original binding. Historical plans that never opted in remain unchanged; missing or conflicting policy evidence for a known opted-in run is not permission to fall back to a legacy plan or to live settings.

### Findings contract

A successful opted-in review supplies `outputs.findings` explicitly, using an empty array for no findings. The array contains only current findings; fixed blockers remain in earlier Attempt outputs. The Verdict is a separate field. No stable finding IDs are introduced.

| Field | Required | Rule |
| --- | --- | --- |
| `severity` | All | `blocker` or `advisory`. |
| `summary` | All | Brief description of the finding. |
| `requirement` | Blockers | The acceptance criterion, check, or constraint the work violates. |
| `evidence` | Blockers | The concrete observation supporting the finding. |
| `resolution` | Blockers | What would resolve the issue within the existing assignment. |
| `file` | Optional | Project-relative file path, where applicable. |
| `line` | Optional | Positive integer; allowed only with `file`. |

Reject unknown fields and blank or whitespace-only strings. If an optional field is supplied, validate it too. Cap the array at 32 findings and 16 KiB of UTF-8 serialized JSON, whichever limit is reached first. Reject an oversized submission rather than truncating or dropping findings from the saved result. These are limits on the structured array, not on the length of the revision preview.

### Completion, routing, and recovery

- Validate findings against the effective Verdict before saving a successful review or reserving a revision. Approve with no Blocker findings (an empty array or Advisory findings only); reject only with at least one valid Blocker finding. A missing or invalid list or a mismatch leaves the same Attempt open with an actionable error: no saved Verdict, Handoff offer, or revision reservation. Keep existing failure, settlement, deadline, and cancellation behavior; add no retry cap. An irreconcilable review can report failure without a Verdict or route.
- Resolve any binding human Routing choice before validation. Human approval can satisfy the existing human requirement but cannot remove an unresolved Blocker finding. A bare human rejection is not a finding. A valid Blocker finding may come from the reviewer's own evidence or from actionable, in-scope human guidance that meets the same requirements. If neither source supports a blocker, a bound rejection cannot route. Neither findings nor human direction waive output, artifact, required-check, or Risk lane rules.
- A valid approval follows the existing forward path. A valid rejection reserves one revision only when there is capacity for one Attempt per Loop body node; preserve existing exhaustion and finalization behavior. A full revision that cannot fit must not start in part.
- Use the same findings validation against the bound policy when a saved successful review is used to route or admit new work. Missing or invalid findings are an evidence error, not an empty list. An already-issued but unclaimed Handoff cannot authorize new work from that result. Do not replay or undo work for a Handoff that was already claimed. Preserve the existing authority and digest checks of durable Handoff offers.

### Presentation and enforcement boundary

- Keep full findings in the saved result, accessible through the existing result reader and structured reports. Do not add a copy to the Handoff offer. The existing revision assignment shows Blocker findings first as required revision work and labels Advisory findings as optional and not part of the required fix. If its bounded preview clips findings, say so and point to the full result for that Attempt. Findings never expand the assignment; resolving the listed blockers does not waive checks or guarantee approval.
- Explain the contract to opted-in reviewers without changing the immutability of their system prompt across revisions. Bootstrap enforces field shape and Verdict consistency; it cannot tell whether a reviewer mislabeled a suggestion or omitted a blocker. Document the opt-in, a valid advisory-only approval, a valid blocker-driven rejection, and the interaction with human approval. Do not create tickets, send separate notifications, or add a findings view.

## Testing Decisions

Use existing fixtures at two observable seams. Assert planner or publication outcomes, tool responses, saved Attempt outputs, budget use, and actual Handoff offers or claims, not validator placement, internal flags, or exact prompt prose.

1. **Plan and Factory publication.** Use the Bootstrap planner and Factory publication/launch fixtures, following the existing retained-policy and bound-version tests. Dry-run and publication accept a valid opted-in Agent Decision node with a nonconflicting custom Verdict field and values; reject unsupported opt-ins and a collision with the reserved key. Queue an input against one version before publishing another with a different policy; verify the input launches under its bound version. Cover historical definitions and non-opted-in Agent and Command decisions, including an existing use of the `findings` key.
2. **Review-loop completion and recovery.** Use the scripted review-loop and reload/redelivery fixtures, plus existing Factory intervention and Risk lane fixtures where needed:
   - Approve with an empty list or an Advisory finding such as a suggested rename. Reject with a valid blocker and a rename marked advisory: assert the builder sees the distinction, full findings remain available, and routing reserves one revision and one Attempt per Loop body node. Verify a later approval omits the resolved blocker without erasing earlier history, and that a rejection at exhausted capacity starts no partial revision.
   - Refuse approval with a blocker, rejection with no blocker or advisories only, missing or malformed fields, and arrays over either bound. Include whitespace-only blocker fields and `line` without `file`. Assert no Verdict, offer, or reservation; correct one submission in the same Attempt and verify it routes once. Verify explicit failure without a Verdict opens no route.
   - Verify a human-bound rejection with no human-supplied reason can route if the reviewer has an independently supported blocker. Also cover actionable human guidance, a bare rejection with no blocker from either source, and human-bound approval with an unresolved blocker. Confirm advisory-only approval is still subject to verification and Risk lane gates.
   - Recover a valid result idempotently. Under an opted-in plan, present an already-issued but unclaimed offer backed by a result with missing or contradictory findings; verify it cannot be claimed and recovery opens no alternative route. Exercise findings validation with matching offer/result digests so the test cannot pass solely because the existing digest check rejects tampering. Verify already-claimed work is not replayed.

After automated tests pass, manually run one opted-in direct review loop on real scoped work using the `builder` Persona (Luna, thinking `high`) and the existing `reviewer` Persona. Record the Verdicts, which findings reached the builder or operator, and any revisions spent. Use this as a qualitative check that the distinction is useful, not as a measurement of revision savings. Do not change Factory blueprint defaults for the pilot.

## Out of Scope

- A third Verdict or any change to command exit-code routing.
- Automatic non-convergence detection, finding fingerprints, model escalation, or enforced local-model role assignment.
- Changing Factory blueprint defaults, automatically creating follow-up tickets, or adding notifications or a dedicated findings UI.
- Mechanical proof that a reviewer classified a finding correctly, or a benchmark claim from one real-agent Run.

## Further Notes

The original multi-round Qwen4 loop motivated this work; the pilot uses Luna high to exercise the agreed findings contract, not to reproduce or quantify Qwen4 behavior. Review the pilot's blocker history before choosing whether to spec non-convergence detection or escalation.
