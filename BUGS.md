# Minor findings from code reviews

Non-blocking findings from the model-ladder ticket reviews (tickets 01-07). Blocking findings are not listed: each was fixed before its ticket was committed.

Status is as of commit `799ce52`.

Priorities:

- **P1**: wrong behaviour that a ladder run can hit today.
- **P2**: wrong behaviour in a narrower case, or a test gap over fragile logic.
- **P3**: low impact: tidiness, docs, tests, or code that is not reachable yet.

## P1

### BUG-18: The report can show an earlier attempt's result for a failed ladder
- **Where:** `bootstrap/observation.ts` (final failure projection, `assembleReportEntries`). **Found:** 07 review 1. **Owner:** ticket 11 (user's decision, 2026-12-28).
- **What happens:** when the last attempt leaves no result (for example `partial`, then an unreachable model), status says `failed` but the report says `partial` with the first attempt's summary, or shows that summary without the final reason. Came in with ticket 05.
- **Fix:** for a finished ladder, report the final record's outcome and reason, and use a result only if it belongs to the last attempt.
- **Decided (user, 2026-12-28):** `partial` followed by an unreachable model ends `partial`, not `failure` as now. The reason still names the unreachable model, and the final record still says the ladder ended unreachable, so Restart applies.

### BUG-65: Status finalizes a parked succession builder too early
- **Where:** `bootstrap/succession.ts`, `bootstrap/ladder-runner.ts`. **Found:** 08 review 2. **Owner:** ticket 08.
- **What happens:** one status poll marks a successful result `completed` while review is open, preventing the next attempt.
- **Fix:** keep loop-builder success `admitted` until review and retain the hold.

### BUG-66: Recovery retry creates a false review offer
- **Where:** `bootstrap/recovery.ts`. **Found:** 08 review 2. **Owner:** ticket 08.
- **What happens:** unreserved reviews and implied builder attempt numbers create the wrong handoff and strand the loop.
- **Fix:** require a reserved revision or explicit pairing before retry delivery.

### BUG-67: Cancellation misclassifies an in-session succession builder
- **Where:** `bootstrap/repair-cleanup.ts`. **Found:** 08 review 2. **Owner:** ticket 08.
- **What happens:** a working succession builder is reported cancelled instead of cancelling after its attempt is not final.
- **Fix:** pass review context and use the active attempt for run cancel, node cancel, and force-close.

### BUG-68: Reviewer failure leaves false builder status errors
- **Where:** `bootstrap/observation.ts`, `bootstrap/review-loop.ts`. **Found:** 08 review 2. **Owner:** ticket 08.
- **What happens:** finalization and revision checks still use the root builder's first attempt after succession.
- **Fix:** resolve the latest attempt through the succession chain for reviewer and middle-node failures.

## P2

### BUG-76: A dead replacement builder leaves the run incomplete
- **Where:** `bootstrap/observation.ts` (`aggregateRun`). **Found:** 08 review 5.
- **What happens:** an unsettled review maps a `needs_attention` replacement builder to `waiting`, leaving the outcome `incomplete`.
- **Fix:** preserve `needs_attention` when mapping unsettled reviews.

### BUG-08: A Codex usage limit is not recognised as unreachable
- **Where:** `bootstrap/model-failure.ts`. **Found:** 03 review 1. **Owner:** none yet (ticket 07 did not cover it).
- **What happens:** Codex reports the limit as plain text, so no cause is recorded. With ladders, an exhausted Codex rung would use up all its tries.
- **Fix:** capture the real error text and classify it.

### BUG-09: An error code that repeats the HTTP status blocks classification
- **Where:** `bootstrap/model-failure.ts` (`classifyModelFailure`). **Found:** 03 review 3, again in 07 review 1. **Owner:** none yet (ticket 07 left it on purpose, lacking a captured real response).
- **What happens:** `429 {"type":"rate_limit_error","code":429}` records no cause.
- **Fix:** treat a `code` equal to the HTTP status as absent, and add a test.

### BUG-19: A ladder node that succeeds can still carry `model_failure_cause`
- **Where:** `bootstrap/observation.ts`. **Found:** 07 review 1. **Owner:** none yet; fits ticket 11.
- **What happens:** if the first attempt's model was unreachable and a later one succeeds, `report.json` still says for example `connection`. The Markdown report does not print it.
- **Fix:** recompute the cause from the last attempt once the ladder is final, and test a first attempt that is unreachable.

### BUG-47: A refused force-close of the only ladder node shows `failed`
- **Where:** `bootstrap/repair-cleanup.ts`. **Found:** 06 review 5.
- **What happens:** after a failed attempt, cancel and a refused force-close show `failed` and terminal, although the tab is open and the write paths are held. A successful retry corrects it.
- **Fix:** show `needs_attention` with the close error while a cancelled ladder has no final record and its terminal is open.

### BUG-50: A slow agent leaves a cleaned-up, cancelled run at `needs_attention`
- **Where:** `bootstrap/repair-cleanup.ts`. **Found:** 06 review 6.
- **What happens:** if a later agent takes more than 1 s to exit after a whole-run cleanup, the paths correctly stay held, but nothing settles the ladder afterwards, even once the agent is gone.
- **Fix:** have a second cleanup finalize closed ladder entries of an already cleaned run.

### BUG-194: Closing another node hides a refused force-close again
- **Where:** `bootstrap/repair-cleanup.ts` (`closeOwnedEntries`), `bootstrap/observation.ts` (`openCloseError`). **Found:** 17 review 1.
- **What happens:** the BUG-47 status relies on `manifest.cleanup_errors`, which every close resets. After a refused force-close of ladder node `build`, a successful `bootstrap_cleanup` of only node `other` empties the list, so `build` goes back to `failed` and terminal while its tab is open and its write paths are held.
- **Fix:** keep the close errors of entries that a subset close did not select, or store the refused close per node, and test it.

### BUG-196: A cleanup whose tab close is refused still releases a cancelled ladder
- **Where:** `bootstrap/repair-cleanup.ts` (`cleanup`, the `finalizeCancelledLadderEntry` call after `closeOwnedEntries`). **Found:** 17 review 2; the code was like this before ticket 17.
- **What happens:** attempt 2 of a ladder fails, the run is cancelled, and `bootstrap_cleanup` cannot close attempt 2's tab. Cleanup reports the error, but still writes the final record `cancelled` and releases the node's ownership, even if that agent's process is alive. Status then shows `cancelled` and terminal with the tab open.
- **Fix:** do not finalize a ladder entry while one of its terminals has a close error, as force-close already does, and test it.

### BUG-198: Status shows the first attempt's Write scope after a ladder climbs
- **Where:** `bootstrap/observation.ts` (write-scope loop in `observeRunStatus`, which reads the root instance's attempt). **Found:** parallel-01 review 1.
- **What happens:** a node whose first attempt ran alone and whose replacement was `unknown` is shown as `clean` and `attributable: true`, with the first attempt's changed paths. The replacement's own record is correct but not shown. Existed before parallel ladders, but overlap now makes it misleading.
- **Fix:** for a climbed node, show the latest attempt's assessment, or one per attempt.

### BUG-199: A crashed plain agent counts as concurrent until its tab is cleaned up
- **Where:** `bootstrap/write-scope.ts` (`isProvenStoppedAttempt`). **Found:** parallel-01 review 1.
- **What happens:** when a node without a ladder crashes, the checkout registry drops its lease as soon as the recorded process is dead, but the session scan needs a closed manifest entry or a succession. Later attempts stay `unknown` until that node is cleaned up, so the two overlap checks disagree.
- **Fix:** accept a readable readiness record whose process is dead (with no surviving-writer evidence) as stop proof, or document that cleanup is needed.

### BUG-200: Failed fencing in a review loop's persona fallback does not block the checkout
- **Where:** `bootstrap/succession.ts` (the `review_fallback` state view sets no `cooperationGroup`, so `ensureNodeCheckoutHold` returns early). **Found:** parallel-01 review 1, by reading the code, not reproduced. **Owner:** parallel ticket 02.
- **What happens:** if the old builder cannot be proven stopped, no surviving-writer hold is placed, so new shared attempts can enter beside it.
- **Fix:** place the uncertain hold for fallback successions too, for every trigger.

## P3

### BUG-11: Some real rate limits are vetoed as context overflow
- **Where:** `bootstrap/model-failure.ts` (`OVERFLOW_WORDING`). **Found:** 03 review 3. **Owner:** none yet (ticket 07 left it on purpose).
- **What happens:** "too many tokens per minute" or "daily token limit exceeded" record no cause. This errs on the safe side.
- **Fix:** skip the three generic patterns when the code is a recognised quota code.

### BUG-13: Some readers of different attempt numbers have no test
- **Where:** `observation.ts`, `node-admission.ts`, `node-runner.ts`, `factory/viewer/requests.ts`, the delegate adapters. **Found:** 01 review 2. **Owner:** ticket 08.
- **What happens:** reverting any of them leaves the pairing tests passing.
- **Fix:** add tests once ticket 08 makes these paths reachable.

### BUG-14: One breakage is caught only by test timeouts
- **Where:** `bootstrap/succession.test.ts`. **Found:** 02 reviews 3 and 4.
- **What happens:** with the retain flag ignored in `ownership.ts`, two tests are cancelled by timeout instead of failing.
- **Fix:** assert the waiting state directly.

### BUG-15: A second cleanup can throw
- **Where:** `bootstrap/repair-cleanup.ts`. **Found:** 02 review 4 (by reading).
- **What happens:** if the checkout registry is unreadable, a repeat cleanup now throws instead of returning the cleaned run. The reviewer considered this reasonable.

### BUG-20: Cancelling a ladder can hide that a rung was skipped
- **Where:** `bootstrap/ladder-state.ts`, `bootstrap/observation.ts`. **Found:** 07 review 1.
- **What happens:** a run cancelled before the next agent starts loses the "skipped as unavailable" note, and report entries for cancelled or blocked nodes never list skipped rungs.

### BUG-21: The cap reason omits rungs skipped earlier
- **Where:** `bootstrap/model-ladder.ts`. **Found:** 07 review 1.
- **What happens:** when `max_total_attempts` stops a ladder, the reason does not mention an earlier unreachable rung. The structured field is correct.

### BUG-22: Two rungs on one model repeat its name
- **Where:** `bootstrap/model-ladder.ts`. **Found:** 07 review 1.
- **What happens:** `unreachable_models` is `["m1", "m1"]`. Deduplicate, or document one entry per rung before ticket 13.

### BUG-23: The worker's forwarding of skip details is untested
- **Where:** `bootstrap/worker.ts`. **Found:** 07 review 1.
- **What happens:** removing the `unreachable_models` line leaves tests passing. The `ended_unreachable` line there can never run.
- **Fix:** assert the field in a test that ends with a worker-recorded result after a skip, and drop the dead line.

### BUG-41: A cancel just after a later agent succeeded can answer `cancelled`
- **Where:** `bootstrap/repair-cleanup.ts`. **Found:** 06 reviews 3 and 4.
- **What happens:** if the first attempt crashed or was unreachable, the answer says `cancelled`, although the node ends `succeeded` and nothing is closed.
- **Fix:** answer `already_completed` when a later agent has succeeded.

### BUG-43: Force-close can report `force_closed` when it closed nothing
- **Where:** `bootstrap/repair-cleanup.ts`. **Found:** 06 review 4.
- **What happens:** after an interrupted launch, the previous agent is already gone and the next one was never recorded. Status correctly stays `needs_attention`.
- **Fix:** report it only when the host did not answer `already_gone`, and name the unknown agent in `record_errors`.

### BUG-46: The cancel branch of ladder finalizing is written twice
- **Where:** `bootstrap/ladder-runner.ts`. **Found:** 06 review 4.
- **What happens:** `finalizeCancelledLadderEntry` repeats part of `advanceModelLadders`, and the two already differ in how they compute `last_key`.

### BUG-48: Three fixes have no protecting test
- **Where:** `bootstrap/observation.ts`, `bootstrap/ladder-runner.ts`. **Found:** 06 review 5.
- **What happens:** skipping the commit error for cancelled ladders, dropping `next_step.action` from the `needs_attention` projection, and the `cancelled` guard can each be undone without a test failing.

### BUG-49: Cancelling after an interrupted launch releases the write paths
- **Where:** `cancelUnfinishedLadder` in `bootstrap/repair-cleanup.ts`. **Found:** 06 review 5.
- **What happens:** if the dispatcher died mid-launch or mid-stop, a cancel turns `needs_attention` into `cancelled` and releases the paths. Before ticket 06 the hold was kept.
- **Open decision:** document it as intended, or keep the hold.

### BUG-84: Repeating force-close reports an already closed tab
- **Where:** `bootstrap/repair-cleanup.ts`. **Found:** 09 review 3.
- **What happens:** a cancelled replacement's Host tab is closed again and listed again on every repeated call.
- **Fix:** record the close or skip an exited replacement whose tab is gone.

### BUG-85: Fallback escalation cannot close the previous agent
- **Where:** `bootstrap/succession.ts`. **Found:** 10 review 1.
- **What happens:** builder-ladder successors and first fallback successors lack terminal handles, leaving escalation `uncertain`.
- **Fix:** resolve handles from the latest succession or escalation record.

### BUG-86: Single-model fallback rejection leaves an unavailable revision
- **Where:** `bootstrap/worker.ts`, `bootstrap/review-loop.ts`. **Found:** 10 review 1.
- **What happens:** after early builder exhaustion, rejecting a single-model fallback reserves a review attempt that cannot run.
- **Fix:** settle exhausted directly and cap reserved attempts at the fallback maximum.

### BUG-87: Fallback startup failure skips its ladder
- **Where:** `bootstrap/succession.ts`. **Found:** 10 review 1.
- **What happens:** failure to start the first fallback agent finalizes the loop instead of skipping to the next rung.
- **Fix:** record only the failed attempt for ladder fallbacks.

### BUG-88: Dispatcher and reviewer commit different fallback escalations
- **Where:** `bootstrap/ladder-runner.ts`, `bootstrap/worker.ts`, `bootstrap/succession.ts`. **Found:** 10 review 1.
- **What happens:** the rejection race commits conflicting records with no matching offer, stranding the fallback.
- **Fix:** derive the same completion-based handoff id and publish the offer.

### BUG-89: Replaced reviewers are missed in trigger numbering
- **Where:** `bootstrap/ladder-runner.ts`. **Found:** 10 review 1.
- **What happens:** failure-triggered escalation uses review attempt 0 after a replacement reviewer already reviewed, causing pairing collisions.
- **Fix:** resolve review results through the speaking attempt.

### BUG-90: Recovery uses the wrong fallback handoff source
- **Where:** `bootstrap/recovery.ts`. **Found:** 10 review 1.
- **What happens:** failure/unreachable offers come from the builder but recovery expects the reviewer; fallback succession edges are omitted too.
- **Fix:** use trigger identity and add fallback-root succession edges.

### BUG-91: Fallback budget omits a spent builder attempt
- **Where:** `bootstrap/review-loop.ts`. **Found:** 10 review 1.
- **What happens:** after rejection then builder failure, escalation accounting drops the builder attempt already spent.
- **Fix:** count its attempt alongside the reserved review pair.

### BUG-92: Reserved fallback capacity lacks post-escalation tests
- **Where:** `bootstrap/model-ladder-fallback.test.ts`. **Found:** 10 review 1.
- **What happens:** protection and final release are untested after escalation; a competing revision is not refused.
- **Fix:** cover reserved pairs, competing capacity, and release.

### BUG-93: Fixed fallback review numbers misroute later fallback work
- **Where:** `bootstrap/ladder-state.ts`, `bootstrap/repair-cleanup.ts`, `bootstrap/ownership.ts`. **Found:** 10 review 1.
- **What happens:** cancellation and offer/death checks assume the fallback review is always `max_revisions + 2`.
- **Fix:** use the escalation's actual fallback attempt range and all successors.

### BUG-94: Fallback capacity and phase are misreported
- **Where:** `bootstrap/observation.ts`. **Found:** 10 review 1.
- **What happens:** started/released attempts ignore successors, and a winning successor leaves the phase `admitted`.
- **Fix:** collect all attempts and complete the phase on fallback success.

### BUG-95: Fallback session revision prompt is misleading
- **Where:** `bootstrap/worker.ts`. **Found:** 10 review 1.
- **What happens:** later fallback attempts are told the ordinary revision limit and planned pass when they have tries left.
- **Fix:** use ordinary revision wording except after ladder exhaustion.

### BUG-96: Fallback implementation leftovers
- **Where:** `bootstrap/worker.ts`, `bootstrap/ladder-runner.ts`, `bootstrap/session-store.ts`, `bootstrap/observation.ts`. **Found:** 10 review 1.
- **What happens:** discarded values, shallow indentation, a displaced doc comment, and duplicate collection remain.
- **Fix:** delete or correct the leftovers.

### BUG-97: Fallback startup test writes the error too late
- **Where:** `bootstrap/model-ladder-fallback.test.ts`. **Found:** 10 review 2.
- **What happens:** the fallback has launched before `error.json` is written, so the startup-failure branch is not exercised.
- **Fix:** fail before launch or refuse the Host tab for every trigger kind.

### BUG-98: Replaced-reviewer test leaves a root result behind
- **Where:** `bootstrap/model-ladder-fallback.test.ts`. **Found:** 10 review 2.
- **What happens:** the first reviewer's failure result lets the old root-key lookup pass.
- **Fix:** crash it without saving a result.

### BUG-99: Recovered finished fallback stays needs-attention
- **Where:** `bootstrap/recovery.ts`. **Found:** 10 review 2.
- **What happens:** failure-trigger handoff assessment ignores a saved fallback result or disposition.
- **Fix:** report completion before claiming state.

### BUG-100: Failure-trigger redelivery has no retry bounds
- **Where:** `bootstrap/recovery.ts`. **Found:** 10 review 2.
- **What happens:** repeated recovery sends unlimited wake-ups without the standard window and retry limit.
- **Fix:** apply `RETRY_WINDOW_MS` and `MAX_RETRIES`.

### BUG-101: Recovered startup error remains on escalation status
- **Where:** `bootstrap/observation.ts`, `bootstrap/succession.ts`. **Found:** 10 review 2.
- **What happens:** a later active rung inherits the earlier startup `failed` state and error.
- **Fix:** project the active rung and clear superseded errors.

### BUG-102: Fallback startup error is attributed to the reviewer
- **Where:** `bootstrap/observation.ts`. **Found:** 10 review 2.
- **What happens:** `worker_errors` names the reviewer rather than the fallback builder/persona.
- **Fix:** attribute the error to the fallback instance.

### BUG-103: Unadmitted ladder disposition uses attempt 1
- **Where:** `bootstrap/ladder-runner.ts`. **Found:** 10 review 2.
- **What happens:** the disposition filename and contained attempt id can disagree for fallback attempt 2.
- **Fix:** use `collected.root_key` for identity.

### BUG-106: Ordinary builder-ladder recovery prefers a closed root edge
- **Where:** `bootstrap/recovery.ts`, `bootstrap/repair-cleanup.ts`. **Found:** 10 review 3.
- **What happens:** when a successor owns the next attempt, both root and successor handoffs exist and retry_delivery chooses the closed root.
- **Fix:** omit or deprioritize the root edge when succession owns the attempt.

### BUG-107: Reviewer-open guard lacks a pending/error test
- **Where:** `bootstrap/observation.ts`, `bootstrap/model-ladder-fallback.test.ts`. **Found:** 10 review 3.
- **What happens:** `fbLadderStillOpen` can be replaced without failing the fallback tests.
- **Fix:** assert empty worker_errors and both nodes pending while the next rung starts.

### BUG-109: Fallback attempt scan stops at the original review limit
- **Where:** `bootstrap/ladder-state.ts`. **Found:** 10 review 4.
- **What happens:** ladder reviewers are not replaced for later fallback reviews beyond `max_revisions + 2`.
- **Fix:** extend the scan to `fallbackMaxReviewAttempt`.

### BUG-110: A dead plain reviewer strands the fallback result
- **Where:** `bootstrap/observation.ts`. **Found:** 10 review 5.
- **What happens:** after the fallback saves a result, a dead single-model reviewer leaves the run pending indefinitely without an error.
- **Fix:** report needs_attention for the unclaimed result when no ladder replacement is possible.

### BUG-111: Escalated history and graph omit fallback details
- **Where:** `bootstrap/observation.ts`. **Found:** 11 review 1.
- **What happens:** the fallback run loses its builder ladder, fallback attempts and current graph rung.
- **Fix:** include builder and fallback history before escalation projection.

### BUG-112: Rejected attempts are printed as success
- **Where:** `bootstrap/reporting.ts`. **Found:** 11 review 1.
- **What happens:** report labels disagree with the JSON outcome.
- **Fix:** print rejected and stopped_for_attention outcomes.

### BUG-113: Standing partial selects the wrong loop member
- **Where:** `bootstrap/ladder-runner.ts`, `bootstrap/model-ladder.ts`. **Found:** 11 review 1.
- **What happens:** attempt numbers repeat, so finalization selects the first member's failed attempt.
- **Fix:** identify the standing attempt by attempt or instance ID.

### BUG-114: Reviewed-builder partial stands before its verdict
- **Where:** `bootstrap/ladder-runner.ts`. **Found:** 11 review 1.
- **What happens:** the final record cannot change partial into rejected after review.
- **Fix:** publish review first and finalize only for the verdict.

### BUG-115: Graph combines models and rungs from different attempts
- **Where:** `bootstrap/observation.ts`. **Found:** 11 review 1.
- **What happens:** standing-attempt final records pair the wrong model with rung numbers.
- **Fix:** derive all fields from the final record and its rung.

### BUG-116: Damaged final results are reported as success
- **Where:** `bootstrap/observation.ts`. **Found:** 11 review 1.
- **What happens:** an unreadable result produces a successful report.
- **Fix:** distinguish missing from unreadable and withhold damaged results.

### BUG-117: Transition reasons can describe the wrong succession
- **Where:** `bootstrap/model-ladder.ts`. **Found:** 11 review 1.
- **What happens:** successful reviewer passes and replacement successions get misleading reasons.
- **Fix:** use succession trigger reasons and omit same-agent pass reasons.

### BUG-118: Loop attempt numbers repeat
- **Where:** `bootstrap/model-ladder.ts`, `bootstrap/reporting.ts`. **Found:** 11 review 1.
- **What happens:** middle nodes and reviewers have indistinguishable attempt numbers.
- **Fix:** add attempt or instance identity and a running number.

### BUG-119: Standing-attempt fields lack loop coverage
- **Where:** `bootstrap/model-ladder-run.test.ts`. **Found:** 11 review 1.
- **What happens:** wrong standing fields and review-loop behavior can escape tests.
- **Fix:** assert every field and add middle-node and reviewer cases.

### BUG-120: Vertical ladder truncation is inconsistent
- **Where:** `bootstrap/graph-view.ts`. **Found:** 11 review 1.
- **What happens:** some rows retain ladder details while other names are shortened.
- **Fix:** accept per-row behavior or coordinate graph-wide truncation.

### BUG-121: Waiting-for-next-agent field is never drawn
- **Where:** `bootstrap/graph-view.ts`, `bootstrap/graph-widget.ts`. **Found:** 11 review 1.
- **What happens:** an unused graph field remains dead data.
- **Fix:** draw it or remove it.

### BUG-122: No-result report entries are duplicated
- **Where:** `bootstrap/observation.ts`. **Found:** 11 review 1.
- **What happens:** the two copies can report the same node differently.
- **Fix:** use one helper alongside the damaged-result fix.

### BUG-123: Loop success projection is too broad
- **Where:** `bootstrap/model-ladder.ts`. **Found:** 11 review 2.
- **What happens:** unreachable loop members can inherit a reviewer's or middle node's earlier success.
- **Fix:** restrict it to a builder's approved partial.

### BUG-124: Rejected-then-unreachable loses final failure
- **Where:** `bootstrap/model-ladder.ts`. **Found:** 11 review 2.
- **What happens:** ordinary rejected work becomes exhausted and loses its unreachable final record.
- **Fix:** preserve previous behavior except for reviewed partials.

### BUG-125: Partial review offer uses builder numbering
- **Where:** `bootstrap/ladder-runner.ts`. **Found:** 11 review 2.
- **What happens:** earlier builder failures make the offered review number mismatch the reviewer's wait.
- **Fix:** use the worker's next review number and pairing calculation.

### BUG-126: Rejected single-model fallback is printed as success
- **Where:** `bootstrap/observation.ts`. **Found:** 11 review 2.
- **What happens:** fallback text ignores the reviewer's rejection.
- **Fix:** include review outcome in attempt classification.

### BUG-127: Partial waits for review look broken
- **Where:** `bootstrap/observation.ts`. **Found:** 11 review 2.
- **What happens:** the dispatcher temporarily reports a connection error and the wrong rung.
- **Fix:** project waiting-for-review state and the standing partial attempt.

### BUG-128: Single-model builder can hide fallback ladder history
- **Where:** `bootstrap/observation.ts`. **Found:** 11 review 2.
- **What happens:** a fallback ladder gets no history or graph badge without a builder ladder.
- **Fix:** project history from the active fallback ladder.

### BUG-129: Old attempt list mixes fallback state and summary
- **Where:** `bootstrap/observation.ts`. **Found:** 11 review 2.
- **What happens:** the older report contradicts the new climb after fallback.
- **Fix:** tie state to the listed attempt.

### BUG-130: Fallback rejection changes terminal settlement
- **Where:** `bootstrap/observation.ts`. **Found:** 11 review 4.
- **What happens:** rejected fallbacks alter node state or leave nonterminal settled runs; finalized ladder builders are omitted from settled attention.
- **Fix:** restrict the new branches to fallback ladders and count settled builders.

### BUG-131: Review-loop partial docs omit verdict outcomes
- **Where:** `bootstrap/README.md`, `bootstrap/HOST.md`. **Found:** 11 review 5.
- **What happens:** approved and rejected partial outcomes are undocumented.
- **Fix:** document the verdict and ended_unreachable behavior.

### BUG-132: Ticket note names obsolete standing fields
- **Where:** `.scratch/model-ladders/issues/11-see-the-climb-in-the-graph-and-reports.md`. **Found:** 11 review 5.
- **What happens:** notes say standing_attempt instead of the current attempt and instance IDs.
- **Fix:** update the note.

### BUG-133: Duplicate builder review fallback is untested
- **Where:** `bootstrap/ladder-state.ts`. **Found:** 11 review 5.
- **What happens:** removing reviewAttemptForBuilder leaves ladder tests green.
- **Fix:** remove the duplicate lookup or test unpaired builders.

### BUG-134: Authority can change during preflight
- **Where:** `bootstrap/succession.ts`. **Found:** 12 review 1.
- **What happens:** an agent can launch after its managing session loses authority.
- **Fix:** preflight, recheck authority, then write launching.

### BUG-135: Rejected factory ladder has damaged exhaustion request
- **Where:** `bootstrap/observation.ts`. **Found:** 12 review 1.
- **What happens:** ladder exhaustion reason is unknown and unanswerable.
- **Fix:** record for ticket 13 exhaustion handling.

### BUG-136: Settlement guards lack deciding-case tests
- **Where:** `bootstrap/factory-model-ladder.test.ts`. **Found:** 12 review 1.
- **What happens:** removing authority, final record, phase and ownership guards leaves tests green.
- **Fix:** add one case per deciding guard.

### BUG-137: Unreachable succession authority catch
- **Where:** `bootstrap/succession.ts`. **Found:** 12 review 1.
- **What happens:** catch handles an authority error no current path throws.
- **Fix:** remove it or make authority check reachable.

### BUG-138: Exited write owner cannot be cleared
- **Where:** `bootstrap/factory-settlement.ts`. **Found:** 12 review 1.
- **What happens:** a plain crashed factory node retains write ownership.
- **Fix:** clear positively exited ownership or correct the doc.

### BUG-139: Earlier ladder successors retain write ownership
- **Where:** `bootstrap/ladder-runner.ts`. **Found:** 12 review 2.
- **What happens:** only the latest successor is released, blocking factory settlement after an earlier agent owns writes.
- **Fix:** release every succession record.

### BUG-140: Mixed failure-rejection exhaustion request is unanswerable
- **Where:** `bootstrap/observation.ts`. **Found:** 12 review 2.
- **What happens:** failure-reject-failure produces a missing-assignment request.
- **Fix:** add to ticket 13 Notes and test that shape.

### BUG-141: Host outage hides Direct ladder status
- **Where:** `bootstrap/succession.ts`. **Found:** 12 review 2.
- **What happens:** repeated preflight failures make every status call throw.
- **Fix:** retain committed and report a cleanup/worker error.

### BUG-142: Uncertain-succession settlement branch is untested
- **Where:** `bootstrap/observation.ts`, `bootstrap/factory-model-ladder.test.ts`. **Found:** 12 review 2.
- **What happens:** removing the branch leaves all tests green.
- **Fix:** assert the uncertain succession is named when it is the sole blocker.

### BUG-143: Host outage leaves no waiting status warning
- **Where:** `bootstrap/succession.ts`, `bootstrap/observation.ts`. **Found:** 12 review 3.
- **What happens:** status returns normally but omits the preflight error while waiting.
- **Fix:** show a warning without changing factory settlement.

### BUG-144: Recovered Host error remains on succession
- **Where:** `bootstrap/succession.ts`. **Found:** 12 review 3.
- **What happens:** successful retry retains old error and accumulates cleanup notes.
- **Fix:** clear error and deduplicate the note on launch.

### BUG-145: Non-ladder restart-skipped attention item
- **Where:** `factory/settlement.ts`. **Found:** 13 review 1.
- **What happens:** every exhausted review loop adds a second attention item.
- **Fix:** limit to ladder exhaustion or document the behavior.

### BUG-146: Duplicate factory and viewer ladder exhaustion decisions
- **Where:** `bootstrap/observation.ts`, `factory/viewer/requests.ts`. **Found:** 13 review 1.
- **What happens:** near-identical ladder logic can diverge.
- **Fix:** share the decision in `bootstrap/ladder-exhaustion.ts`.

### BUG-147: Ladder requests recognized by question wording
- **Where:** `factory/inspection.ts`, `factory/requests.ts`. **Found:** 13 review 1.
- **What happens:** rewording silently changes attention and Restart behavior.
- **Fix:** use an explicit field or shared helper.

### BUG-148: Inconsistent cap label
- **Where:** `bootstrap/worker.ts`, `bootstrap/node-runner.ts`. **Found:** 13 review 1.
- **What happens:** the same cap is named with and without its source.
- **Fix:** use the run-budget helper label.

### BUG-149: Review finalization error misnamed as builder result
- **Where:** `bootstrap/ladder-state.ts`. **Found:** 13 review 2.
- **What happens:** a corrupt review finalization is reported as an unusable builder result.
- **Fix:** give finalization its own error handling.

### BUG-150: Viewer unreachable-builder guard lacks coverage
- **Where:** `bootstrap/factory-ladder-exhaustion.test.ts`, `factory/viewer/requests.ts`. **Found:** 13 review 2.
- **What happens:** factory-only assertions miss the viewer guard, last-attempt and rung-drift guards.
- **Fix:** add deciding viewer, summary and tampered-record tests.

### BUG-151: Restart report ignores ladder attempts
- **Where:** `factory/viewer/attempt-resolution.ts`. **Found:** 13 review 3.
- **What happens:** restart evidence is unreadable after a ladder succeeds and reports the wrong node failure.
- **Fix:** resolve the ladder final's speaking attempt.

### BUG-152: Loop-finalized guard lacks accepted-partial coverage
- **Where:** `bootstrap/factory-ladder-exhaustion.test.ts`. **Found:** 13 review 3.
- **What happens:** removing the no-reviewer-result check leaves tests green.
- **Fix:** test allow-partial approval followed by reviewer failure.

### BUG-153: Live viewer misreads working ladder replacements
- **Where:** `factory/viewer/attempt-resolution.ts`. **Found:** 13 review 4.
- **What happens:** healthy replacements appear uncertain or contradictory during work.
- **Fix:** defer viewer display to ticket 15; use current replacement state.

### BUG-154: Replacement error-file guard lacks loop coverage
- **Where:** `factory/viewer/attempt-resolution.ts`, `bootstrap/factory-ladder-exhaustion.test.ts`. **Found:** 13 review 5.
- **What happens:** using the root error file only fails tests outside review loops.
- **Fix:** cover a replacement reviewer or middle node in iteration 1.

### BUG-155: Restart report ignores successful fallback
- **Where:** `factory/viewer/attempt-resolution.ts`. **Found:** 14 review 1.
- **What happens:** build is reported failed after the fallback completed it.
- **Fix:** resolve the builder to the fallback outcome.

### BUG-156: Uncertain live fallback raises exhaustion
- **Where:** `bootstrap/ladder-exhaustion.ts`. **Found:** 14 review 1.
- **What happens:** uncertain fallback still running has an answerable request.
- **Fix:** raise nothing until stopped or loop finalized.

### BUG-157: Fallback launch and settlement guards lack tests
- **Where:** `bootstrap/observation.ts`, `bootstrap/factory-requests.ts`, `bootstrap/planning.ts`. **Found:** 14 review 1.
- **What happens:** removing ownership, detached, phase, definition or plan checks leaves suites green.
- **Fix:** add focused evidence and tampered-definition cases.

### BUG-158: Recent completion can make Restart unreadable
- **Where:** `factory/viewer/attempt-resolution.ts`. **Found:** 14 review 1.
- **What happens:** stale working progress causes Progress attempt mismatch after settlement.
- **Fix:** write completed progress immediately or accept older completed attempt progress.

### BUG-159: Viewer omits builder attempts after fallback
- **Where:** `factory/viewer/attempt-resolution.ts`. **Found:** 14 review 2.
- **What happens:** only fallback attempts remain in builder history.
- **Fix:** defer ladder/fallback viewer history to ticket 15.

### BUG-160: Fallback displays attempt beyond maximum
- **Where:** `factory/viewer/attempt-resolution.ts`. **Found:** 14 review 2.
- **What happens:** node shows fallback attempt 3 of 2.
- **Fix:** defer viewer display to ticket 15.

### BUG-161: Ladder fallback failure missing from request
- **Where:** `bootstrap/observation.ts`, `factory/viewer/requests.ts`. **Found:** 14 review 2.
- **What happens:** request names builder rungs and fallback handoff but not fallback failure.
- **Fix:** include fallback persona and reason.

### BUG-162: Fallback exhaustion and launch guards lack tests
- **Where:** `bootstrap/observation.ts`, `bootstrap/ladder-exhaustion.ts`, `bootstrap/succession.ts`. **Found:** 14 review 2.
- **What happens:** several conditions survive independent removal.
- **Fix:** add deciding finalized-uncertain, corrupt-record and durable-launch tests.

### BUG-163: BUG-158 uses stale line number
- **Where:** `BUGS.md`. **Found:** 14 review 2.
- **What happens:** progress mismatch line moved.
- **Fix:** refer to `resolveSharedNodeContext`.

### BUG-164: Corrupt escalation can clear while fallback lives
- **Where:** `bootstrap/observation.ts`. **Found:** 14 review 3.
- **What happens:** unreadable escalation drops live fallback from resume risk.
- **Fix:** scan live workers even when either record is unreadable.

### BUG-165: Cancelled fallback exit guard lacks test
- **Where:** `bootstrap/observation.ts`, `bootstrap/factory-persona-fallback.test.ts`. **Found:** 14 review 3.
- **What happens:** several fallback finalization and liveness guards survive removal.
- **Fix:** test saved outcome without ready record; test or remove the rest.

### BUG-166: Ladder graph omits duration
- **Where:** `factory/viewer/assets/app.js`. **Found:** 15 review 1.
- **What happens:** ladder nodes no longer show runtime duration.
- **Fix:** preserve duration independently of ladder line/narrow layout or correct docs.

### BUG-167: Display and payload guards lack tests
- **Where:** `factory/viewer/live.ts`, `factory/viewer/metrics.ts`, `factory/telemetry.ts`, `factory/viewer/assets/style.css`. **Found:** 15 review 1.
- **What happens:** payload scrubbing, missing-final metrics and narrow-layout hiding survive removal.
- **Fix:** add real-file payload and deciding tests.

### BUG-168: Approved early fallback leaves builder waiting
- **Where:** `factory/viewer/attempt-resolution.ts`. **Found:** 15 review 1.
- **What happens:** finalized approved fallback does not update builder status.
- **Fix:** use fallback/finalization instance for speaker state.

### BUG-169: No-ladder factory reports damaged evidence
- **Where:** `factory/telemetry.ts`. **Found:** 15 review 1.
- **What happens:** healthy factory says model-ladder evidence unavailable.
- **Fix:** omit section or say no ladders used.

### BUG-170: Selected panel truncates model names
- **Where:** `factory/viewer/assets/app.js`. **Found:** 15 review 1.
- **What happens:** selected-node model row shortens to 22 characters.
- **Fix:** show full name in selected panel.

### BUG-171: Fallback retry metric test has invalid verdict fixture
- **Where:** `bootstrap/model-ladder-metrics-viewer.test.ts`, `factory/telemetry.ts`. **Found:** 15 review 2.
- **What happens:** approved/finished mutation survives because review verdict fixture is damaged.
- **Fix:** use valid blocker rejection and approving cases.

### BUG-172: Narrow CSS mutation can match another rule
- **Where:** `factory/viewer/assets/app.js`, `factory/viewer/assets/style.css`. **Found:** 15 review 2.
- **What happens:** regular expression runs into a later display:none.
- **Fix:** limit match to the one rule.

### BUG-173: Crash mislabeled in progress
- **Where:** `factory/viewer/assets/app.js`. **Found:** 15 review 2.
- **What happens:** every attempt without outcome says in progress.
- **Fix:** use in progress only for pending/waiting/running.

### BUG-174: No-ladders wording hides unreadable runs
- **Where:** `factory/telemetry.ts`. **Found:** 15 review 2.
- **What happens:** corrupt manifests disappear from the report and Stats page.
- **Fix:** include runs_without_evidence and reasons.

### BUG-175: Long model and duration overflow graph box
- **Where:** `factory/viewer/assets/app.js`. **Found:** 15 review 2.
- **What happens:** combined ladder text exceeds 220px.
- **Fix:** shorten model further or move duration.

### BUG-176: New viewer states undocumented
- **Where:** `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md`, `docs/factory-web-viewer.md`. **Found:** 15 review 2.
- **What happens:** not_applicable and absent ladder outcome are undocumented.
- **Fix:** document both states.

### BUG-177: Stopped ladder names next model that never ran
- **Where:** `factory/viewer/attempt-resolution.ts`. **Found:** 15 review 3.
- **What happens:** final failed attempt displays the unlaunched next rung.
- **Fix:** show displayed attempt's slot unless it has no outcome.

### BUG-178: Same-agent retry briefly damaged and incomplete history
- **Where:** `factory/viewer/attempt-resolution.ts`. **Found:** 15 review 3.
- **What happens:** stale earlier progress throws and recovery ignores replacements.
- **Fix:** accept earlier same-agent progress and scan fallback/replacement names.

### BUG-179: Stats readable-runs sentence lacks test
- **Where:** `factory/viewer/assets/app.js`. **Found:** 15 review 3.
- **What happens:** replacing Stats condition hides unreadable runs without failing tests.
- **Fix:** render not_applicable with unavailable reason.

### BUG-180: Opt-in live ladder check deadlocks and reads wrong result shape
- **Where:** `bootstrap/model-ladder-live.test.ts`. **Found:** 16 review 1.
- **What happens:** startup waits for a record no command produces; completion fields are nested under result.
- **Fix:** use workerStartupMessages and read WorkerCompletion.result.

### BUG-181: GRAPH-SPEC and README limits retain old ladder assumptions
- **Where:** `GRAPH-SPEC.md`, `bootstrap/README.md`. **Found:** 16 review 1.
- **What happens:** attempt limits, fallback exhaustion, loop failures and defaults are documented incorrectly.
- **Fix:** correct all ladder limit passages.

### BUG-182: Ticket 16 status and results are stale
- **Where:** `.scratch/model-ladders/issues/16-acceptance-run-and-docs-sweep.md`. **Found:** 16 review 1.
- **What happens:** sandbox results and unticked boxes contradict done status.
- **Fix:** record real results and accurate boxes.

### BUG-183: Release notes omit quota and concurrency limits
- **Where:** `bootstrap/RELEASE-NOTES.md`. **Found:** 16 review 1.
- **What happens:** plain-text Codex quota limits known gaps and exclusive ladder checkout.
- **Fix:** list all three limits.

### BUG-184: Loop partial and standing attempt docs are stale
- **Where:** `bootstrap/README.md`, `bootstrap/HOST.md`, ticket 11 notes. **Found:** 16 review 1.
- **What happens:** BUG-131 remains open and BUG-132 uses old field names.
- **Fix:** document review outcomes and correct standing attempt fields.

### BUG-185: Story 20 lacks service-level ladder test
- **Where:** ticket 16 traceability list. **Found:** 16 review 1.
- **What happens:** refused completion stopping without accepted result is only covered by pure rules tests.
- **Fix:** assert a second attempt starts on the same rung.

### BUG-186: Skill guide omits two stale ladder passages
- **Where:** ticket 16 stale skill item 1, Nix home-manager source. **Found:** 16 review 1.
- **What happens:** max_total_attempts decision restriction and immediate loop stopping remain.
- **Fix:** correct both passages and record source.

### BUG-187: Clearance test can leave fake delegate processes
- **Where:** `bootstrap/factory-clearance.test.ts`. **Found:** 16 review 1; predates ticket 16.
- **What happens:** fake delegate process group survives cleanup.
- **Fix:** kill process group and assert it is gone.

### BUG-188: Live check sends startup before launch response
- **Where:** `bootstrap/model-ladder-live.test.ts`. **Found:** 16 review 2.
- **What happens:** worker discards startup input until launch settles.
- **Fix:** wait for id:launch stdout before sending startup message.

### BUG-189: Run budget exhaustion wrongly claims fallback runs
- **Where:** `bootstrap/README.md`, `GRAPH-SPEC.md`. **Found:** 16 review 2.
- **What happens:** max_total_attempts exhaustion is conflated with revision exhaustion.
- **Fix:** reserve fallback-first for loop/ladder limits; run budget goes to on_exhausted.

### BUG-190: Partial finalization ignores declared fallback
- **Where:** `bootstrap/README.md`, `bootstrap/HOST.md`. **Found:** 16 review 2.
- **What happens:** bullet says reviewer always finalizes partial instead of ladder fallback.
- **Fix:** add when no decision.fallback is declared.

### BUG-191: Release notes cite untracked bug numbers
- **Where:** `bootstrap/RELEASE-NOTES.md`. **Found:** 16 review 2.
- **What happens:** BUG-08 and BUG-09 are not accessible to readers.
- **Fix:** drop bug numbers.

### BUG-192: Ticket 16 awaits final live result
- **Where:** `.scratch/model-ladders/issues/16-acceptance-run-and-docs-sweep.md`. **Found:** 16 review 2.
- **What happens:** live check box and results remain from failed round 1.
- **Fix:** record passing live run and final suite results.

### BUG-193: Ticket 16 final passing results not recorded
- **Where:** `.scratch/model-ladders/issues/16-acceptance-run-and-docs-sweep.md`. **Found:** 16 review 3.
- **What happens:** live-check box unticked and status ready-for-review after passing review.
- **Fix:** record round 3 results and done status.

### BUG-195: Release notes still list fixed quota-detection gaps
- **Where:** `bootstrap/RELEASE-NOTES.md` ("Quota-error detection gaps"). **Found:** 17 review 1.
- **What happens:** it says that Codex plain-text usage limits and a `code` repeating the HTTP status are not classified; ticket 17 changes both.
- **Fix:** remove or correct the entry once BUG-08 is fully fixed.

### BUG-197: Clearing of some saved cleanup errors has no test
- **Where:** `bootstrap/repair-cleanup.ts` (`isCleanupErrorForEntries`). **Found:** 17 review 4.
- **What happens:** a subset close drops saved `Node successions:`, `Checkout observation cleanup failed:` and fallback close errors so that a successful retry clears them. No test covers this; if it broke, those errors would stay until a full cleanup.
- **Fix:** test that a successful subset retry clears each one, including the fallback error when only the reviewer is selected.

### BUG-201: Duplicate surviving-process-group hold block in the node runner
- **Where:** `bootstrap/node-runner.ts` (the two restart orphan branches). **Found:** parallel-01 review 1.
- **What happens:** the same 15-line `holdCheckoutObservationForSurvivingProcessGroup` call is written twice, so the branches can drift apart.
- **Fix:** move it to one local helper.

### BUG-202: Nothing tells the operator how to release an unusable process-group hold
- **Where:** `bootstrap/repair-cleanup.ts` (`formatKeptHoldNote`, "unusable process group record" cleanup error), `bootstrap/README.md`. **Found:** parallel-01 review 3.
- **What happens:** when a restarted runner finds a corrupt `.pgid.json` and no earlier lease names the process group, the checkout stays blocked until the operator confirms the process stopped, removes that file and runs a full cleanup. A subset cleanup keeps the hold. The cleanup error, the kept-hold note and the docs do not name these steps.
- **Fix:** name the file and the steps in the error and the note, and document them beside the uncertain-writer rule.

### BUG-203: Leftover parameters and a stale comment in the checkout observation policy
- **Where:** `bootstrap/checkout-observation.ts` (`checkoutObservationModeFor`, `shouldHoldCheckoutOnNormalSuccession`, the comment on `nodeCooperationGroup`). **Found:** parallel-02 review 1.
- **What happens:** the policy now reads only `lanes` and `write_scope_mode`, but its types still ask for run, succession and review-plan fields. The comment still says a loop with any ladder shares a checkout hold, which is now true only in exclusive modes.
- **Fix:** trim the types and correct the comment.

### BUG-204: Hard-to-read hold decision in subset cleanup
- **Where:** `bootstrap/checkout-observation.ts` (`keepGroup` in `releaseCheckoutObservationRun`). **Found:** parallel-02 review 1.
- **What happens:** a nested ternary with an inline function and try/catch decides whether a hold survives. It behaves correctly, but it is safety logic and easy to break.
- **Fix:** move it to a named helper.

### BUG-205: A cleared persona-fallback hold can return if its handoff record is damaged
- **Where:** `bootstrap/succession.ts` (contradiction branch in `advanceSuccession`; `escalationToState` has no settled flag). **Found:** parallel-02 review 2, reproduced by editing the offer file.
- **What happens:** after single-node cleanup clears the hold of an uncertain fallback, a mismatched offer makes the next succession in the run place it again. New work on the checkout waits until another cleanup.
- **Fix:** record settlement on the escalation too, as `checkout_hold_settled` does for successions.

### BUG-206: The settlement guards in cleanup have no test
- **Where:** `bootstrap/repair-cleanup.ts` (`closeOwnedEntries`: `stillHeld`, `readyStopped`, `subsetInstanceIds`). **Found:** parallel-02 review 2, by removing each one.
- **What happens:** the behaviour is correct today, but removing any of the three leaves the related tests passing. They keep a live writer from being marked settled.
- **Fix:** test cleanup of a node while its writer is alive and after it stops, on the first and second try.

### BUG-221: Recovery of a command or delegate Node cannot resume after a crash in the middle
- **Where:** `bootstrap/repair-cleanup.ts` (`recoverFactoryNodeHold`). **Found:** parallel-03 review 6, by releasing the hold and then calling recovery.
- **What happens:** `<instance_id>.hold-recovered.json` is written only after the hold is released. If the session dies in between, a second `/factory recover-node` is refused with "no uncertain checkout hold", the Node stays `needs_attention`, and the Run needs `/factory clear`. Nothing unsafe happens and siblings can continue.
- **Fix:** write the marker after the terminals are verified closed but before releasing the hold, and test resuming from there.
- **Also:** in `bootstrap/checkout-observation.ts`, the comment for `hasNoProcessIdUncertainHold` now sits above `checkoutObservationNoPidHoldRunIds`.

### BUG-224: Documents still say "verification evidence" where the glossary now says "Check evidence"
- **Where:** `bootstrap/README.md`, the Non-convergence entry in `GLOSSARY.md`. **Found:** status performance review 1 (2026-12-30).
- **What happens:** the older wording remains beside the new term.
- **Fix:** align those passages, or list "verification evidence" under _Avoid_.

### BUG-225: The visibility-or-plain status read is written out three times
- **Where:** `bootstrap/repair-cleanup.ts`. **Found:** status performance review 1 (2026-12-30).
- **What happens:** `allowMissingSessionForVisibility ? deps.readStatusForVisibility(...) : deps.readStatus(...)` is repeated.
- **Fix:** extract one helper.

### BUG-226: Status wrappers pass a long run of positional arguments
- **Where:** `bootstrap/lifecycle.ts`, `bootstrap/repair-cleanup.ts`, `bootstrap.ts`. **Found:** status performance review 1 (2026-12-30).
- **What happens:** callers write `statusWithCleanup(taskId, cwd, undefined, undefined, true, { assessCheckout: true })`.
- **Fix:** move the visibility flag, and ideally `signal`, into the options object.

### BUG-227: The records-only lane reader claims more than it returns
- **Where:** `laneRecordError` in `bootstrap/lanes.ts`. **Found:** status performance review 1 (2026-12-30).
- **What happens:** its reader returns `{}` for valid and missing records alike, though its type promises `record` and `missing`, so the other results of `readLaneRecords` are unsafe on this path. Only `errors` is used today.
- **Fix:** give the validating reader an error-only type, or say so in a comment.

### BUG-228: `riskLaneParams` hides the parameter type's name
- **Where:** `bootstrap/observation.ts`. **Found:** status performance review 1 (2026-12-30).
- **What happens:** it returns `Parameters<typeof assessRiskLane>[0]`.
- **Fix:** export `LaneAssessmentParams` and use it.

### BUG-229: A local import sits above the built-in ones
- **Where:** `bootstrap/lifecycle.ts`. **Found:** status performance review 1 (2026-12-30).
- **What happens:** the `record-cache.ts` import is out of the file's usual order.
- **Fix:** move it below the `node:` imports.

### BUG-230: The "opens no checkout files" tests have no positive control
- **Where:** `bootstrap/status-assessment.test.ts`. **Found:** status performance review 1 (2026-12-30).
- **What happens:** if the `fs` mocks stopped intercepting, the empty-list assertions would still pass.
- **Fix:** also assert that a call with `assessCheckout: true` does open `src`.

### BUG-231: Another copy of the module stub block
- **Where:** `bootstrap/status-assessment.test.ts`. **Found:** status performance review 1 (2026-12-30).
- **What happens:** it repeats the `registerHooks` stubs for typebox and the Pi packages, as many test files do.
- **Fix:** share them from `test-support/` when next touched.

### BUG-232: Direction requests miss the apply provenance schema check
- **Where:** `bootstrap/factory-requests.ts`. **Found:** factory daemon ticket 08 review 1.
- **Fix (implemented):** refuse v20 stores missing `factory_apply_publications` in `requestVersion`.

### BUG-233: Direction and alignment docs name the previous storage version
- **Where:** `docs/factory-direction.md` and `docs/factory-alignment-roadmap.md`. **Found:** factory daemon ticket 08 review 1.
- **Fix (implemented):** update the current version to v20.

### BUG-234: `/factory discard` offers factories this session does not manage
- **Where:** `bootstrap.ts` (`/factory discard` zero-arg picker). **Found:** ticket 09 review 1 (F1). **Owner:** none yet.
- **What happens:** `/factory discard` with no arguments includes factories managed by the daemon or another session (or unmanaged factories); `verify_manager` refuses only after the factory is chosen, and such a factory also prevents skipping the factory list when only one manageable factory has removable work.
- **Fix:** consider marking management ownership in the picker or filtering to factories this session manages.

### BUG-235: `/factory discard` silently drops uninspectable factories when another has work
- **Where:** `bootstrap.ts` (`/factory discard` zero-arg picker). **Found:** ticket 09 review 1 (F2). **Owner:** none yet.
- **What happens:** factories whose inspection throws are counted and mentioned only when zero factories have removable work; if at least one other factory has work, skipped factories are omitted silently.
- **Fix:** mention skipped uninspectable factories in a warning or picker note even when other candidates exist.

### BUG-237: `PI_FACTORY_RUN_MANAGER` is not stripped like the daemon variables
- **Where:** `bootstrap/launch.ts` (three strip lists), `factory/daemon.ts` (`runDaemonServe`). **Found:** one-shot run ticket 11 review 1. **Owner:** none yet.
- **What happens:** `serve` started with the variable set reports ready but attempts no member takeover and says nothing. Reach is small: Command nodes did not receive it.
- **Fix:** add it to the three lists and delete it in `serve`.

### BUG-238: The `run` refusal does not name an unresponsive daemon
- **Where:** `factory/run-manager.ts`. **Found:** one-shot run ticket 11 review 1. **Owner:** none yet.
- **What happens:** if the daemon manages the factory but misses the probe, or listens on another socket, the refusal says "a Pi session or another run".
- **Fix:** name the daemon in the text.

### BUG-240: The guide does not say that `hc` may keep running after `run`
- **Where:** `docs/factory-guide.md`. **Found:** one-shot run ticket 11 review 1. **Owner:** none yet.
- **What happens:** with no `hc` core running, `hc` starts one during preflight and it stays up after `run` exits (seen with a real `hc`).
- **Fix:** say so, for CI users.

### BUG-241: `pi-factory discard` drops the daemon's messages when the reply has data
- **Where:** `factory/cli.ts` (reply printing). **Found:** `pi-factory discard` ticket 10 review 1. **Owner:** none yet.
- **What happens:** after cancelling a running input the operator sees only JSON, not that it is not instant, that capacity stays held, or to use `pi-factory status`. `pi-factory cancel` already behaves this way.
- **Fix:** print the info messages alongside the data.

### BUG-242: The `discard` confirmation and warnings are not passed through `safeCommandText`
- **Where:** `factory/cli.ts`. **Found:** `pi-factory discard` ticket 10 review 1. **Owner:** none yet.
- **What happens:** the list is cleaned but the prompt is not. References reject C0 controls but not C1 (U+0080 to U+009F), so those could reach the terminal. Found by reading.
- **Fix:** add `discard` to the `display` condition.

### BUG-243: One `discard` refusal omits the "could not be inspected" note
- **Where:** `bootstrap.ts` (no-factory control branch). **Found:** `pi-factory discard` ticket 10 review 1. **Owner:** none yet.
- **What happens:** when only unmanaged factories have work and some factory could not be inspected, the error does not say so.
- **Fix:** include the note in that error.

### BUG-244: The stuck-run discard test accepts either exit status
- **Where:** `bootstrap/factory-daemon-discard.test.ts` (last test). **Found:** `pi-factory discard` ticket 10 review 1. **Owner:** none yet.
- **What happens:** the exit status of cancelling a run that cannot settle is not asserted.
- **Fix:** assert it.

### BUG-245: Another copy of the worker-session refusal text
- **Where:** `factory/cli.ts`. **Found:** `pi-factory discard` ticket 10 review 1. **Owner:** none yet.
- **What happens:** the same text is repeated in several places.
- **Fix:** share one constant or helper.

### BUG-246: `isDiscardChoices` does not require `attempt_id` on a running entry
- **Where:** `factory/queue.ts`. **Found:** `pi-factory discard` ticket 10 review 1. **Owner:** none yet.
- **What happens:** without one the CLI would send no pick and the daemon would treat the request as a plain input ID. Not reachable today.
- **Fix:** require it in the guard.

### BUG-247: Daemon commands call a factory managed by `pi-factory run` a "live Pi session"
- **Where:** `bootstrap.ts` (`assertDaemonManagesFactory`). **Found:** merge of one-shot run tickets 10 and 11. **Owner:** none yet.
- **What happens:** `pi-factory discard`, `stop`, `cancel` and other daemon commands refuse correctly, but advise closing that session or running `/factory` in it. The helper does not check `isManagedByRun`. Found by reading.
- **Fix:** say that a `pi-factory run` is managing the factory.

### BUG-248: `--takeover` can take a factory from a daemon whose Pi is in restart backoff
- **Where:** `factory/run.ts`, `factory/run-manager.ts`. **Found:** one-shot run ticket 13 review 1. **Owner:** none yet.
- **What happens:** with repeated crashes the daemon supervisor is alive but its Pi is not. `run --takeover` takes the daemon member over, the restarted daemon logs "Refused takeover", and the factory stays unmanaged afterwards. Without the flag the refusal recommends `--takeover` in that window. Reproduced.
- **Fix:** check the daemon lock or membership, or warn.

### BUG-249: A submit refused after `--takeover` leaves the factory released
- **Where:** `bootstrap.ts`. **Found:** one-shot run ticket 13 review 1. **Owner:** none yet.
- **What happens:** for example the same reference with a different brief; the guide says `run` refuses without changing the factory. Found by reading.
- **Fix:** validate the submit before claiming, or say what changed.

### BUG-250: The refusal after a hard kill does not name the reference needed to rejoin
- **Where:** `factory/run-manager.ts`. **Found:** one-shot run ticket 13 review 1. **Owner:** none yet.
- **What happens:** a rerun without the original `--reference` is refused with the run and input ID only.
- **Fix:** include the reference.

### BUG-251: A result lost to a closed pipe still exits 0
- **Where:** `factory/run.ts`. **Found:** one-shot run ticket 13 review 1. **Owner:** none yet.
- **What happens:** the no-op stdout `error` listener stays after `dispose()`.
- **Fix:** remove it on dispose or record the error.

### BUG-252: `finish_run` can report success without releasing
- **Where:** `bootstrap.ts` (`finish_run`). **Found:** one-shot run ticket 13 review 2. **Owner:** none yet.
- **What happens:** it takes "no longer watched" to mean already released. The watcher also unwatches when `verify_manager` throws, for example on a locked store, which would leave the factory managed by a dead process without saying so. Found by reading.
- **Fix:** check the management record, or flag the leave request.

### BUG-253: The finished-but-held stop of `run` has no test
- **Where:** `factory/run-wait.ts`, `factory/run.ts`. **Found:** one-shot run ticket 12 review 1. **Owner:** none yet.
- **What happens:** part of an acceptance criterion is proven only by reading.
- **Fix:** add a test.

### BUG-254: The "wait for it to finish before retrying" wording has no test
- **Where:** `factory/inspection.ts`. **Found:** one-shot run ticket 12 review 1. **Owner:** none yet.
- **What happens:** the test that covered it was removed because `run` now ends on that state.
- **Fix:** cover the wording at the inspection level.

### BUG-255: `--timeout` does not apply while the private manager starts
- **Where:** `factory/run.ts`, `docs/factory-guide.md`. **Found:** one-shot run ticket 12 review 1. **Owner:** none yet.
- **What happens:** startup can take up to 120 s; the guide mentions only a launch or settlement in progress.
- **Fix:** apply the timeout, or say so in the guide.

### BUG-256: A Restart that cannot start is treated as if nothing ran
- **Where:** `factory/run.ts`. **Found:** one-shot run ticket 12 review 1. **Owner:** none yet.
- **What happens:** the comment "Nothing ran and nothing is held" is wrong after a settled first run, and by reading `run` exits 1 although a run took place.
- **Fix:** count the earlier run in the result and exit code.

### BUG-257: No test sends a signal at the `Proceed? [y/N]` prompt
- **Where:** `factory/run.ts`. **Found:** one-shot run ticket 12 review 2. **Owner:** none yet.
- **What happens:** it behaves correctly today (checked by the reviewer).
- **Fix:** add a test.

### BUG-258: An unreleased launch names only the daemon route
- **Where:** `factory/run.ts`, `factory/run-wait.ts`. **Found:** one-shot run ticket 12 review 2. **Owner:** none yet.
- **What happens:** `/factory resume` then `/factory discard` in Pi needs no daemon and is not printed.
- **Fix:** print it too, as the Direction request stop does.

### BUG-259: A join with one failed source is not counted as starved
- **Where:** `factory/run-wait.ts` (`starved`). **Found:** one-shot run ticket 12 review 3. **Owner:** none yet.
- **What happens:** with no source still able to move it counts as able to move. No effect with real nodes today.
- **Fix:** count it as starved.

### BUG-260: An ended holder with a pending request gets 15 s, not 60 s
- **Where:** `factory/run-wait.ts`. **Found:** one-shot run ticket 12 review 4. **Owner:** none yet.
- **What happens:** if its review loop fails by itself and its watcher is delayed that long, the waiting `run` exits 1 and wrongly says "it needs a person". By reading.
- **Fix:** give it the 60 s limit.

### BUG-261: The guide explains the 60 s limit only for nodes that cannot move
- **Where:** `docs/factory-guide.md`. **Found:** one-shot run ticket 12 review 4. **Owner:** none yet.
- **What happens:** the minute for an ended holder is mentioned only in the bullet above.
- **Fix:** mention both.

## Known limits (no fix requested)

- A model with no credential configured at all is rejected before the run starts, so no cause is recorded. The README says so. (03 review 1)
- While a dependent is still waiting, `bootstrap_report` refuses to save a report after a model failure. (03 review 1)
- Ladder nodes hold the checkout exclusively, so they do not run in parallel with other nodes. The README says so. (05 review 1)
- A command node's timeout message now names the step it waited for, including in runs without ladders. Noted in ticket 05. (05 review 5, N3)

## Already fixed

- **01:** a damaged pairing record escaping the worker's failure handling; pairing checked after the transition was published; the pairing record missing from the README.
- **02:** `uncertain` could be chained past; one corrupt chain hid the others; the successor's persona and model were not in the record digest; missing tests for a live previous process and a model mismatch; dead code and duplicate imports; a retained hold released on unreadable evidence; commit not atomic with admission; no final release of a retained hold (ticket 05); a kept hold was silent; `catch` blocks hid unrelated errors; a late dispatcher error left a checkout hold.
- **03:** report-saving rules untested; the cause missing from status on fallback attempts; the preflight limit missing from the README; a contradictory 429 counted as quota.
- **04:** project revision ceiling, staged-plan digest, `/sub` messages and the fallback's two attempts untested; unclear errors for an inline Factory persona and a huge count; GRAPH-SPEC and README wording; the loop budget formula written twice.
- **05:** a human-wait test that proved nothing; an invalid cancel record in a test; thin test coverage; a smaller Coms hop limit for later agents; automatic cleanup blocked after a climb; a missing handoff digest warning; an unreachable cleanup branch; an upstream result not re-read before settling; ticket status that overstated what was done.
- **Fixed in ticket 06 (BUG-01 to 07, 10, 16, 17):** a cancel between attempts ignored; recovery misreading a later winner; an unannounced `partial`; a silent launch failure; the two chain wait regressions; steering missing later agents; untested wait logic; the stale launch-owner file; leftover code.
- **Found and fixed within ticket 06 (BUG-24 to 40, 42, 44, 45):** minor findings from its earlier review rounds.
- **08:** BUG-12 and BUG-51 to 64, 65 to 70, 72 to 75, including blocking findings, are fixed.
- **09:** BUG-78 to 83 and all blocking findings are fixed.
- **10:** BUG-85 to 109 and all blocking findings are fixed.
- **12:** BUG-134 to 142 and all blocking findings are fixed.
- **13:** BUG-145 to 152 and all blocking findings are fixed.
- **14:** BUG-155 to 162 and all blocking findings are fixed.
- **15:** BUG-166 to 176 and all blocking findings are fixed.
- **16:** BUG-180 to 193 and all blocking findings are fixed.
- **17:** BUG-18, 65 to 68, 76, 08, 09, 19, 47, 50, 194 to 197 are fixed.
- **11:** BUG-111 to 130 and all blocking findings are fixed.
- **Factory daemon ticket 08, review 1:** BUG-232 (direction-request schema check omitted the v20 apply provenance table) and BUG-233 (stale v19 references in the direction and alignment docs) are fixed.
- **Status performance review 1:** BUG-222 (inspection scanning the checkout for a waiting direction request) and BUG-223 (a remembered record skipping the symlink check) are fixed.
- **Ticket 09 review 1:** F3 (duplicate factory-list completion cache lookup in `getFactoryArgumentCompletions`) and F4 (unused `cannot_settle`/`clearance_eligible` fields on `RemovableInputEntry`) are fixed alongside S1 and S2.
- **One-shot run ticket 12:** BUG-236 (a failed inspection skipped releasing the factory after `run`) and BUG-239 (the killed-run test left a temporary directory) are fixed.
