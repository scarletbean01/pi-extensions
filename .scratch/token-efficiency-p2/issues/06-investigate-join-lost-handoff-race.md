# 06: Investigate suspected lost second handoff race in `reads-plus-join`

**What to build:** Reproduce and determine the origin of the single `after/reads-plus-join/trial-2` timeout where the second inbound handoff arrived in the same millisecond as `outbound_response` for the first pre-admission aborted turn, then fix the root cause with a regression test without altering historical benchmark evidence.

Spec: `../spec.md` (User Story 21; Testing Decisions: Seam 4).

**Blocked by:** None. The former Pi blocker was worked around in `coms.ts` (see "Closing the gap").

**Status:** done (accepted by owner with recorded exceptions) — the trial-2 window and the run-startup and mid-run windows are fixed. One contrived window remains: an extension loaded after Coms queues its own steer or follow-up in the same `turn_end`, and that turn is then aborted. Slow handlers in other extensions are a second limit; see "Remaining limits".

**Origin / attribution:** **Pre-existing; not introduced by `HEAD`.** The handoff is lost between Pi 1.10's agent session and `coms.ts`. `coms.ts` is byte-identical at `d1c82db`, `fff60de` and the fix base `ec8de0c`. The regression test reproduces the loss with no Bootstrap worker loaded: a minimal extension that aborts the first handoff's turn in `before_agent_start` is enough. All 3 `BEFORE` join transcripts show the same `inbound_prompt` → `aborted` → `outbound_response` sequence, with the window open for 26, 28 and 28 ms. `BEFORE`'s second handoff simply arrived after the window closed (37 ms to 1,036 ms later).

## Root cause

1. The join worker aborts the first handoff's turn (`ctx.abort()` in `before_agent_start`) while it waits for its other predecessor. Pi records this as `_agentRunAbortRequested` and an aborted assistant message.
2. Coms' `agent_end` handler sends the aborted turn's response and awaits the sender's acknowledgement. Pi awaits extension `agent_end` handlers inside the run, so the session still reports `isStreaming`.
3. If the second handoff arrives inside that await, `handlePrompt` calls `pi.sendMessage(..., { deliverAs: "followUp", triggerTurn: true })`. Because the session is streaming, Pi puts the message on the agent's follow-up queue (`agent.followUp`) and starts no turn.
4. After `agent_end`, Pi's `_startRun` loop (`while (!this._agentRunAbortRequested)`) and `_handlePostAgentRun` skip draining follow-ups when the run was aborted. The run settles with the message still queued, so `custom_message:coms-inbound` is never written. The Coms acknowledgement was already sent, and the join idles until its timeout.

This matches trial-2: `inbound_prompt` for `bs-81dc10dc` is logged before `outbound_response` for `bs-360f32e7` (both at `.567Z`), and no `coms-inbound` message follows.

## Fix

`coms.ts` `handlePrompt` holds an inbound prompt instead of queueing it when the current run's abort signal is set (`ctx.signal.aborted`). An `agent_settled` handler then delivers held prompts with `triggerTurn`. Pi defers that until the session is idle and then starts a fresh run.

Regression test: `bootstrap/runtime-coms-reliability.test.ts`, "a second Coms handoff arriving while an aborted turn's reply is still being sent starts its own turn". It runs a real Pi RPC process. The first raw sender withholds its acknowledgement until the second handoff has been accepted, which forces the race deterministically.

## Closing the gap (2026-12-22, Pi 1.11.0)

The "Fix" above held a handoff only when the run's abort signal was already set, so a handoff queued before the abort was still stranded.

**Pi did not change.** Comparing the published 1.10.0 and 1.11.0 packages, `agent-session.js`, `extensions/types.d.ts`, `agent.js` and `agent-loop.js` differ only in the direct-call error text for missing tools, provider identity and a model default. In 1.11.0 (`dist/core/agent-session.js`):

- `_startRun` marks the session busy (line 1565) and drains only `while (!this._agentRunAbortRequested)` (line 1591); `_handlePostAgentRun` (line 1672) returns early after an abort.
- `agent-loop.js` returns on an aborted or error turn (line 148) before polling follow-ups (line 197).
- Extensions still get no queue read or remove operation (`clearQueue`, line 2140, is not on the context), and `hasPendingMessages` still counts only user texts (line 3021). There is no "will not drain" signal.

So a handoff already on Pi's queue still cannot be recovered without delivering it twice. The 1.10.0 analysis missed that Coms need not queue it at all: `ctx.isIdle()` is false from the moment the run starts, before any abort signal exists.

**Change (`coms.ts`).** While the session is busy, Coms keeps inbound prompts (`heldInbound`) and hands each to Pi exactly once:

- At `turn_end` of a run's last turn (not aborted or failed; no tool calls, or every result set `terminate`; nothing else queued, per `ctx.hasPendingMessages()` and the boundary's `pendingMessages`). Pi then takes it as a follow-up of the same run. One per turn, or all under `followUpMode: "all"` (`pi.getSettings()`, or the settings files on older Pi).
- Otherwise by a timer, 250 ms after the run settled, one prompt, as a new run. Nothing is handed over inside `agent_settled`: Pi awaits such a run before resolving `abort()`, and so before compaction, `/new` or quit.
- The same timer covers cases that emit no settle event (manual compaction, a run that fails to start).

This also covers TUI Esc: by its source, it calls `clearQueue()`, which discards custom follow-ups from Pi's queue (not exercised in a live TUI).

**Worker (`bootstrap/worker.ts`).** A worker whose attempt was recorded as failed or cancelled refuses the wake, and the refused run's settlement keeps the recorded failure reason.

**Behavior changes.**

- A run that is aborted or fails now starts a new run for a held prompt, about 250 ms after it settles. One abort does not wait for that run.
- Held prompts are dropped on `/new`, `/resume`, `/fork`, `/reload` and quit, and at a worker's shutdown if its last turn could not take them. Coms now sends each sender an error for every unanswered prompt.
- A prompt whose turn produced nothing (no assistant message, or aborted or failed with no text) is answered with an error instead of an empty success. This also applies to the prompt that was running when the user aborted.
- A run that ends on terminating tool results takes a held prompt as its follow-up, as before this ticket.

**Tests (`bootstrap/runtime-coms-reliability.test.ts`, real Pi 1.11.0 RPC).** Each failed on the code before its fix, except the residual-window test:

- Delivery across aborts: "Coms handoffs queued before a mid-run abort are each delivered once in new turns", "... arrives while a run is starting survives that run's abort", "... waits behind a queued human follow-up ...", "... waits behind another extension's queued steer ...", "... held during manual compaction is delivered although no run ever settles".
- Not blocking: "an RPC abort / compact does not wait for the runs of held Coms prompts", "an RPC new_session / quit does not run held Coms prompts and tells their senders", "a Coms prompt that arrives while an aborted run is settling does not delay the abort".
- Worker completion: "Coms prompts held when a worker completes are answered by the completing run", "a Coms prompt whose run a finished worker refuses is answered with an error, not an empty success". Both use an extension that mimics the worker's delivered check.
- Residual window: "a handoff stranded by a steer queued behind Coms in the same turn_end is logged".

Worker: `bootstrap/worker.test.ts` "a Coms wake that arrives after the attempt was recorded as failed does not restart it" (also asserts the reason is kept) and "... was cancelled does not start a turn".

**Remaining limits.** Besides the window in the status line: an `agent_settled` handler of another extension that runs for more than 250 ms can make an abort wait for a held prompt's run, and a `session_shutdown` handler that long can let a held prompt start a run on the session being left. Neither is tested.

- Automatic retry: if a turn fails with no text, Coms replies `run failed before a reply was produced` at that `agent_end`. When Pi then retries and succeeds, the answer is not sent, because the prompt is already answered. The error is then false (before this branch the sender got an empty success at the same point). No code change and no test.
- A shutdown waits at most 500 ms (or the ACK timeout, if shorter) for each error reply to be acknowledged. A slower sender may not be told.

**Shutdown.** The socket and registry entry are removed before the error replies are sent, and a second shutdown call waits for the first. On SIGTERM Pi otherwise exited before the replies were acknowledged and left the registry file. Tests: "SIGTERM waits for the shutdown replies and removes the Coms registration", "an unresponsive sender does not hold up an RPC new_session / quit for the acknowledgement timeout".

**Not verified:** Pi older than 1.11.0, a live TUI, and a live multi-agent run with a real model.

## Evidence (existing, read-only)

- Failing trial: `docs/token-benchmark/evidence/token-efficiency-p2/after/reads-plus-join/trial-2/` (`outcome=incomplete`, `90,825 ms`, recorded in `docs/token-benchmark/evidence/token-efficiency-p2/metadata.json`).
- Documented timeline in `docs/token-benchmark/README.md` (Limitations item 2):
  - In `a3-join`, the first handoff (`a2-orch`, `bs-360f32e7`) arrived at `21:07:10.541Z`, triggering `assistant stop=aborted` at `.552Z` while waiting for `a1-glossary`.
  - The second handoff (`a1-glossary`, `bs-81dc10dc`) arrived at **`.567Z`** — the **exact same millisecond** as `outbound_response` for `bs-360f32e7` (`.567Z`).
  - `custom_msg:coms-inbound` was never written for `bs-81dc10dc`, and `a3-join` idled until timeout (`90,825 ms`).
  - `a2-orch` logged `orphan_response` at `.567Z` and shut down at `.648Z`; this also happens in all 6 original join trials across both variants and is normal for the first sender.
- Comparison against passing trials:
  - In the 5 original passing join trials, the second `inbound_prompt` arrived `37–1,036 ms` *after* `outbound_response`.
  - In the supplementary `trial-4` pair (`docs/token-benchmark/evidence/token-efficiency-p2/supplementary/reads-plus-join-t4/`), the gaps were `165 ms` (`HEAD`) and `439 ms` (`BEFORE`). Both succeeded and did **not** reproduce the race.

## Reproduction scope

- Target the `reads-plus-join` handoff window where the second `inbound_prompt` arrives concurrently with (same millisecond / before completion of) `outbound_response` logging for the first aborted pre-admission turn.
- Compare both `BEFORE` (`d1c82db`) and `HEAD` (`fff60de` or current branch) to determine whether the race is pre-existing in `coms.ts` / `hc` delivery or introduced by the `bootstrap/worker.ts` join-path changes.
- Suggested ways to reproduce cheaply without burning live trials first:
  1. Inspect `bootstrap/worker.ts` and `coms.ts` around pre-admission abort, `outbound_response`, and concurrent `inbound_prompt` handling.
  2. Write a deterministic concurrency/interleaving test firing the second inbound handoff before the first `outbound_response` finishes logging, against both `BEFORE` and `HEAD`.
  3. Only if needed, run repeated `P2_WORKLOADS=reads-plus-join` interleaved runs using `docs/token-benchmark/scripts/run-p2-benchmark.mjs` with a fresh temp `P2_OUTPUT_DIR`.

## Acceptance criteria

- [x] Root cause identified with a deterministic reproduction (or explicit evidence proving whether `BEFORE` shares the race).
- [x] Fix implemented with a regression test covering concurrent second-handoff arrival during first-handoff `outbound_response`.
- [x] Original `after/reads-plus-join/trial-2` evidence remains untouched (do not overwrite historical benchmark artifacts).
- [x] Handoffs queued before an abort (run-startup and mid-run windows) are delivered. See "Closing the gap" for the one remaining contrived window.
