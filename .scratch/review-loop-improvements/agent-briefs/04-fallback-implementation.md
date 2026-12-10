# Agent Brief — Implement review-loop ticket 04: Run one planned fallback to a Verdict

You are the implementer for one ticket in the `review-loop-improvements` effort of this repo
(`/home/deplague/.pi/agent/extensions`, branch `review-loop-improvements`). Work only on this
ticket; do not start tickets 05–08.

## Required reading (in order)

1. `.scratch/review-loop-improvements/issues/04-run-one-planned-fallback-to-a-verdict.md` — the ticket and its acceptance checklist.
2. `.scratch/review-loop-improvements/spec-follow-ons.md` — the authoritative spec (opt-in and plan binding; trigger and budget; admission, ownership, and finalization; Testing Decisions).
3. `docs/adr/0014-continue-review-loops-with-a-planned-fallback.md` and `docs/adr/0013-bind-structured-review-to-the-plan.md`.
4. `GLOSSARY.md` — use its vocabulary (Loop body, fallback, Attempt, Verdict, reservation, etc.).
5. The existing structured-review implementation: `bootstrap/structured-review.ts`, `bootstrap/decisions.ts`, `bootstrap/review-plan.ts`, `bootstrap/review-loop.ts`, `bootstrap/worker.ts`, `bootstrap/planning.ts`, `bootstrap/recovery.ts`, `bootstrap/reporting.ts`, plus their tests (`bootstrap/structured-review.test.ts`, `bootstrap/factory-structured-review.test.ts`, loop/recovery fixtures).

## Scope (hard boundaries)

- Direct runs only. Factory publication must REJECT the escalation opt-in without publishing a definition; do not change Factory blueprints or defaults.
- At most ONE escalating loop body per Direct run; the body must be exactly two Agent nodes (builder feedback target + reviewer), reviewer opted in to `structured_review`. Command nodes, intervening nodes, multi-node bodies, a second escalating loop, and legacy Command decisions keep existing behavior.
- No stall diagnostics (that is ticket 07), no recovery-of-interrupted-fallback ticket work beyond what the spec requires of this ticket (ticket 05), no capacity-protection ticket work beyond this ticket's budget rules (ticket 06 is about protecting alongside ordinary loops — implement only what ticket 04's checklist demands).
- Do not modify personas, `bootstrap.json`, or anything outside this repo.

## Key acceptance points (from the ticket — verify each)

- Dry-run validation: eligible two-Agent loop body alongside unrelated nodes accepted; reject missing structured review, Command/intervening nodes in the body, unresolved fallback config, a second escalation policy, and caps that cannot cover initial attempts + all ordinary revisions for this loop + the fallback pass. A builder+reviewer-only run with three ordinary revisions must need at least 10 attempts. Plans without opt-in are unchanged.
- Fallback Persona/model/thinking/tool policy resolved at plan time, bound at launch, honored on recovery; never substitute another model/persona; explicit failure surfaced when it cannot start.
- Budget: fallback pass inside `max_total_attempts` under existing ceilings; built-in default includes the pass; reject unreachable caps; reserved capacity protected while reachable, returned when escalation is durably ruled out (e.g. ordinary approval); committed pass charged once even if fewer than two Attempts start; reservations reported separately from started Attempts.
- Trigger: only a valid structured rejection at `loop_limit` starts one fresh fallback Agent (distinct identity + Attempt) under the same builder node; ordinary approval, `run_budget`, invalid completion, failure, cancellation never trigger it.
- Handover: fallback receives original assignment, current checkout (partial fixes intact, no rollback), and saved structured findings/review history via existing handoff/input-reading paths; write ownership stays with the loop; the original builder must be provably unable to act before the fallback is admitted; overlapping external writers cannot enter between builders; uncertain startup fails closed as `needs_attention` with no second writer.
- Review: exactly one new reviewer Attempt under existing verification/Risk-lane rules; approval follows the normal forward route; a valid rejection applies `on_exhausted`; no second fallback; no inherited approval or waived checks; dependents wait for finalization.
- Status/reports distinguish escalation phase from Verdict and run outcome; trigger, fallback identity, admitted/completed/failed/uncertain states; history preserved; reservations distinguished from started Attempts.

## How to work

- Follow test-first (red-green): extend the existing deterministic fixtures per the spec's Testing Decisions — planner/topology/dry-run fixtures, scripted graph-loop/ownership/status/report/Handoff-recovery fixtures. Assert observable behavior, not internal flags or exact prompt text.
- Regularly run the deterministic suite from the extensions directory: `node bootstrap/run-tests.ts deterministic`. Run the full suite once at the end. (`typecheck` reports an environment UNVERIFIED warning for Pi 1.9.0; note it, don't chase it.)
- Commit your work to the current branch when done, with a clear message referencing ticket 04. Do not push. Do not update the ticket's checkboxes — the orchestrator does that after review.
- Definition of done: all ticket checklist points implemented and covered by scripted tests; full deterministic suite green; committed.

## Report back

When finished, summarize: files changed, test results (counts), any checklist point you could not satisfy and why, and any spec ambiguities you resolved (with the resolution you chose).