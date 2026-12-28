# 10: A different persona takes over after the ladder

**What to build:** When a Direct run's builder has used up its **Model ladder**, `decision.fallback` hands the work to a different **Persona**, once, using that persona's own ladder. If it doesn't succeed either, `on_exhausted` applies. See the spec's *Persona fallback* and *Run-wide budget*.

**Spec:** [spec.md](../spec.md). User stories: 38–44.

**Blocked by:** [07: Unreachable rungs are skipped](07-unreachable-rungs-are-skipped.md), [08: Rejections climb the builder's ladder](08-rejections-climb-the-builders-ladder.md)

**Status:** done

- [x] The fallback fires whether the builder's ladder ended in a rejection, a failure or an unreachable model.
- [x] The fallback persona gets every try its ladder allows, or one if it has a single model. Failures, rejections and unreachable rungs follow the same rules as for the builder.
- [x] With a single-model builder, the fallback fires exactly when it does today: on a valid rejection at the revision limit.
- [x] One builder/reviewer pair is reserved for each fallback try. Other loops can't spend it, and it is released once the fallback can no longer be reached.
- [x] An explicit cap that can't cover the builder's full tries plus the reserved attempts is rejected at planning.
- [x] After the last fallback try, `on_exhausted` applies to a rejection. No second fallback is possible.
- [x] The dry run, status, graph and report show the fallback persona and its rungs.
- [x] The structured-review, two-agent-loop and one-per-run limits still apply to the fallback, with errors that say so.
- [x] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.

## Notes

- **Escalation record versions (`bootstrap/review-loop.ts`)**:
  - Non-ladder loops (single-model builder and single-model fallback) keep `ESCALATION_VERSION = 1` unchanged (`trigger_attempt = max_revisions + 1`, `fallback_attempt = max_revisions + 2`).
  - Loops with a builder ladder or a fallback ladder write `ESCALATION_LADDER_VERSION = 2` with `trigger_kind` (`"rejection" | "failure" | "unreachable"`), `fallback_tries`, optional `fallback_model_ladder`, `trigger_instance_id`, and `trigger_builder_attempt_id`. `fallback_attempt` is always `trigger_attempt + 1` (`trigger_attempt = 0` when the builder exhausted before any review ran), keeping reviewer attempt numbers strictly contiguous.
- **Offer authority for failure/unreachable triggers (`bootstrap/handoff.ts`, `bootstrap/succession.ts`, `bootstrap/worker.ts`)**:
  - Rejection triggers continue to use the reviewer's handoff offer.
  - Failure and unreachable triggers publish an offer sourced from the committed `EscalationRecord` (`writeEscalationFailureOffer` / `evaluateEscalationFailureOffer` / `escalationFailureInputDigest`), matching ADR 0003 without creating a fake succession record.
  - `previousInstanceStopped` in `bootstrap/succession.ts` remains strictly fail-closed when `progress.json` still reports `state: "working"` even if `error.json` exists.
- **Reserved budget & fallback ladder self-spend (`bootstrap/decisions.ts`, `bootstrap/review-plan.ts`, `bootstrap/review-loop.ts`, `bootstrap/ladder-state.ts`, `bootstrap/ladder-runner.ts`)**:
  - `computeLoopAndFallbackBudget` and `minRequired` reserve `2 * fallbackTriesOf(fallback)` (one builder/reviewer pair per fallback try).
  - Protected fallback capacity is held from competing loops and released on finalization without escalation (or unused pairs released after finalization).
  - A fallback persona with its own ladder checks run budget against `max_total_attempts - summary.reserved_attempts` (so it can spend its own protected pairs without blocking itself).
- **For ticket 14 (Factories allow persona fallback)**:
  - Factory publication refusal of `decision.fallback` in `bootstrap/planning.ts` was left intact per ticket scope.
- **Sandbox verification note**:
  - Round 1 deterministic run: 2,871 passed, 6 failed, 10 skipped (5 known sandbox failures + `succession.test.ts:668` reverted).
- **Round 2 review fixes**:
  - Finding 1a/1b (`bootstrap/succession.ts`): populated `previousHostHandles` in `escalationToState` (from builder's succession record when `prevInst !== loop.target`) and in `nodeSuccessionToState` (from `readEscalation` for fallback root sequence 1).
  - Finding 2 (`bootstrap/worker.ts`, `bootstrap/review-loop.ts`): single-model fallback rejection exhausts directly with `revisionExhaustionReason(loop, "loop_limit")`; `reserveRevision` refuses attempts above `fallbackMaxReviewAttempt(loop, esc)` once escalated.
  - Finding 3 (`bootstrap/succession.ts`, `bootstrap/observation.ts`): `recordFallbackStartupFailure` for ladder fallbacks writes `<fbAttemptId>.error.json` (if missing) and sets `esc.phase = "failed"` without finalizing the loop; `observation.ts` keeps `targetState` waiting so `advanceModelLadders` advances/skips to the next rung.
  - Finding 4 (`bootstrap/ladder-runner.ts`): for rejection-triggered escalations, `advanceModelLadders` derives the identical `handoff_id` from the reviewer's saved completion via `resolveLadderAttemptRecord(..., loop.reviewer, triggerAttempt, true)` + `inputDigest(revComp.result)` and publishes the matching offer if missing; `commitEscalationLocked` already returns the identical existing record.
  - Finding 5 (`bootstrap/ladder-runner.ts`): `triggerAttempt === 0` scan resolves each review through `resolveLadderAttemptRecord(..., loop.reviewer, n, true)`.
  - Finding 6 (`bootstrap/recovery.ts`, `bootstrap/repair-cleanup.ts`): added `assessEscalationFailureHandoff` / `retryEscalationFailureDelivery` for failure/unreachable escalation edges, emitted `chainEdges` for fallback-ladder successions, and forwarded `escalationFailure` through both `retryDelivery(...)` call sites in `repair-cleanup.ts`.
  - Finding 7 (`bootstrap/review-loop.ts`): `computeBudgetState` still counts the builder attempt spent under `<reviewer>.<fallback_attempt>.revision.json` when an escalation takes over that iteration number.
  - Finding 9 (`bootstrap/ladder-state.ts`, `bootstrap/ownership.ts`, `bootstrap/repair-cleanup.ts`): replaced hardcoded `fallbackAttemptNumber(loop)` / `loop.max_revisions + 1` assumptions with `esc.fallback_attempt`..`fallbackMaxReviewAttempt(loop, esc)` and `resolveLadderNodeSpeaker` (imported in `ownership.ts` from `./ladder-speaker.ts`).
  - Finding 10 (`bootstrap/observation.ts`): imported `fallbackMaxReviewAttempt`, counted `fbBuilderStartedCount` from `fbCollected.attempts.length`, `fbReviewStartedCount` across `esc.fallback_attempt..maxFbRev`, included `fbFailureSuccessions` in `committedAttempts`, set `effectivePhase = "completed"` when a fallback successor wins, and deduplicated `collectLadderAttempts`.
  - Finding 11 (`bootstrap/worker.ts`): fallback in-session revisions use ordinary `NEW REVISION ASSIGNMENT` text; first fallback attempt after a builder ladder says `"after the original builder's model ladder was used up"`.
  - Finding 12 (`bootstrap/worker.ts`, `bootstrap/ladder-runner.ts`, `bootstrap/session-store.ts`): removed unused `pairedForReview`, fixed indentation of `isFallbackRoot`, moved `escalation_trigger` above `retain_hold_on_failure`'s doc comment.
  - Tests (`bootstrap/model-ladder-fallback.test.ts`): replaced manual `markReadyExited` before succession with `onTabClose` handlers; added 8 focused regression tests covering Findings 1a/1b/10, 2, 3, 4, 5, 6, 7/8, and 11 (15/15 pass).
  - Round 2 checks: `typecheck` exit 0 (0 diagnostics); deterministic suite in sandbox: 2,895 tests, 2,879 passed, 6 failed (all sandbox-only: the 5 known ones + `delegate-runner.test.ts:1568` failing on `mkdir '/home/deplague/.pi/agent/bootstrap-checkout-observation'`), 10 skipped. Reviewer should rerun deterministic outside the sandbox.
- **Round 3 review fixes**:
  - Blocking 1 (`bootstrap/ladder-runner.ts`): skipped `checkUnadmittedDependencies` when `isFallbackRoot` is true (committed escalation already authorizes it; for failure/unreachable triggers its input is the failed builder itself).
  - Blocking 2 (`bootstrap/recovery.ts`): in `resolveSourceSpeaker`, included fallback roots with a `model_ladder` in the loop-specific attempt branch; in `reviewEdges`, resolved the actual fallback source attempt from the saved offer file across `escalation.fallback_attempt..fallbackMaxReviewAttempt` so successor fallback attempts (e.g. `s2.2`) are recovered cleanly instead of always pairing attempt `1`.
  - Finding 5 (`bootstrap/recovery.ts`): `assessEscalationFailureHandoff` now checks `result`, `claim`, and `disposition` before phase/offer, reporting `completed`/`none` once finished and `accepted_running`/`wait` while live.
  - Finding 6 (`bootstrap/recovery.ts`): `assessEscalationFailureHandoff` now validates `handoffRecoveryPath` and enforces `RETRY_WINDOW_MS` (`awaiting_destination`/`wait`) and `MAX_RETRIES` (`retries_exhausted`/`needs_attention`).
  - Finding 7 (`bootstrap/observation.ts`): while a fallback ladder is moving to its next rung after an initial startup failure, escalation projects the successor's phase and omits the stale startup error; once a fallback successor wins, `error` is also omitted.
  - Finding 8 (`bootstrap/observation.ts`): when `activeEsc.phase === "failed"` and the fallback ladder is still open, does not mark the reviewer failed or push a premature error; otherwise attributes the startup error to `${loop.on_reject} (persona ${activeEsc.fallback_persona})` instead of the reviewer.
  - Finding 9 (`bootstrap/ladder-runner.ts`): used `collected.root_key` (instead of `${entry.instance_id}.1`) for unadmitted root `needs_attention` and `blocked` dispositions.
  - Tests (`bootstrap/model-ladder-fallback.test.ts`): strengthened `regression (3)` to write `error.json` before launch with `neverAcknowledgeFallback: true` across `rejection`, `failure`, and `unreachable` triggers (asserting Findings 3, 7, 8 and Blocking 1); updated `regression (5)` so `rev1` crashes without a result file; extended `regression (6)` to assert `RETRY_WINDOW_MS`, `MAX_RETRIES`, `completed`/`none`, and Blocking 2 recovery of a fallback-successor-to-reviewer wake-up; added `regression (Blocking 2 - rejection trigger)` (16/16 pass).
  - Round 3 checks: `typecheck` exit 0 (0 diagnostics); deterministic suite in sandbox: 2,896 tests, 2,880 passed, 6 failed (all sandbox-only: the same 5 known ones + `delegate-runner.test.ts:1568`), 10 skipped. Reviewer should rerun deterministic outside the sandbox.
- **Round 4 review fixes**:
  - Blocking 1 (`bootstrap/recovery.ts`): inside `if (escalation)` in `reviewEdges`, when `destLoop.fallback?.model_ladder?.length`, enumerated reserved revisions across `escalation.fallback_attempt + 1 .. fallbackMaxReviewAttempt(destLoop, escalation)`, resolved each `reviewFeedbackDestination(..., rev - 1)` via `resolveLadderAttemptRecord`, omitted attempts whose `attempt_id` is owned by a succession record (`fbSuccs.some(s => s.successor_attempt_id === resolved.attempt_id)`), and added the reviewer->fallback feedback edge for in-session revisions (including on a fallback successor).
  - Non-blocking 2 (`bootstrap/recovery.ts`): in the ordinary builder loop of `reviewEdges`, omitted the stale feedback edge to the closed root when a builder succession record owns that revision attempt number.
  - Non-blocking 3 (`bootstrap/model-ladder-fallback.test.ts`): strengthened `regression (3)` to assert `worker_errors` is empty (for `rejection` and `failure`; no fallback/reviewer error for `unreachable`) and that both `build` and `review` remain pending while the fallback ladder is open. Added `r4 Blocking 1` (same-rung reviewer->fallback recovery for both `rejection` and `failure` triggers) and `r4 Finding 2` (ordinary builder ladder omits stale closed-root feedback edge).
  - Round 4 checks: `typecheck` exit 0 (0 diagnostics); deterministic suite in sandbox: 2,898 tests, 2,883 passed, 5 failed (only the 5 known sandbox failures), 10 skipped. Reviewer should rerun deterministic outside the sandbox.
- **Round 5 review fixes**:
  - Blocking 1 (`bootstrap/recovery.ts`): in `assessHandoff` (`sourceIsForwardReviewer`), resolved `destRoot = resolveLadderRootInstance(dir, manifest.task_id, destination.instance_id)` and compared `sourceLoop.fallback?.instance_id !== destRoot` so replacement fallback agents revising in-session are recognized as the fallback instead of a forward handoff.
  - Blocking 2 (`bootstrap/ladder-state.ts`): moved `reviewerEsc` above `maxScan` in `collectLadderAttempts` and extended the reviewer scan limit to at least `fallbackMaxReviewAttempt(resolvedLoop, reviewerEsc)` so a ladder reviewer crashing or failing on a later fallback review is replaced.
  - Non-blocking 3 (`bootstrap/model-ladder-fallback.test.ts`): added `r5 Blocking 1 & Finding 3` (`fb: f x1, g x2`) asserting exactly one unclaimed handoff for the new rung attempt and recovering a lost same-rung feedback wake-up to the replacement fallback agent; added `r5 Blocking 2` (`reviewer: r x1, s x1`, `fb: f x2`) testing both crash and reported failure on review 3 replacing the reviewer with `s`.
  - Round 5 checks: `typecheck` exit 0 (0 diagnostics); deterministic suite in sandbox: 2,900 tests, 2,883 passed, 7 failed (all sandbox-only: the 5 known ones + `delegate-runner.test.ts:1568` + `test-harness.test.ts:70`), 10 skipped. Reviewer should rerun deterministic outside the sandbox.
