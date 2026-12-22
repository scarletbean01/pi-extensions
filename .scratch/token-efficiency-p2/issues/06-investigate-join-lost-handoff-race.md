# 06: Investigate suspected lost second handoff race in `reads-plus-join`

**What to build:** Reproduce and determine the origin of the single `after/reads-plus-join/trial-2` timeout where the second inbound handoff arrived in the same millisecond as `outbound_response` for the first pre-admission aborted turn, then fix the root cause with a regression test without altering historical benchmark evidence.

Spec: `../spec.md` (User Story 21; Testing Decisions: Seam 4).

**Blocked by:** None. The former Pi blocker was worked around in `coms.ts` (see "Closing the gap").

**Status:** done with exceptions — the trial-2 window and the run-startup and mid-run windows are fixed. One contrived window remains: an extension loaded after Coms queues its own steer or follow-up in the same `turn_end`, and that turn is then aborted.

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

- At `turn_end` of a run's last turn (not aborted or failed, no tool calls, nothing else queued, per `ctx.hasPendingMessages()` and the boundary's `pendingMessages`). Pi then takes it as a follow-up of the same run, as before. One per turn, or all under `followUpMode: "all"` (read from settings).
- Otherwise on `agent_settled`, one prompt per settle, as a new run.
- A 250 ms poll of `ctx.isIdle()` covers cases that emit neither event (manual compaction, a run that fails to start).

This also covers TUI Esc: by its source, it calls `clearQueue()`, which discards custom follow-ups from Pi's queue (not exercised in a live TUI).

**Worker guard (`bootstrap/worker.ts`).** Because held prompts now arrive right after an aborted run, a worker whose attempt was recorded as failed or cancelled now refuses the wake. Before, it would admit or start another turn.

**Behavior changes.** A run that ends on a terminating tool result gets a held prompt in a new run (through `before_agent_start`) rather than as an in-run follow-up. Held prompts are lost on session shutdown, as queued ones were.

**Tests (`bootstrap/runtime-coms-reliability.test.ts`, real Pi 1.11.0 RPC).** Written first and seen to fail on the old code, except the terminating-tool regression guard and the residual-window test:

- "Coms handoffs queued before a mid-run abort are each delivered once in new turns" (replaces the old "logged as stranded" test)
- "a Coms handoff that arrives while a run is starting survives that run's abort"
- "a Coms handoff waits behind a queued human follow-up and survives that turn's abort"
- "a Coms handoff waits behind another extension's queued steer and survives that turn's abort"
- "a Coms handoff held over a terminating tool result starts its own turn without an extra model call"
- "a Coms handoff held during manual compaction is delivered although no run ever settles"
- "a handoff stranded by a steer queued behind Coms in the same turn_end is logged" (the residual window)

Worker guard: `bootstrap/worker.test.ts` "a Coms wake that arrives after the attempt was recorded as failed does not restart it" and "... was cancelled does not start a turn".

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
