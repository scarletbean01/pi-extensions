# Fix Round Brief — review-loop ticket 04, round 2

Repo: `/home/deplague/.pi/agent/extensions`, branch `review-loop-improvements`.
Commit under review: `23f3c9d Implement ticket 04: planned escalation fallback to verdict`.
Context: you (a fresh session) are continuing ticket 04 after an independent two-axis code
review. Read first:

1. `~/.cache/review-loop-work/review-04.md` — the full review (Standards + Spec axes).
2. `.scratch/review-loop-improvements/issues/04-run-one-planned-fallback-to-a-verdict.md` — the ticket.
3. `.scratch/review-loop-improvements/spec-follow-ons.md` — the spec sections: trigger and budget; admission, ownership, and finalization; Testing Decisions.
4. `.scratch/review-loop-improvements/agent-briefs/04-fallback-implementation.md` — the original implementation brief (scope boundaries still apply).
5. `git show 23f3c9d --stat` to see the change under repair.

## Fix, in priority order

1. **Spec-worst — failed fallback start never finalizes.** `recordFallbackStartupFailure`
   (`bootstrap/repair-cleanup.ts` ~508) finalizes with `exhaustedState: "failed"`, but
   `readFinalizeRecord` (`bootstrap/review-loop.ts` ~501) only accepts a dispatcher
   `exhausted.state` equal to `loop.on_exhausted` or `needs_attention`. Under the default
   `on_exhausted: needs_attention` the record it writes is rejected → loop stays `incomplete`,
   error buried in `worker_errors`. Ticket: "If the bound fallback cannot start, show the
   failure without choosing a different model or Persona." Fix so a failed fallback start
   finalizes validly and the failure is visible in status/reports. Regression test: on the
   `escalation-fallback.test.ts` startup-failure fixture, assert the loop finalizes validly
   and the run settles with the failure shown (not `incomplete`).

2. **Spec — interrupted escalation must surface as `needs_attention`.** `advanceEscalations`
   only acts on phase `committed`. If the dispatcher dies after writing `fencing_original` or
   `launching` but before the ready file exists, nothing moves the phase: status shows
   `waiting`/`incomplete` forever, no error. Spec: "Uncertain startup … must not start a
   second writer … Surface uncertainty as `needs_attention`." Implement detection (e.g. a
   durable deadline or recovery-path check on non-committed phases) and an interrupt-coverage
   test per Testing Decisions ("Interrupt around fallback admission … an uncertain launch").
   Never start a second writer on this path.

3. **Split the unrelated bug fix.** `attemptClaimedOrStarted` changed from `.handoff-claim.json`
   to `.handoff.json` (`bootstrap/review-loop.ts` ~562). The review judged it a real fix for an
   existing bug, but it changes ordinary-loop behavior (`ownership.ts`, `repair-cleanup.ts`,
   `review-loop.ts` callers). Move it into its own commit with a regression test covering an
   ordinary (non-escalation) loop's claimed-handoff detection.

4. **Revert unrequested wording change.** `bootstrap.ts` ~1513: restore the
   `reject_exit_codes` description including "(default any 1-255)".

5. **Schema descriptions.** `decision.fallback` and its `persona` lack `description` (every
   sibling has one). The dispatcher schema budget in `bootstrap/tools.test.ts` is nearly
   exhausted (24,847/24,882). Reclaim budget by trimming genuinely redundant descriptions —
   do not drop documented content or defaults.

6. **Unused export.** `isFallbackInstance` (`bootstrap/review-plan.ts` ~27) is exported and
   re-exported but never called; call sites inline `loop?.fallback?.instance_id === x`. Use
   it at those sites or remove the export.

7. **Missing scripted coverage.** Add Direct-run scripted tests for: a valid human-bound
   rejection with a Blocker finding triggering the fallback (existing supported seam only),
   and fresh-approval semantics for the fallback reviewer Attempt (no inherited approval, no
   waived checks). Do not add Factory escalation to enable these.

## Judgment-call smells (review Standards 2,3,5,6,7,8)

Duplicated fallback `AgentLaunch` construction with diverging labels, the `max_revisions + 2`
recomputation, `advanceEscalations` branch repetition, the fallback-tuple data clump, the
triplicated escalation phase list, and the `formatReportDigest` dedup: fix ONLY the cheap,
low-risk ones (e.g. a named `fallbackPassAttempts` helper, unifying the phase list). For the
rest, leave them and list them under "Deferred (round 2)" in your final summary so they can
ride a later ticket.

## Constraints (unchanged)

- Direct runs only; Factory publication still rejects the opt-in; no blueprint/default changes.
- Deterministic scripted tests only for this ticket's behavior; no live-herdr tests.
- `node bootstrap/run-tests.ts deterministic` must be fully green before you finish (it was
  1998/1998 at `23f3c9d`; your additions must keep it green — beware parallel-load flakes in
  `lifecycle.test.ts` around `cleanup_settle_ms`; rerun standalone to confirm flakes).
- Commit on top of `23f3c9d` with clear messages (item 3 as its own commit). Do not push.
- Do not update the ticket's checkboxes — the orchestrator does that after re-review.

## Report back

Final message starting with `TICKET-04-R2-DONE`: what you fixed per item, commits created,
test counts, anything you deferred, and any review finding you dispute (with evidence).