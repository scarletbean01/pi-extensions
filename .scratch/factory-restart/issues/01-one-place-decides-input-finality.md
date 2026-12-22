# 01: One place decides whether an input is finished

**What to build:** A preparatory refactor with no change in behaviour. Every reader that today treats a `settled` **Factory input** as finished asks one shared question instead, so that ticket 02 can give a settled input a pending **Restart** by changing the answer in one place. See the [spec](../spec.md) (Implementation Decisions: a settled input is no longer necessarily final) and ADR 0019.

**Blocked by:** None (can start immediately)

**Status:** done (e44f7c8; reviewed CLEAN by Claude Opus 5.6. Typecheck clean; deterministic suite 2620 pass, 0 fail, 4 opt-in live tests skipped)

- [x] Head selection, queue occupancy and capacity, receipts, inspect and attention items, metrics, outcome records and deletion preconditions all use the shared finality question.
- [x] No output, stored data or storage version changes. The existing factory tests pass without edits to their assertions.
- [x] A search for direct checks of the `settled` disposition leaves only ones that are about settlement itself, and each of those is listed in the ticket's notes.

## Notes

### Shared finality helpers

- `bootstrap/factory-records.ts` defines the single source of truth for **Factory input** finality via a module-private `FINAL_DISPOSITIONS` set and three exported helpers taking an input object (`Pick<StoredInput, "disposition">`):
  - `isInputFinal(input)`: whether the input is finished and retired from launch eligibility.
  - `isInputOutcomeEligible(input)`: `isInputFinal(input) && input.disposition !== "discarded"` (used for outcome recording and outcome coverage only — not for superseded non-release diagnostics or viewer missing-attempt checks, which ask whether an input's run ended).
  - `isInputQueued(input)`: `QUEUED_DISPOSITIONS.has(input.disposition) || (input.disposition === "settled" && !isInputFinal(input))` (used for head selection, queue occupancy, launch FIFO checks, and deletion preconditions via `waitingInputs`).
- No SQL query in `bootstrap/` or `factory/` filters on input finality inside SQL; every query fetches `factory_inputs` rows and evaluates finality in TypeScript.

### Remaining direct checks of `"settled"` (and why each stays)

**Shared finality definitions (the one place):**
- `bootstrap/factory-records.ts:3` (`InputDisposition` union) — schema type listing valid persisted input dispositions.
- `bootstrap/factory-records.ts:5` (`VALID_DISPOSITIONS`) — storage row validation allowing persisted `"settled"` values.
- `bootstrap/factory-records.ts:6` (`FINAL_DISPOSITIONS`) — module-private backing set inside `isInputFinal`.
- `bootstrap/factory-records.ts:31` (`isInputQueued`) — checks `input.disposition === "settled" && !isInputFinal(input)` so ticket 02 changing `isInputFinal` automatically re-queues a `settled` input with a pending **Restart**.

**Browser standalone script (no module imports, snapshot shape unchanged in ticket 01):**
- `factory/viewer/assets/safe.js:733` (`"settled": "Settled"`) — display label map entry for settlement status wording.
- `factory/viewer/assets/safe.js:2015` (`FINISHED_DISPOSITIONS` inside `isFinishedEntry`) — `safe.js` runs standalone in the browser and in `node:vm` without imports, and ticket 01 must not change the queue snapshot JSON payload. All four finality checks (`splitQueueEntries` open/done, `stillRelevant`, `results` loop, and `countWaitingInputs`) now delegate to `isFinishedEntry(entry)` so ticket 02 can switch it to a server-projected field in one place.

**Settlement itself (execution settlement, attempt state, release proof, clearance, or wording):**
- `factory/settlement.ts:196` (`value.execution_settlement?.state !== "settled"`) — validates persisted run execution settlement state during decoding.
- `factory/settlement.ts:218` (`["settled", "unsettled", "unknown"].includes(...)`) — validates allowed execution settlement observation states.
- `factory/settlement.ts:279` (`validated.state === "settled" || validated.state === "cleared"`) — attempt row state; nulls raw `error` field for settled/cleared attempt rows.
- `factory/settlement.ts:280` (`validated.state === "settled" && decodeSettlement(...)`) — attempt row state; attaches decoded settlement record.
- `factory/settlement.ts:475` (`inputRow.disposition === "settled" || inputRow.disposition === "cleared"`) — `retireSupersededNonReleaseManagedRuns` diagnostic guard asking whether the input's run already ended while unretired rows remain (not whether an Outcome record is allowed or whether the input is final).
- `factory/settlement.ts:868` (`observed.execution_settlement.state !== "settled"`) — execution settlement gate in `settleRun`.
- `factory/settlement.ts:874` (`buildAttemptRow({ ...attempt, state: "settled", ... })`) — writes the settled attempt row during settlement.
- `factory/settlement.ts:876` (`buildInputRow({ ...inputRaw, disposition: "settled" })`) — writes the settled input disposition during settlement.
- `factory/settlement.ts:972` (`inputRaw.disposition === "settled" || inputRaw.disposition === "cleared"`) — `clearHold` guard refusing to clear an input that was already settled or cleared.
- `factory/settlement.ts:984` (`observed.execution_settlement.state !== "settled"`) — `clearHold` commit-time check refusing clearance when execution has become reliably settled.
- `factory/scheduler.ts:28` (`heldReleasedAttempt(view)?.settlement?.execution_settlement.state === "settled"`) — checks whether the currently held run's execution has settled so the scheduler should call `settle_run`.
- `factory/telemetry.ts:508` (`attempt.state === "settled"`) — `isTerminalAttempt` checks attempt settlement state for run-level cycle-time timestamps.
- `factory/requests.ts:108` (`fence === "closed" && attempt.state === "settled" && row.consumed_at`) — attempt state check for closing an already-settled requesting attempt's direction request.
- `factory/requests.ts:196` (`attempt.state === "settled" && decodeSettlement(attempt.error)?.outcome === "succeeded"`) — attempt state + settlement outcome check skipping succeeded attempts when scanning for exhaustion requests.
- `factory/management.ts:193` (`att.state !== "settled" && att.state !== "cleared"`) — attempt state check finding unsettled attempts with unknown/unreadable settlement evidence.
- `factory/inspection.ts:185` (`attempt.state === "settled"`) — attempt state check treating a settled attempt as terminal for steering-note projection.
- `factory/inspection.ts:635` (`has_terminal_record: item.state === "settled"`) — attempt state check verifying a settled attempt row has a readable settlement record.
- `factory/inspection.ts:681` (`if (attempt.state === "settled")`) — attempt state branch decoding and validating a settled attempt's settlement record.
- `factory/inspection.ts:1023` (`settlement.execution_settlement.state === "settled"`) — execution settlement observation downgraded to `"unknown"` when attempt evidence is uncertain.
- `factory/inspection.ts:1187` (`item.state !== "settled" && item.state !== "cleared"`) — attempt state check finding unsettled attempts that must hold capacity.
- `factory/inspection.ts:1193` (`item.state !== "settled" && item.state !== "cleared"`) — attempt state check validating historical attempt chain.
- `factory/inspection.ts:1206` (`settlement?.execution_settlement.state === "settled"`) — execution settlement observation used to compute clearance eligibility.
- `factory/inspection.ts:1207` (`settlement.execution_settlement.state !== "settled"`) — execution settlement observation appended to clearance `missing` reasons.
- `factory/viewer/live.ts:182` (`a.state === "settled" || a.state === "cleared"`) — attempt state consistency check for historical settled/cleared attempts.
- `factory/viewer/live.ts:294` (`a.state === "settled" || a.state === "cleared"`) — attempt state check finding the most recent retained settled/cleared run.
- `factory/viewer/queue.ts:49` (`(att.state === "settled" || att.state === "cleared") && !att.release_authorized`) — attempt state release-authorization consistency check.
- `factory/viewer/queue.ts:51` (`att.state === "settled" && !att.settlement`) — attempt state check for missing settlement record.
- `factory/viewer/queue.ts:92` (`(entry.disposition === "settled" || entry.disposition === "cleared") && !entry.attempt`) — `missingAttemptForFinished` evidence check asking whether an input whose run ended is missing its attempt record (not whether an Outcome record is allowed or whether the input is final).
- `factory/viewer/inspect.ts:687` (`a.state === "settled" || a.state === "cleared"`) — attempt state check reporting missing settlement/clearance record.
- `factory/viewer/inspect.ts:690` (`a.state === "settled"`) — attempt state wording choice between settled and cleared missing-record messages.
- `factory/viewer/output.ts:975` (`a.state === "settled" || a.state === "cleared"`) — attempt state check finding the most recent retained settled/cleared run for attempt output.
- `factory/viewer/attempt-resolution.ts:249` (`a.state === "settled" || a.state === "cleared"`) — attempt state consistency check matching `live.ts`.
- `factory/viewer/assets/app.js:422` (`if (settlement !== "settled" && settlement !== "cleared") return null;`) — execution settlement wording helper `plainRunResult`.
- `factory/viewer/assets/app.js:3207` (`plainRunResult({ outcome: entry.run_outcome, settlement: "settled" })`) — wording helper call for entries already separated into `done` by `splitQueueEntries`.
- `bootstrap/factory-evidence.ts:385` (`candidate.state === "settled" || candidate.state === "cleared"`) — attempt state check finding a later settled/cleared sibling attempt.
- `bootstrap/factory-evidence.ts:401` (`item.state === "settled" || item.state === "cleared"`) — attempt state check locating the terminal sibling index.
- `bootstrap/factory-evidence.ts:406` (`terminalIdx !== siblings.length - 1`) — assumes the first settled/cleared sibling is the last sibling for the input. Ticket 02 must relax this when a settled run is followed by a **Restart** attempt (so earlier superseded non-release rows stay valid across restart chains).
- `bootstrap/factory-evidence.ts:420` (`inputRow.disposition !== later.state`) — compares the input's disposition directly against the settled/cleared sibling's state. Ticket 02 must allow `inputRow.disposition` to have moved on to `"launching"` / `"running"` (or a later terminal state) when a **Restart** launches after that settled attempt.
- `bootstrap/factory-evidence.ts:826` (`if (attempt.state === "settled" || attempt.state === "cleared")`) — attempt state check verifying release proof for a settled/cleared attempt whose holds are released.
- `bootstrap/factory-evidence.ts:828` (`inputRow.disposition !== attempt.state`) — requires the input row to stay at the ended attempt's `"settled"` / `"cleared"` disposition. Ticket 02 must accept a later **Restart**'s disposition (`"launching"` / `"running"`, or a subsequent ended state) so an earlier settled run is not misclassified as contradictory (which would break callers such as `factoryRetired` in `bootstrap/checkout-observation.ts:142-143`).
- `bootstrap/factory-settlement.ts:36` (`execution_settlement: { state: "settled" | "unsettled" | "unknown"; reason: string }`) — type definition for execution settlement observation.
- `bootstrap/factory-settlement.ts:94` (`{ state: "settled", reason: ... }`) — constructs the execution settlement observation when every node is terminal.
- `bootstrap/checkout-observation.ts:143` (`evidence.attempt_state === "cleared" || evidence.attempt_state === "settled"`) — attempt state check for checkout lease compaction after an attempt retires.
- `bootstrap/node-admission.ts:191` (`check.attempt_state === "settled" || check.attempt_state === "cleared"`) — attempt state guard preventing workers from acting on a settled/cleared run.
- `bootstrap/steering.ts:705` (`const label = run.outcome_state ?? "settled";`) — fallback display label for a terminal run that cannot accept steering notes.
