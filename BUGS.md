# Minor findings from code reviews

Non-blocking findings from ticket reviews. Blocking findings are not listed: each was fixed before its ticket was committed.

Status is as of commit `f7cf6b8`, plus the findings from factory operations tickets 10 to 13 (BUG-236 to BUG-261), which were not rechecked when they were added, and from the factory error reporting review at `1500206` (BUG-262 to BUG-268): **75 open, 115 closed**.

Priorities:

- **P1**: wrong behaviour that a ladder run can hit today.
- **P2**: wrong behaviour in a narrower case, or a cheap fix for something that blocks the operator.
- **P3**: low impact: confusing output, missing tests, or tidiness.

## Not fixed

In priority order, highest first. "Confirmed" says whether the problem was seen in the code at the commit above, by reading it; "No" means it was not confirmed there, so check it before fixing.

| # | Priority | Bug | Problem | Kind | Confirmed |
|---|---|---|---|---|---|
| 1 | P1 | BUG-198 | Status shows the first attempt's Write scope after a ladder climbs | Behaviour | Yes |
| 2 | P2 | BUG-49 | Cancelling after an interrupted launch releases the write paths | Decision needed | No |
| 3 | P2 | BUG-110 | A dead plain reviewer strands the fallback result | Behaviour | No |
| 4 | P2 | BUG-202 | Nothing tells the operator how to release an unusable process-group hold | Messages, docs | Yes |
| 5 | P2 | BUG-11 | Some real rate limits are vetoed as context overflow | Behaviour | Yes |
| 6 | P2 | BUG-221 | Recovery of a command or delegate Node cannot resume after a crash in the middle | Behaviour | Yes |
| 7 | P2 | BUG-205 | A cleared persona-fallback hold can return if its handoff record is damaged | Behaviour | Yes |
| 8 | P2 | BUG-199 | A crashed plain agent counts as concurrent until its tab is cleaned up | Behaviour | Yes |
| 9 | P2 | BUG-248 | `--takeover` can take a factory from a daemon whose Pi is in restart backoff | Behaviour | No |
| 10 | P2 | BUG-252 | `finish_run` can report success without releasing | Behaviour | No |
| 11 | P2 | BUG-256 | A Restart that cannot start is treated as if nothing ran | Behaviour | No |
| 12 | P3 | BUG-164 | Corrupt escalation can clear while fallback lives | Behaviour | No |
| 13 | P3 | BUG-235 | `/factory discard` silently drops uninspectable factories when another has work | Behaviour | Yes |
| 14 | P3 | BUG-234 | `/factory discard` offers factories this session does not manage | Behaviour | Yes |
| 15 | P3 | BUG-41 | A cancel just after a later agent succeeded can answer `cancelled` | Behaviour | No |
| 16 | P3 | BUG-43 | Force-close can report `force_closed` when it closed nothing | Behaviour | No |
| 17 | P3 | BUG-84 | Repeating force-close reports an already closed tab | Behaviour | No |
| 18 | P3 | BUG-144 | Recovered Host error remains on succession | Behaviour | Partly |
| 19 | P3 | BUG-143 | Host outage leaves no waiting status warning | Behaviour | No |
| 20 | P3 | BUG-178 | Same-agent retry briefly damaged and incomplete history | Behaviour | No |
| 21 | P3 | BUG-177 | Stopped ladder names next model that never ran | Behaviour | No |
| 22 | P3 | BUG-153 | Live viewer misreads working ladder replacements | Behaviour | No |
| 23 | P3 | BUG-20 | Cancelling a ladder can hide that a rung was skipped | Behaviour | No |
| 24 | P3 | BUG-21 | The cap reason omits rungs skipped earlier | Behaviour | No |
| 25 | P3 | BUG-22 | Two rungs on one model repeat its name | Behaviour | No |
| 26 | P3 | BUG-15 | A second cleanup can throw | Behaviour | No |
| 27 | P3 | BUG-237 | `PI_FACTORY_RUN_MANAGER` is not stripped like the daemon variables | Behaviour | No |
| 28 | P3 | BUG-238 | The `run` refusal does not name an unresponsive daemon | Messages, docs | No |
| 29 | P3 | BUG-240 | The guide does not say that `hc` may keep running after `run` | Messages, docs | No |
| 30 | P3 | BUG-241 | `pi-factory discard` drops the daemon's messages when the reply has data | Messages, docs | No |
| 31 | P3 | BUG-242 | The `discard` confirmation and warnings are not passed through `safeCommandText` | Behaviour | No |
| 32 | P3 | BUG-243 | One `discard` refusal omits the "could not be inspected" note | Messages, docs | No |
| 33 | P3 | BUG-247 | Daemon commands call a factory managed by `pi-factory run` a "live Pi session" | Messages, docs | No |
| 34 | P3 | BUG-249 | A submit refused after `--takeover` leaves the factory released | Behaviour | No |
| 35 | P3 | BUG-250 | The refusal after a hard kill does not name the reference needed to rejoin | Messages, docs | No |
| 36 | P3 | BUG-251 | A result lost to a closed pipe still exits 0 | Behaviour | No |
| 37 | P3 | BUG-255 | `--timeout` does not apply while the private manager starts | Behaviour | No |
| 38 | P3 | BUG-258 | An unreleased launch names only the daemon route | Messages, docs | No |
| 39 | P3 | BUG-259 | A join with one failed source is not counted as starved | Behaviour | No |
| 40 | P3 | BUG-260 | An ended holder with a pending request gets 15 s, not 60 s | Behaviour | No |
| 41 | P3 | BUG-261 | The guide explains the 60 s limit only for nodes that cannot move | Messages, docs | No |
| 42 | P3 | BUG-262 | Secret scrubbing hides ordinary words after "Bearer" | Behaviour | Yes |
| 43 | P3 | BUG-263 | The Overview re-reads up to five failed inputs' Receipts on every poll | Behaviour | Yes |
| 44 | P3 | BUG-264 | Viewer and README text about failures is out of date or broken | Messages, docs | Yes |
| 45 | P3 | BUG-265 | `pi-factory status` does not show a Deleted factory's retained run | Behaviour | Yes |
| 46 | P3 | BUG-266 | Viewer does not show the Restart report when the run directory is gone | Behaviour | Yes |
| 47 | P3 | BUG-267 | The Restart report leaves out a failed command's stdout | Behaviour | Yes |
| 48 | P3 | BUG-268 | Status can print a delegate API error twice | Behaviour | Yes |
| 49 | P3 | BUG-206 | The settlement guards in cleanup have no test | Tests | No |
| 50 | P3 | BUG-154 | Replacement error-file guard lacks loop coverage | Tests | No |
| 51 | P3 | BUG-165 | Cancelled fallback exit guard lacks test | Tests | No |
| 52 | P3 | BUG-133 | Duplicate builder review fallback is untested | Tests | No |
| 53 | P3 | BUG-48 | Three fixes have no protecting test | Tests | No |
| 54 | P3 | BUG-13 | Some readers of different attempt numbers have no test | Tests | No |
| 55 | P3 | BUG-23 | The worker's forwarding of skip details is untested | Tests | No |
| 56 | P3 | BUG-179 | Stats readable-runs sentence lacks test | Tests | No |
| 57 | P3 | BUG-14 | One breakage is caught only by test timeouts | Tests | No |
| 58 | P3 | BUG-230 | The "opens no checkout files" tests have no positive control | Tests | No |
| 59 | P3 | BUG-244 | The stuck-run discard test accepts either exit status | Tests | No |
| 60 | P3 | BUG-253 | The finished-but-held stop of `run` has no test | Tests | No |
| 61 | P3 | BUG-254 | The "wait for it to finish before retrying" wording has no test | Tests | No |
| 62 | P3 | BUG-257 | No test sends a signal at the `Proceed? [y/N]` prompt | Tests | No |
| 63 | P3 | BUG-204 | Hard-to-read hold decision in subset cleanup | Tidying | Yes |
| 64 | P3 | BUG-201 | Duplicate surviving-process-group hold block in the node runner | Tidying | Yes |
| 65 | P3 | BUG-46 | The cancel branch of ladder finalizing is written twice | Tidying | No |
| 66 | P3 | BUG-203 | Leftover parameters and a stale comment in the checkout observation policy | Tidying | Yes |
| 67 | P3 | BUG-227 | The records-only lane reader claims more than it returns | Tidying | Yes |
| 68 | P3 | BUG-225 | The visibility-or-plain status read is written out three times | Tidying | Yes |
| 69 | P3 | BUG-226 | Status wrappers pass a long run of positional arguments | Tidying | Yes |
| 70 | P3 | BUG-228 | `riskLaneParams` hides the parameter type's name | Tidying | Yes |
| 71 | P3 | BUG-229 | A local import sits above the built-in ones | Tidying | Yes |
| 72 | P3 | BUG-231 | Another copy of the module stub block | Tidying | Yes |
| 73 | P3 | BUG-224 | Documents still say "verification evidence" where the glossary now says "Check evidence" | Tidying | Yes |
| 74 | P3 | BUG-245 | Another copy of the worker-session refusal text | Tidying | No |
| 75 | P3 | BUG-246 | `isDiscardChoices` does not require `attempt_id` on a running entry | Tidying | No |

## Details of bugs not fixed

In the same order as the table.

### P1

#### BUG-198: Status shows the first attempt's Write scope after a ladder climbs
- **Where:** `bootstrap/observation.ts` (write-scope loop in `observeRunStatus`, which reads the root instance's attempt). **Found:** parallel-01 review 1.
- **What happens:** a node whose first attempt ran alone and whose replacement was `unknown` is shown as `clean` and `attributable: true`, with the first attempt's changed paths. The replacement's own record is correct but not shown. Existed before parallel ladders, but overlap now makes it misleading.
- **Fix:** for a climbed node, show the latest attempt's assessment, or one per attempt.

### P2

#### BUG-49: Cancelling after an interrupted launch releases the write paths
- **Where:** `cancelUnfinishedLadder` in `bootstrap/repair-cleanup.ts`. **Found:** 06 review 5.
- **What happens:** if the dispatcher died mid-launch or mid-stop, a cancel turns `needs_attention` into `cancelled` and releases the paths. Before ticket 06 the hold was kept.
- **Open decision:** document it as intended, or keep the hold.

#### BUG-110: A dead plain reviewer strands the fallback result
- **Where:** `bootstrap/observation.ts`. **Found:** 10 review 5.
- **What happens:** after the fallback saves a result, a dead single-model reviewer leaves the run pending indefinitely without an error.
- **Fix:** report needs_attention for the unclaimed result when no ladder replacement is possible.

#### BUG-202: Nothing tells the operator how to release an unusable process-group hold
- **Where:** `bootstrap/repair-cleanup.ts` (`formatKeptHoldNote`, "unusable process group record" cleanup error), `bootstrap/README.md`. **Found:** parallel-01 review 3.
- **What happens:** when a restarted runner finds a corrupt `.pgid.json` and no earlier lease names the process group, the checkout stays blocked until the operator confirms the process stopped, removes that file and runs a full cleanup. A subset cleanup keeps the hold. The cleanup error, the kept-hold note and the docs do not name these steps.
- **Fix:** name the file and the steps in the error and the note, and document them beside the uncertain-writer rule.

#### BUG-11: Some real rate limits are vetoed as context overflow
- **Where:** `bootstrap/model-failure.ts` (`OVERFLOW_WORDING`). **Found:** 03 review 3. **Owner:** none yet (ticket 07 left it on purpose).
- **What happens:** "too many tokens per minute" or "daily token limit exceeded" record no cause. This errs on the safe side.
- **Fix:** skip the three generic patterns when the code is a recognised quota code.

#### BUG-221: Recovery of a command or delegate Node cannot resume after a crash in the middle
- **Where:** `bootstrap/repair-cleanup.ts` (`recoverFactoryNodeHold`). **Found:** parallel-03 review 6, by releasing the hold and then calling recovery.
- **What happens:** `<instance_id>.hold-recovered.json` is written only after the hold is released. If the session dies in between, a second `/factory recover-node` is refused with "no uncertain checkout hold", the Node stays `needs_attention`, and the Run needs `/factory clear`. Nothing unsafe happens and siblings can continue.
- **Fix:** write the marker after the terminals are verified closed but before releasing the hold, and test resuming from there.
- **Also:** in `bootstrap/checkout-observation.ts`, the comment for `hasNoProcessIdUncertainHold` now sits above `checkoutObservationNoPidHoldRunIds`.

#### BUG-205: A cleared persona-fallback hold can return if its handoff record is damaged
- **Where:** `bootstrap/succession.ts` (contradiction branch in `advanceSuccession`; `escalationToState` has no settled flag). **Found:** parallel-02 review 2, reproduced by editing the offer file.
- **What happens:** after single-node cleanup clears the hold of an uncertain fallback, a mismatched offer makes the next succession in the run place it again. New work on the checkout waits until another cleanup.
- **Fix:** record settlement on the escalation too, as `checkout_hold_settled` does for successions.

#### BUG-199: A crashed plain agent counts as concurrent until its tab is cleaned up
- **Where:** `bootstrap/write-scope.ts` (`isProvenStoppedAttempt`). **Found:** parallel-01 review 1.
- **What happens:** when a node without a ladder crashes, the checkout registry drops its lease as soon as the recorded process is dead, but the session scan needs a closed manifest entry or a succession. Later attempts stay `unknown` until that node is cleaned up, so the two overlap checks disagree.
- **Fix:** accept a readable readiness record whose process is dead (with no surviving-writer evidence) as stop proof, or document that cleanup is needed.

#### BUG-248: `--takeover` can take a factory from a daemon whose Pi is in restart backoff
- **Where:** `factory/run.ts`, `factory/run-manager.ts`. **Found:** one-shot run ticket 13 review 1. **Owner:** none yet.
- **What happens:** with repeated crashes the daemon supervisor is alive but its Pi is not. `run --takeover` takes the daemon member over, the restarted daemon logs "Refused takeover", and the factory stays unmanaged afterwards. Without the flag the refusal recommends `--takeover` in that window. Reproduced.
- **Fix:** check the daemon lock or membership, or warn.

#### BUG-252: `finish_run` can report success without releasing
- **Where:** `bootstrap.ts` (`finish_run`). **Found:** one-shot run ticket 13 review 2. **Owner:** none yet.
- **What happens:** it takes "no longer watched" to mean already released. The watcher also unwatches when `verify_manager` throws, for example on a locked store, which would leave the factory managed by a dead process without saying so. Found by reading.
- **Fix:** check the management record, or flag the leave request.

#### BUG-256: A Restart that cannot start is treated as if nothing ran
- **Where:** `factory/run.ts`. **Found:** one-shot run ticket 12 review 1. **Owner:** none yet.
- **What happens:** the comment "Nothing ran and nothing is held" is wrong after a settled first run, and by reading `run` exits 1 although a run took place.
- **Fix:** count the earlier run in the result and exit code.

### P3

#### BUG-164: Corrupt escalation can clear while fallback lives
- **Where:** `bootstrap/observation.ts`. **Found:** 14 review 3.
- **What happens:** unreadable escalation drops live fallback from resume risk.
- **Fix:** scan live workers even when either record is unreadable.

#### BUG-235: `/factory discard` silently drops uninspectable factories when another has work
- **Where:** `bootstrap.ts` (`/factory discard` zero-arg picker). **Found:** ticket 09 review 1 (F2). **Owner:** none yet.
- **What happens:** factories whose inspection throws are counted and mentioned only when zero factories have removable work; if at least one other factory has work, skipped factories are omitted silently.
- **Fix:** mention skipped uninspectable factories in a warning or picker note even when other candidates exist.

#### BUG-234: `/factory discard` offers factories this session does not manage
- **Where:** `bootstrap.ts` (`/factory discard` zero-arg picker). **Found:** ticket 09 review 1 (F1). **Owner:** none yet.
- **What happens:** `/factory discard` with no arguments includes factories managed by the daemon or another session (or unmanaged factories); `verify_manager` refuses only after the factory is chosen, and such a factory also prevents skipping the factory list when only one manageable factory has removable work.
- **Fix:** consider marking management ownership in the picker or filtering to factories this session manages.

#### BUG-41: A cancel just after a later agent succeeded can answer `cancelled`
- **Where:** `bootstrap/repair-cleanup.ts`. **Found:** 06 reviews 3 and 4.
- **What happens:** if the first attempt crashed or was unreachable, the answer says `cancelled`, although the node ends `succeeded` and nothing is closed.
- **Fix:** answer `already_completed` when a later agent has succeeded.

#### BUG-43: Force-close can report `force_closed` when it closed nothing
- **Where:** `bootstrap/repair-cleanup.ts`. **Found:** 06 review 4.
- **What happens:** after an interrupted launch, the previous agent is already gone and the next one was never recorded. Status correctly stays `needs_attention`.
- **Fix:** report it only when the host did not answer `already_gone`, and name the unknown agent in `record_errors`.

#### BUG-84: Repeating force-close reports an already closed tab
- **Where:** `bootstrap/repair-cleanup.ts`. **Found:** 09 review 3.
- **What happens:** a cancelled replacement's Host tab is closed again and listed again on every repeated call.
- **Fix:** record the close or skip an exited replacement whose tab is gone.

#### BUG-144: Recovered Host error remains on succession
- **Where:** `bootstrap/succession.ts`. **Found:** 12 review 3.
- **What happens:** successful retry retains old error and accumulates cleanup notes.
- **Fix:** clear error and deduplicate the note on launch.

#### BUG-143: Host outage leaves no waiting status warning
- **Where:** `bootstrap/succession.ts`, `bootstrap/observation.ts`. **Found:** 12 review 3.
- **What happens:** status returns normally but omits the preflight error while waiting.
- **Fix:** show a warning without changing factory settlement.

#### BUG-178: Same-agent retry briefly damaged and incomplete history
- **Where:** `factory/viewer/attempt-resolution.ts`. **Found:** 15 review 3.
- **What happens:** stale earlier progress throws and recovery ignores replacements.
- **Fix:** accept earlier same-agent progress and scan fallback/replacement names.

#### BUG-177: Stopped ladder names next model that never ran
- **Where:** `factory/viewer/attempt-resolution.ts`. **Found:** 15 review 3.
- **What happens:** final failed attempt displays the unlaunched next rung.
- **Fix:** show displayed attempt's slot unless it has no outcome.

#### BUG-153: Live viewer misreads working ladder replacements
- **Where:** `factory/viewer/attempt-resolution.ts`. **Found:** 13 review 4.
- **What happens:** healthy replacements appear uncertain or contradictory during work.
- **Fix:** defer viewer display to ticket 15; use current replacement state.

#### BUG-20: Cancelling a ladder can hide that a rung was skipped
- **Where:** `bootstrap/ladder-state.ts`, `bootstrap/observation.ts`. **Found:** 07 review 1.
- **What happens:** a run cancelled before the next agent starts loses the "skipped as unavailable" note, and report entries for cancelled or blocked nodes never list skipped rungs.

#### BUG-21: The cap reason omits rungs skipped earlier
- **Where:** `bootstrap/model-ladder.ts`. **Found:** 07 review 1.
- **What happens:** when `max_total_attempts` stops a ladder, the reason does not mention an earlier unreachable rung. The structured field is correct.

#### BUG-22: Two rungs on one model repeat its name
- **Where:** `bootstrap/model-ladder.ts`. **Found:** 07 review 1.
- **What happens:** `unreachable_models` is `["m1", "m1"]`. Deduplicate, or document one entry per rung before ticket 13.

#### BUG-15: A second cleanup can throw
- **Where:** `bootstrap/repair-cleanup.ts`. **Found:** 02 review 4 (by reading).
- **What happens:** if the checkout registry is unreadable, a repeat cleanup now throws instead of returning the cleaned run. The reviewer considered this reasonable.

#### BUG-237: `PI_FACTORY_RUN_MANAGER` is not stripped like the daemon variables
- **Where:** `bootstrap/launch.ts` (three strip lists), `factory/daemon.ts` (`runDaemonServe`). **Found:** one-shot run ticket 11 review 1. **Owner:** none yet.
- **What happens:** `serve` started with the variable set reports ready but attempts no member takeover and says nothing. Reach is small: Command nodes did not receive it.
- **Fix:** add it to the three lists and delete it in `serve`.

#### BUG-238: The `run` refusal does not name an unresponsive daemon
- **Where:** `factory/run-manager.ts`. **Found:** one-shot run ticket 11 review 1. **Owner:** none yet.
- **What happens:** if the daemon manages the factory but misses the probe, or listens on another socket, the refusal says "a Pi session or another run".
- **Fix:** name the daemon in the text.

#### BUG-240: The guide does not say that `hc` may keep running after `run`
- **Where:** `docs/factory-guide.md`. **Found:** one-shot run ticket 11 review 1. **Owner:** none yet.
- **What happens:** with no `hc` core running, `hc` starts one during preflight and it stays up after `run` exits (seen with a real `hc`).
- **Fix:** say so, for CI users.

#### BUG-241: `pi-factory discard` drops the daemon's messages when the reply has data
- **Where:** `factory/cli.ts` (reply printing). **Found:** `pi-factory discard` ticket 10 review 1. **Owner:** none yet.
- **What happens:** after cancelling a running input the operator sees only JSON, not that it is not instant, that capacity stays held, or to use `pi-factory status`. `pi-factory cancel` already behaves this way.
- **Fix:** print the info messages alongside the data.

#### BUG-242: The `discard` confirmation and warnings are not passed through `safeCommandText`
- **Where:** `factory/cli.ts`. **Found:** `pi-factory discard` ticket 10 review 1. **Owner:** none yet.
- **What happens:** the list is cleaned but the prompt is not. References reject C0 controls but not C1 (U+0080 to U+009F), so those could reach the terminal. Found by reading.
- **Fix:** add `discard` to the `display` condition.

#### BUG-243: One `discard` refusal omits the "could not be inspected" note
- **Where:** `bootstrap.ts` (no-factory control branch). **Found:** `pi-factory discard` ticket 10 review 1. **Owner:** none yet.
- **What happens:** when only unmanaged factories have work and some factory could not be inspected, the error does not say so.
- **Fix:** include the note in that error.

#### BUG-247: Daemon commands call a factory managed by `pi-factory run` a "live Pi session"
- **Where:** `bootstrap.ts` (`assertDaemonManagesFactory`). **Found:** merge of one-shot run tickets 10 and 11. **Owner:** none yet.
- **What happens:** `pi-factory discard`, `stop`, `cancel` and other daemon commands refuse correctly, but advise closing that session or running `/factory` in it. The helper does not check `isManagedByRun`. Found by reading.
- **Fix:** say that a `pi-factory run` is managing the factory.

#### BUG-249: A submit refused after `--takeover` leaves the factory released
- **Where:** `bootstrap.ts`. **Found:** one-shot run ticket 13 review 1. **Owner:** none yet.
- **What happens:** for example the same reference with a different brief; the guide says `run` refuses without changing the factory. Found by reading.
- **Fix:** validate the submit before claiming, or say what changed.

#### BUG-250: The refusal after a hard kill does not name the reference needed to rejoin
- **Where:** `factory/run-manager.ts`. **Found:** one-shot run ticket 13 review 1. **Owner:** none yet.
- **What happens:** a rerun without the original `--reference` is refused with the run and input ID only.
- **Fix:** include the reference.

#### BUG-251: A result lost to a closed pipe still exits 0
- **Where:** `factory/run.ts`. **Found:** one-shot run ticket 13 review 1. **Owner:** none yet.
- **What happens:** the no-op stdout `error` listener stays after `dispose()`.
- **Fix:** remove it on dispose or record the error.

#### BUG-255: `--timeout` does not apply while the private manager starts
- **Where:** `factory/run.ts`, `docs/factory-guide.md`. **Found:** one-shot run ticket 12 review 1. **Owner:** none yet.
- **What happens:** startup can take up to 120 s; the guide mentions only a launch or settlement in progress.
- **Fix:** apply the timeout, or say so in the guide.

#### BUG-258: An unreleased launch names only the daemon route
- **Where:** `factory/run.ts`, `factory/run-wait.ts`. **Found:** one-shot run ticket 12 review 2. **Owner:** none yet.
- **What happens:** `/factory resume` then `/factory discard` in Pi needs no daemon and is not printed.
- **Fix:** print it too, as the Direction request stop does.

#### BUG-259: A join with one failed source is not counted as starved
- **Where:** `factory/run-wait.ts` (`starved`). **Found:** one-shot run ticket 12 review 3. **Owner:** none yet.
- **What happens:** with no source still able to move it counts as able to move. No effect with real nodes today.
- **Fix:** count it as starved.

#### BUG-260: An ended holder with a pending request gets 15 s, not 60 s
- **Where:** `factory/run-wait.ts`. **Found:** one-shot run ticket 12 review 4. **Owner:** none yet.
- **What happens:** if its review loop fails by itself and its watcher is delayed that long, the waiting `run` exits 1 and wrongly says "it needs a person". By reading.
- **Fix:** give it the 60 s limit.

#### BUG-261: The guide explains the 60 s limit only for nodes that cannot move
- **Where:** `docs/factory-guide.md`. **Found:** one-shot run ticket 12 review 4. **Owner:** none yet.
- **What happens:** the minute for an ended holder is mentioned only in the bullet above.
- **Fix:** mention both.

#### BUG-262: Secret scrubbing hides ordinary words after "Bearer"
- **Where:** `factory/viewer/sanitize.ts` (`BEARER_TOKEN_RE`, `REJECTED_CREDENTIAL_RE`). **Found:** factory error reporting review 1. **Owner:** none yet.
- **What happens:** any word after "bearer" is treated as a secret, so "Bearer authentication failed" becomes "Bearer [redacted-secret] failed" and "invalid api key: check settings" loses "check". A bare JWT and a bare `Basic <value>` are still not scrubbed. Seen by running the sanitizer.
- **Fix:** require a token-like value (length or digits) after the word, and add the JWT and `Basic` forms.

#### BUG-263: The Overview re-reads up to five failed inputs' Receipts on every poll
- **Where:** `factory/viewer/queue.ts` (`recentCauses`), `factory/viewer/server.ts` (`/queue?filter=all`). **Found:** factory error reporting review 1. **Owner:** none yet.
- **What happens:** the Overview polls every 2 s, and each queue read loads the run evidence of every run of up to five recent failed inputs, although settled evidence rarely changes. By reading; the cost was not measured.
- **Fix:** cache the cause per settled attempt, or read only the matching run.

#### BUG-264: Viewer and README text about failures is out of date or broken
- **Where:** `docs/factory-web-viewer.md` ("Returned fields"), `bootstrap/README.md` (Model failures), `factory/viewer/assets/safe.js` (`overview_steps_not_kept`). **Found:** factory error reporting review 1. **Owner:** none yet.
- **What happens:** the viewer guide does not list `last_response` and `provider_error`; the README has a sentence joined as "`quota`); When an Agent"; the Overview still says the steps of a finished run are not kept, when they are now kept and only missing if the evidence is unavailable.
- **Fix:** correct all three.

#### BUG-265: `pi-factory status` does not show a Deleted factory's retained run
- **Where:** `factory/status.ts` (`collectFactoryEvidence`, the `!inspection.deleted` guard). **Found:** factory error reporting review 1. **Owner:** none yet.
- **What happens:** the viewer shows the last run's graph and failure for a Deleted factory, but the command shows neither. The spec asks for both. Seen by running it.
- **Fix:** load the retained run for Deleted factories too, or record that the command leaves it out on purpose.

#### BUG-266: Viewer does not show the Restart report when the run directory is gone
- **Where:** `factory/viewer/live.ts` (ended state with unavailable evidence). **Found:** factory error reporting review 1. **Owner:** none yet.
- **What happens:** the spec (story 12) asks for any saved Restart report summary to stay visible after the session directory is removed; only settlement details are shown. By reading.
- **Fix:** show the saved report summary next to the unavailable message.

#### BUG-267: The Restart report leaves out a failed command's stdout
- **Where:** `factory/restart-report.ts` (`renderNodeBlock`). **Found:** factory error reporting fixes review. **Owner:** none yet.
- **What happens:** the report carries the summary and stderr only, so a test failure printed on stdout does not reach the next run. By reading.
- **Fix:** include a bounded excerpt of the result detail within the 8 KiB cap.

#### BUG-268: Status can print a delegate API error twice
- **Where:** `factory/status-view.ts` (`nodeRow`). **Found:** factory error reporting fixes review. **Owner:** none yet.
- **What happens:** `Detail:` and `Provider error:` can carry the same message. By reading.
- **Fix:** skip the detail when it only repeats the provider error.

#### BUG-206: The settlement guards in cleanup have no test
- **Where:** `bootstrap/repair-cleanup.ts` (`closeOwnedEntries`: `stillHeld`, `readyStopped`, `subsetInstanceIds`). **Found:** parallel-02 review 2, by removing each one.
- **What happens:** the behaviour is correct today, but removing any of the three leaves the related tests passing. They keep a live writer from being marked settled.
- **Fix:** test cleanup of a node while its writer is alive and after it stops, on the first and second try.

#### BUG-154: Replacement error-file guard lacks loop coverage
- **Where:** `factory/viewer/attempt-resolution.ts`, `bootstrap/factory-ladder-exhaustion.test.ts`. **Found:** 13 review 5.
- **What happens:** using the root error file only fails tests outside review loops.
- **Fix:** cover a replacement reviewer or middle node in iteration 1.

#### BUG-165: Cancelled fallback exit guard lacks test
- **Where:** `bootstrap/observation.ts`, `bootstrap/factory-persona-fallback.test.ts`. **Found:** 14 review 3.
- **What happens:** several fallback finalization and liveness guards survive removal.
- **Fix:** test saved outcome without ready record; test or remove the rest.

#### BUG-133: Duplicate builder review fallback is untested
- **Where:** `bootstrap/ladder-state.ts`. **Found:** 11 review 5.
- **What happens:** removing reviewAttemptForBuilder leaves ladder tests green.
- **Fix:** remove the duplicate lookup or test unpaired builders.

#### BUG-48: Three fixes have no protecting test
- **Where:** `bootstrap/observation.ts`, `bootstrap/ladder-runner.ts`. **Found:** 06 review 5.
- **What happens:** skipping the commit error for cancelled ladders, dropping `next_step.action` from the `needs_attention` projection, and the `cancelled` guard can each be undone without a test failing.

#### BUG-13: Some readers of different attempt numbers have no test
- **Where:** `observation.ts`, `node-admission.ts`, `node-runner.ts`, `factory/viewer/requests.ts`, the delegate adapters. **Found:** 01 review 2. **Owner:** ticket 08.
- **What happens:** reverting any of them leaves the pairing tests passing.
- **Fix:** add tests once ticket 08 makes these paths reachable.

#### BUG-23: The worker's forwarding of skip details is untested
- **Where:** `bootstrap/worker.ts`. **Found:** 07 review 1.
- **What happens:** removing the `unreachable_models` line leaves tests passing. The `ended_unreachable` line there can never run.
- **Fix:** assert the field in a test that ends with a worker-recorded result after a skip, and drop the dead line.

#### BUG-179: Stats readable-runs sentence lacks test
- **Where:** `factory/viewer/assets/app.js`. **Found:** 15 review 3.
- **What happens:** replacing Stats condition hides unreadable runs without failing tests.
- **Fix:** render not_applicable with unavailable reason.

#### BUG-14: One breakage is caught only by test timeouts
- **Where:** `bootstrap/succession.test.ts`. **Found:** 02 reviews 3 and 4.
- **What happens:** with the retain flag ignored in `ownership.ts`, two tests are cancelled by timeout instead of failing.
- **Fix:** assert the waiting state directly.

#### BUG-230: The "opens no checkout files" tests have no positive control
- **Where:** `bootstrap/status-assessment.test.ts`. **Found:** status performance review 1 (2026-12-30).
- **What happens:** if the `fs` mocks stopped intercepting, the empty-list assertions would still pass.
- **Fix:** also assert that a call with `assessCheckout: true` does open `src`.

#### BUG-244: The stuck-run discard test accepts either exit status
- **Where:** `bootstrap/factory-daemon-discard.test.ts` (last test). **Found:** `pi-factory discard` ticket 10 review 1. **Owner:** none yet.
- **What happens:** the exit status of cancelling a run that cannot settle is not asserted.
- **Fix:** assert it.

#### BUG-253: The finished-but-held stop of `run` has no test
- **Where:** `factory/run-wait.ts`, `factory/run.ts`. **Found:** one-shot run ticket 12 review 1. **Owner:** none yet.
- **What happens:** part of an acceptance criterion is proven only by reading.
- **Fix:** add a test.

#### BUG-254: The "wait for it to finish before retrying" wording has no test
- **Where:** `factory/inspection.ts`. **Found:** one-shot run ticket 12 review 1. **Owner:** none yet.
- **What happens:** the test that covered it was removed because `run` now ends on that state.
- **Fix:** cover the wording at the inspection level.

#### BUG-257: No test sends a signal at the `Proceed? [y/N]` prompt
- **Where:** `factory/run.ts`. **Found:** one-shot run ticket 12 review 2. **Owner:** none yet.
- **What happens:** it behaves correctly today (checked by the reviewer).
- **Fix:** add a test.

#### BUG-204: Hard-to-read hold decision in subset cleanup
- **Where:** `bootstrap/checkout-observation.ts` (`keepGroup` in `releaseCheckoutObservationRun`). **Found:** parallel-02 review 1.
- **What happens:** a nested ternary with an inline function and try/catch decides whether a hold survives. It behaves correctly, but it is safety logic and easy to break.
- **Fix:** move it to a named helper.

#### BUG-201: Duplicate surviving-process-group hold block in the node runner
- **Where:** `bootstrap/node-runner.ts` (the two restart orphan branches). **Found:** parallel-01 review 1.
- **What happens:** the same 15-line `holdCheckoutObservationForSurvivingProcessGroup` call is written twice, so the branches can drift apart.
- **Fix:** move it to one local helper.

#### BUG-46: The cancel branch of ladder finalizing is written twice
- **Where:** `bootstrap/ladder-runner.ts`. **Found:** 06 review 4.
- **What happens:** `finalizeCancelledLadderEntry` repeats part of `advanceModelLadders`, and the two already differ in how they compute `last_key`.

#### BUG-203: Leftover parameters and a stale comment in the checkout observation policy
- **Where:** `bootstrap/checkout-observation.ts` (`checkoutObservationModeFor`, `shouldHoldCheckoutOnNormalSuccession`, the comment on `nodeCooperationGroup`). **Found:** parallel-02 review 1.
- **What happens:** the policy now reads only `lanes` and `write_scope_mode`, but its types still ask for run, succession and review-plan fields. The comment still says a loop with any ladder shares a checkout hold, which is now true only in exclusive modes.
- **Fix:** trim the types and correct the comment.

#### BUG-227: The records-only lane reader claims more than it returns
- **Where:** `laneRecordError` in `bootstrap/lanes.ts`. **Found:** status performance review 1 (2026-12-30).
- **What happens:** its reader returns `{}` for valid and missing records alike, though its type promises `record` and `missing`, so the other results of `readLaneRecords` are unsafe on this path. Only `errors` is used today.
- **Fix:** give the validating reader an error-only type, or say so in a comment.

#### BUG-225: The visibility-or-plain status read is written out three times
- **Where:** `bootstrap/repair-cleanup.ts`. **Found:** status performance review 1 (2026-12-30).
- **What happens:** `allowMissingSessionForVisibility ? deps.readStatusForVisibility(...) : deps.readStatus(...)` is repeated.
- **Fix:** extract one helper.

#### BUG-226: Status wrappers pass a long run of positional arguments
- **Where:** `bootstrap/lifecycle.ts`, `bootstrap/repair-cleanup.ts`, `bootstrap.ts`. **Found:** status performance review 1 (2026-12-30).
- **What happens:** callers write `statusWithCleanup(taskId, cwd, undefined, undefined, true, { assessCheckout: true })`.
- **Fix:** move the visibility flag, and ideally `signal`, into the options object.

#### BUG-228: `riskLaneParams` hides the parameter type's name
- **Where:** `bootstrap/observation.ts`. **Found:** status performance review 1 (2026-12-30).
- **What happens:** it returns `Parameters<typeof assessRiskLane>[0]`.
- **Fix:** export `LaneAssessmentParams` and use it.

#### BUG-229: A local import sits above the built-in ones
- **Where:** `bootstrap/lifecycle.ts`. **Found:** status performance review 1 (2026-12-30).
- **What happens:** the `record-cache.ts` import is out of the file's usual order.
- **Fix:** move it below the `node:` imports.

#### BUG-231: Another copy of the module stub block
- **Where:** `bootstrap/status-assessment.test.ts`. **Found:** status performance review 1 (2026-12-30).
- **What happens:** it repeats the `registerHooks` stubs for typebox and the Pi packages, as many test files do.
- **Fix:** share them from `test-support/` when next touched.

#### BUG-224: Documents still say "verification evidence" where the glossary now says "Check evidence"
- **Where:** `bootstrap/README.md`, the Non-convergence entry in `GLOSSARY.md`. **Found:** status performance review 1 (2026-12-30).
- **What happens:** the older wording remains beside the new term.
- **Fix:** align those passages, or list "verification evidence" under _Avoid_.

#### BUG-245: Another copy of the worker-session refusal text
- **Where:** `factory/cli.ts`. **Found:** `pi-factory discard` ticket 10 review 1. **Owner:** none yet.
- **What happens:** the same text is repeated in several places.
- **Fix:** share one constant or helper.

#### BUG-246: `isDiscardChoices` does not require `attempt_id` on a running entry
- **Where:** `factory/queue.ts`. **Found:** `pi-factory discard` ticket 10 review 1. **Owner:** none yet.
- **What happens:** without one the CLI would send no pick and the daemon would treat the request as a plain input ID. Not reachable today.
- **Fix:** require it in the guard.

## Known limits (no fix requested)

- A model with no credential configured at all is rejected before the run starts, so no cause is recorded. The README says so. (03 review 1)
- While a dependent is still waiting, `bootstrap_report` refuses to save a report after a model failure. (03 review 1)
- Ladder nodes hold the checkout exclusively, so they do not run in parallel with other nodes. The README says so. (05 review 1)
- A command node's timeout message now names the step it waited for, including in runs without ladders. Noted in ticket 05. (05 review 5, N3)

## Fixed

The full text of each entry is in the git history of this file (last in `f7cf6b8`).

| Bug | Problem | Status | Fixed in |
|---|---|---|---|
| BUG-08 | A Codex usage limit is not recognised as unreachable | Fixed | Ticket 17 |
| BUG-09 | An error code that repeats the HTTP status blocks classification | Fixed | Ticket 17 |
| BUG-18 | The report can show an earlier attempt's result for a failed ladder | Fixed | Ticket 17 |
| BUG-19 | A ladder node that succeeds can still carry `model_failure_cause` | Fixed | Ticket 17 |
| BUG-47 | A refused force-close of the only ladder node shows `failed` | Fixed | Ticket 17 |
| BUG-50 | A slow agent leaves a cleaned-up, cancelled run at `needs_attention` | Fixed | Ticket 17 |
| BUG-65 | Status finalizes a parked succession builder too early | Fixed | Ticket 08 |
| BUG-66 | Recovery retry creates a false review offer | Fixed | Ticket 08 |
| BUG-67 | Cancellation misclassifies an in-session succession builder | Fixed | Ticket 08 |
| BUG-68 | Reviewer failure leaves false builder status errors | Fixed | Ticket 08 |
| BUG-76 | A dead replacement builder leaves the run incomplete | Fixed | Ticket 17 |
| BUG-85 | Fallback escalation cannot close the previous agent | Fixed | Ticket 10 |
| BUG-86 | Single-model fallback rejection leaves an unavailable revision | Fixed | Ticket 10 |
| BUG-87 | Fallback startup failure skips its ladder | Fixed | Ticket 10 |
| BUG-88 | Dispatcher and reviewer commit different fallback escalations | Fixed | Ticket 10 |
| BUG-89 | Replaced reviewers are missed in trigger numbering | Fixed | Ticket 10 |
| BUG-90 | Recovery uses the wrong fallback handoff source | Fixed | Ticket 10 |
| BUG-91 | Fallback budget omits a spent builder attempt | Fixed | Ticket 10 |
| BUG-92 | Reserved fallback capacity lacks post-escalation tests | Fixed | Ticket 10 |
| BUG-93 | Fixed fallback review numbers misroute later fallback work | Fixed | Ticket 10 |
| BUG-94 | Fallback capacity and phase are misreported | Fixed | Ticket 10 |
| BUG-95 | Fallback session revision prompt is misleading | Fixed | Ticket 10 |
| BUG-96 | Fallback implementation leftovers | Fixed | Ticket 10 |
| BUG-97 | Fallback startup test writes the error too late | Fixed | Ticket 10 |
| BUG-98 | Replaced-reviewer test leaves a root result behind | Fixed | Ticket 10 |
| BUG-99 | Recovered finished fallback stays needs-attention | Fixed | Ticket 10 |
| BUG-100 | Failure-trigger redelivery has no retry bounds | Fixed | Ticket 10 |
| BUG-101 | Recovered startup error remains on escalation status | Fixed | Ticket 10 |
| BUG-102 | Fallback startup error is attributed to the reviewer | Fixed | Ticket 10 |
| BUG-103 | Unadmitted ladder disposition uses attempt 1 | Fixed | Ticket 10 |
| BUG-106 | Ordinary builder-ladder recovery prefers a closed root edge | Fixed | Ticket 10 |
| BUG-107 | Reviewer-open guard lacks a pending/error test | Fixed | Ticket 10 |
| BUG-109 | Fallback attempt scan stops at the original review limit | Fixed | Ticket 10 |
| BUG-111 | Escalated history and graph omit fallback details | Fixed | Ticket 11 |
| BUG-112 | Rejected attempts are printed as success | Fixed | Ticket 11 |
| BUG-113 | Standing partial selects the wrong loop member | Fixed | Ticket 11 |
| BUG-114 | Reviewed-builder partial stands before its verdict | Fixed | Ticket 11 |
| BUG-115 | Graph combines models and rungs from different attempts | Fixed | Ticket 11 |
| BUG-116 | Damaged final results are reported as success | Fixed | Ticket 11 |
| BUG-117 | Transition reasons can describe the wrong succession | Fixed | Ticket 11 |
| BUG-118 | Loop attempt numbers repeat | Fixed | Ticket 11 |
| BUG-119 | Standing-attempt fields lack loop coverage | Fixed | Ticket 11 |
| BUG-120 | Vertical ladder truncation is inconsistent | Fixed | Ticket 11 |
| BUG-121 | Waiting-for-next-agent field is never drawn | Fixed | Ticket 11 |
| BUG-122 | No-result report entries are duplicated | Fixed | Ticket 11 |
| BUG-123 | Loop success projection is too broad | Fixed | Ticket 11 |
| BUG-124 | Rejected-then-unreachable loses final failure | Fixed | Ticket 11 |
| BUG-125 | Partial review offer uses builder numbering | Fixed | Ticket 11 |
| BUG-126 | Rejected single-model fallback is printed as success | Fixed | Ticket 11 |
| BUG-127 | Partial waits for review look broken | Fixed | Ticket 11 |
| BUG-128 | Single-model builder can hide fallback ladder history | Fixed | Ticket 11 |
| BUG-129 | Old attempt list mixes fallback state and summary | Fixed | Ticket 11 |
| BUG-130 | Fallback rejection changes terminal settlement | Fixed | Ticket 11 |
| BUG-131 | Review-loop partial docs omit verdict outcomes | Fixed | Ticket 16 (as part of BUG-184) |
| BUG-132 | Ticket note names obsolete standing fields | Fixed | Ticket 16 (as part of BUG-184) |
| BUG-134 | Authority can change during preflight | Fixed | Ticket 12 |
| BUG-135 | Rejected factory ladder has damaged exhaustion request | Fixed | Ticket 12 |
| BUG-136 | Settlement guards lack deciding-case tests | Fixed | Ticket 12 |
| BUG-137 | Unreachable succession authority catch | Fixed | Ticket 12 |
| BUG-138 | Exited write owner cannot be cleared | Fixed | Ticket 12 |
| BUG-139 | Earlier ladder successors retain write ownership | Fixed | Ticket 12 |
| BUG-140 | Mixed failure-rejection exhaustion request is unanswerable | Fixed | Ticket 12 |
| BUG-141 | Host outage hides Direct ladder status | Fixed | Ticket 12 |
| BUG-142 | Uncertain-succession settlement branch is untested | Fixed | Ticket 12 |
| BUG-145 | Non-ladder restart-skipped attention item | Fixed | Ticket 13 |
| BUG-146 | Duplicate factory and viewer ladder exhaustion decisions | Fixed | Ticket 13 |
| BUG-147 | Ladder requests recognized by question wording | Fixed | Ticket 13 |
| BUG-148 | Inconsistent cap label | Fixed | Ticket 13 |
| BUG-149 | Review finalization error misnamed as builder result | Fixed | Ticket 13 |
| BUG-150 | Viewer unreachable-builder guard lacks coverage | Fixed | Ticket 13 |
| BUG-151 | Restart report ignores ladder attempts | Fixed | Ticket 13 |
| BUG-152 | Loop-finalized guard lacks accepted-partial coverage | Fixed | Ticket 13 |
| BUG-155 | Restart report ignores successful fallback | Fixed | Ticket 14 |
| BUG-156 | Uncertain live fallback raises exhaustion | Fixed | Ticket 14 |
| BUG-157 | Fallback launch and settlement guards lack tests | Fixed | Ticket 14 |
| BUG-158 | Recent completion can make Restart unreadable | Fixed | Ticket 14 |
| BUG-159 | Viewer omits builder attempts after fallback | Fixed | Ticket 14 |
| BUG-160 | Fallback displays attempt beyond maximum | Fixed | Ticket 14 |
| BUG-161 | Ladder fallback failure missing from request | Fixed | Ticket 14 |
| BUG-162 | Fallback exhaustion and launch guards lack tests | Fixed | Ticket 14 |
| BUG-163 | BUG-158 uses stale line number | Closed | Obsolete: BUG-158 is fixed and names no line |
| BUG-166 | Ladder graph omits duration | Fixed | Ticket 15 |
| BUG-167 | Display and payload guards lack tests | Fixed | Ticket 15 |
| BUG-168 | Approved early fallback leaves builder waiting | Fixed | Ticket 15 |
| BUG-169 | No-ladder factory reports damaged evidence | Fixed | Ticket 15 |
| BUG-170 | Selected panel truncates model names | Fixed | Ticket 15 |
| BUG-171 | Fallback retry metric test has invalid verdict fixture | Fixed | Ticket 15 |
| BUG-172 | Narrow CSS mutation can match another rule | Fixed | Ticket 15 |
| BUG-173 | Crash mislabeled in progress | Fixed | Ticket 15 |
| BUG-174 | No-ladders wording hides unreadable runs | Fixed | Ticket 15 |
| BUG-175 | Long model and duration overflow graph box | Fixed | Ticket 15 |
| BUG-176 | New viewer states undocumented | Fixed | Ticket 15 |
| BUG-180 | Opt-in live ladder check deadlocks and reads wrong result shape | Fixed | Ticket 16 |
| BUG-181 | GRAPH-SPEC and README limits retain old ladder assumptions | Fixed | Ticket 16 |
| BUG-182 | Ticket 16 status and results are stale | Fixed | Ticket 16 |
| BUG-183 | Release notes omit quota and concurrency limits | Fixed | Ticket 16 |
| BUG-184 | Loop partial and standing attempt docs are stale | Fixed | Ticket 16 |
| BUG-185 | Story 20 lacks service-level ladder test | Fixed | Ticket 16 |
| BUG-186 | Skill guide omits two stale ladder passages | Fixed | Ticket 16 |
| BUG-187 | Clearance test can leave fake delegate processes | Fixed | Ticket 16 |
| BUG-188 | Live check sends startup before launch response | Fixed | Ticket 16 |
| BUG-189 | Run budget exhaustion wrongly claims fallback runs | Fixed | Ticket 16 |
| BUG-190 | Partial finalization ignores declared fallback | Fixed | Ticket 16 |
| BUG-191 | Release notes cite untracked bug numbers | Fixed | Ticket 16 |
| BUG-192 | Ticket 16 awaits final live result | Fixed | Ticket 16 |
| BUG-193 | Ticket 16 final passing results not recorded | Fixed | Ticket 16 |
| BUG-194 | Closing another node hides a refused force-close again | Fixed | Ticket 17 |
| BUG-195 | Release notes still list fixed quota-detection gaps | Fixed | Ticket 17 |
| BUG-196 | A cleanup whose tab close is refused still releases a cancelled ladder | Fixed | Ticket 17 |
| BUG-197 | Clearing of some saved cleanup errors has no test | Fixed | Ticket 17 |
| BUG-200 | Failed fencing in a review loop's persona fallback does not block the checkout | Fixed | Commit `2a4e2bf`; confirmed by reading the code, not by a test |
| BUG-232 | Direction requests miss the apply provenance schema check | Fixed | Factory daemon ticket 08 |
| BUG-233 | Direction and alignment docs name the previous storage version | Fixed | Factory daemon ticket 08 |
| BUG-236 | A failed inspection skips releasing the factory after `run` | Fixed | Factory operations ticket 12 |
| BUG-239 | The killed-run test leaves a temporary directory | Fixed | Factory operations ticket 12 |

### Notes by ticket

These include findings that never had an entry of their own above.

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
- **Parallel ladders ticket 03:** BUG-207 to 220 are fixed (commits `0140ce2` and `d101fbe`).
- **Factory operations ticket 12:** BUG-236 (a failed inspection skipped releasing the factory after `run`) and BUG-239 (the killed-run test left a temporary directory) are fixed.
