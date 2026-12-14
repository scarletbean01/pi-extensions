# 06: Investigate suspected lost second handoff race in `reads-plus-join`

**What to build:** Reproduce and determine the origin of the single `after/reads-plus-join/trial-2` timeout where the second inbound handoff arrived in the same millisecond as `outbound_response` for the first pre-admission aborted turn, then fix the root cause with a regression test without altering historical benchmark evidence.

Spec: `../spec.md` (User Story 21; Testing Decisions: Seam 4).

**Blocked by:** Pi (for the remaining windows; see "Remaining gap").

**Status:** **open, partially fixed.** On `ticket/p2-06-join-handoff-race` the trial-2 window (a handoff arriving during an aborted run's `agent_end`) is reproduced deterministically and fixed. Handoffs queued *before* an abort are still stranded. Coms now logs them, but it cannot recover them without a Pi change. Do not mark this issue complete until that blocker is resolved or explicitly accepted.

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

## Remaining gap (blocked on Pi)

The fix checks the abort signal only when a handoff *arrives*. A handoff that Coms already passed to `pi.sendMessage` before the run was aborted is still stranded. Pi puts it on `agent.followUpQueue`, and both `_startRun` and `_handlePostAgentRun` skip draining that queue once `_agentRunAbortRequested` is set. The stranded windows (Pi 1.10.0 `agent-session.js`) are:

- **Run startup:** from `_startRun` marking the session busy (`_isAgentRunActive = true`) until `runWithLifecycle` creates `activeRun`. `ctx.signal` is `undefined` in this span. It covers more than "after `ctx.abort()`, before `agent_start`": it starts *before* any abort, for example during compaction in `_prepareRun`, or while a `before_agent_start` handler awaits something (the worker's `await completionSettled`) and only then aborts.
- **Mid-run abort:** a handoff queued while the run is streaming normally, after which the run is aborted (user Esc, RPC `abort`, or the worker's cancel paths in `bootstrap/worker.ts`).

"Never appended" holds only if no later run starts. The message stays on the follow-up queue, and any later run drains it after that run's own turn. It is drained *without* passing through `before_agent_start`, so in a Bootstrap worker it lands on the `deferredHandoffs` path rather than the normal admission path. For the join, both windows are usually microtask-short, so trial-2 is covered. A worker that has aborted and is waiting idle for a handoff can still stall until its timeout.

**Why Coms cannot recover these without Pi changes** (checked against Pi 1.10.0):

- Extensions cannot read, drain or remove `agent.followUpQueue`. `clearQueue()`, `getFollowUpMessages()`, `agent.continue()` and `peekQueuedMessages()` are not on the extension context. The queue preview appears only in the `agent_before_settle` boundary context, and Pi skips that boundary for aborted runs.
- `ctx.hasPendingMessages()` counts only the session's *user* steer and follow-up texts (`_steeringMessages` and `_followUpMessages`), not custom messages queued with `agent.followUp`. It is `false` for a stranded Coms handoff, so it cannot be used to detect one.
- Re-sending the handoff to start a fresh run would deliver it twice, because the stranded copy is drained after the new run's first turn and cannot be removed. Starting a run with any other trigger message costs an extra model turn and still bypasses `before_agent_start` for the stranded copy.

Closing the gap needs one of these from Pi: drain (or hand back) follow-ups when an aborted run settles, expose queue read and remove operations to extensions, or expose a "this run will not drain follow-ups" signal from the moment the session becomes busy.

**Diagnostic (this branch):** Coms tracks each handoff it passed to Pi until that handoff's `coms-inbound` message starts. On `agent_settled` with `aborted: true`, it writes a `coms-log` entry `{ event: "inbound_stranded", msg_id }` for every handoff still waiting, so the stall is visible in transcripts. Test: "a Coms handoff queued before a mid-run abort is logged as stranded and only runs when a later turn starts". It uses a real Pi RPC process and an RPC `abort` sent while the provider request is held open. It fails without the diagnostic. It also shows that a later prompt drains the stranded handoff and routes its reply.

**Known lower-risk side effects of the held-delivery fix (not changed):**

- If a worker calls `ctx.abort(); ctx.shutdown()` while a handoff is held, the held handoff starts a run from `agent_settled`. `_emitAgentSettled` awaits that deferred run before the original prompt returns. The worker's `before_agent_start` is expected to abort it again, so no model call should happen, but Coms may still try to send a reply during shutdown. Before the fix, the handoff was simply stranded.
- `heldInbound` is not cleared on `session_start`, so a handoff held across a session switch is delivered into the new session.

**Compatibility:** held delivery relies on `agent_settled` and `ctx.signal`, and has been verified only on Pi 1.10.0. Without `ctx.signal`, `currentRunAborted()` is `false` and Coms behaves as before the fix.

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
- [ ] Handoffs queued before an abort (run-startup and mid-run windows) are delivered. **Blocked on Pi:** see "Remaining gap". Coms only logs them as `inbound_stranded`.
