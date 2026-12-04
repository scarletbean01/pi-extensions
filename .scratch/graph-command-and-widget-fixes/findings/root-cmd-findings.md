# Root Cause Diagnosis & Fix Plan: Root Command Node Causes Successor to Hang

## 1. Executive Summary & Root Cause

**Root cause:** A **release-barrier / Coms-readiness race** on the **receiving** node causes inbound handoffs delivered by a fast root command node to be **ACKed over Coms and then permanently aborted/dropped** before the successor finishes its `release.json` poll loop (`released === false`).

Because a command node (`command-runner.ts`, bare Node.js) boots ~400–1500 ms faster than an agent node (`pi` + extensions), the agent successor is almost always the last node to write `<instance>.ready.json`, immediately enters `await delay(100)` (`worker.ts:1048`), and is still asleep with `released === false` when the root command node wakes (50 ms poll, `command-runner.ts:518,1902`), executes its command, writes its result + durable offer, and delivers its Coms wake-up.

### Primary Defects (exact `file:line`)

1. **Agent successor (`bootstrap/worker.ts`) — deterministic hang for fast root commands (`< ~100 ms`):**
   - `bootstrap/lifecycle.ts:729-734` loads `coms.ts` before `worker.ts`. During `session_start`, `coms.ts:947,970` binds the Unix socket and writes the registry entry **before** `worker.ts` finishes startup.
   - `bootstrap/worker.ts:1014-1049` (`finishStartup`, called directly in `session_start` at `worker.ts:1260` or from `/bootstrap-launch` when `allowedSkills` is set at `worker.ts:1236-1248`) writes `<instance>.ready.json`, sets `initialized = true`, and loops `while (!released)` with `await delay(100)` (`worker.ts:1048`).
   - While `worker.ts` is suspended at `await delay(100)`, the Node event loop stays live. When the root command node finishes and sends the handoff prompt via `sendViaUnixComs` (`command-runner.ts:769,1349`), `coms.ts:731-784` (`handlePrompt`) immediately calls:
     - `pi.sendMessage({ customType: "coms-inbound", ... }, { deliverAs: "followUp", triggerTurn: true })` (`coms.ts:752-764`)
     - `ackOk(socket, env.msg_id)` (`coms.ts:773`)
   - The root command node receives `ack`, marks `<dest>.handoff-offer.json` as `state: "queued"`, writes `completion.delivery = "sent"`, and exits (`command-runner.ts:1353-1389`).
   - Inside the agent successor, Pi immediately fires `before_agent_start` for the `coms-inbound` message **while `released` is still `false`**.
   - **`bootstrap/worker.ts:1546`** executes:
     ```ts
     if (!config || !released) { if (pi.getFlag("bootstrap-worker-config") && !detached) ctx.abort(); return; }
     ```
     This aborts the turn (`agent_settled { aborted: true }`, flashing `Operation aborted` in the TUI) and **permanently discards the `coms-inbound` handoff** without writing a claim or rejection.
   - Milliseconds later, `finishStartup` wakes from `delay(100)`, validates `release.json`, sets `released = true` (`worker.ts:1044`), writes `progress.json { state: "waiting" }`, and starts `predecessorTimer`. Pi then delivers the CLI `startup_message`, which `worker.ts:1495` intercepts as a follower (`if (config.predecessor) return { action: "handled" as const };`).
   - `predecessorTimer` (`worker.ts:868-992`) never replays a dropped handoff:
     - `worker.ts:953` skips `admission(config, record)` whenever `record.completion.delivery === "sent"` — so even if the root command **failed** (`status: "failure"`), the successor does not settle as `blocked`!
     - `worker.ts:956-959` only polls/replays offers when `handoffOwnershipWait(incoming)` is active (a `write_paths` conflict record already written after validating a handoff).
   - The successor hangs in `waiting` for the entire `dependency_wait_timeout_ms` (default **300,000 ms = 5 minutes**, `bootstrap/cancellation.ts:15`), then fails with `needs_attention`: `No predecessor progress or handoff from <pred> for 300000ms`.
   - The same `!released` drop also exists for pane wake-up lines at **`bootstrap/worker.ts:1486`** (`if (!initialized || !released) return { action: "handled" as const };`).

2. **Command successor (`bootstrap/command-runner.ts`) — same race with narrower window:**
   - `bootstrap/command-runner.ts:1849-1863` starts the Unix Coms server and writes `<instance>.ready.json` before entering `while (!released)` polling every `pollIntervalMs = 50 ms` (`command-runner.ts:518,1866-1903`).
   - **`bootstrap/command-runner.ts:1805-1822`** unconditionally writes `ack` **before** checking `released`:
     ```ts
     } else if (msg.type === "prompt" && typeof msg.prompt === "string") {
         safeWrite(JSON.stringify({ type: "ack", msg_id: msg.msg_id ?? "" }) + "\n");
         if (msg.prompt.startsWith(`bootstrap-cancel:${config.token}:${config.instance_id}`)) {
             ...
         } else if (released && (inboundSources.length > 0 || ownLoop(config) !== undefined)) {
             void tryAdmitInboundMessage({ sender_session: msg.sender_session, content: msg.prompt });
         }
     }
     ```
   - Whenever a fast root command node wakes and completes before a command successor exits its `delay(pollIntervalMs)`, the command successor **ACKs the prompt and silently drops it**.
   - Once `released = true`, `start()` enters `startPredecessorWatcher()` (`command-runner.ts:1710-1783,2045`), which likewise skips `admission()` when `completion.delivery === "sent"` (`command-runner.ts:1754`) and hangs until `dependency_wait_timeout_ms` (`No upstream progress or handoff for <ms>`).

### Why Existing Tests Missed It

- Unit/fixture tests (`command-node.test.ts` `runFixture`) pass `skipComsServer: true` and deliver handoffs synchronously after both nodes are already started and released.
- Subprocess tests in `command-node.test.ts:898-906` spawned `step_two` **after** `release.json` already existed and waited for `step_two` to finish startup before spawning `step_one`.
- Runtime Pi tests (`runtime-smoke.test.ts`, `runtime-pane-fallback.test.ts:161-166`) explicitly wrote `release.json`, sent `second.startup_message`, and waited for `second` to consume it **before** starting `first`.
- In real agent-root runs, the root agent spends seconds on an LLM turn before calling `bootstrap_complete`, so successors always finish `delay(100)` long before any handoff arrives.

### Hypotheses Checked and Ruled Out (plus Secondary Finding)

| Hypothesis | Verdict | Evidence |
|---|---|---|
| Successor Coms endpoint/readiness not registered before root starts | **Ruled out** | `lifecycle.ts:2718-2758` verifies every node's `ready.json`, Coms registry JSON, and `processAlive` before writing `release.json`. In repro, Coms connected and received `ack` (`transport: "coms"`). |
| Successor expects a trigger message never sent when predecessor is command | **Ruled out** | `lifecycle.ts:2546,2614-2631` gives every agent its `startup_message`; followers intentionally consume it (`worker.ts:1495`) and wait for `bootstrap-handoff:...`. Scenario 2 (`500 ms` root command) succeeded end-to-end (`providerCalls=1`, `outcome=succeeded`). |
| Successor admission fails on `command_evidence` / `persona_name` | **Ruled out** | `node-admission.ts:69-100` (`sourceExpectation`) resolves `kind: "command"`, `command`, `args`, `working_directory` from roster/manifest; Scenario 2 claimed and completed with zero rejections. |
| `command-runner.ts` lacks pane-wake fallback / `targetEndpoint` on Coms failure | **Real secondary gap (not primary cause)** | `command-runner.ts:769-779,1349-1369` omits `targetEndpoint: ready.endpoint` in `sendViaUnixComs`, has no `isComsFallbackEligibleError` + `host.sendWakeUp` fallback (unlike `worker.ts:2517-2579`), and never calls `recordHandoffTransportOutcome`. Not triggered in this bug (Coms ACKed), but worth addressing as a clearly scoped secondary hardening step. |

---

## 2. Live Millisecond Trace (Observed)

From `/home/deplague/.hermes/cache/scratch/claude-1000/s/606838357113/scratchpad/trace-repro.ts` running real `BootstrapService`, real `command-runner.ts`, real `coms.ts`, real `worker.ts`, and real `pi` in a PTY (exact `.sh` launchers):

```text
=== fast-0ms (node -e 'console.log({ok:true})' -> agent, graph, PTY) ===
  t = -172ms   second_agent: ext_load
  t =  -15ms   second_agent: session_start_enter ("startup")
               -> writes a2-second-agent.ready.json, enters while (!released) await delay(100)
  t =    0ms   lifecycle.ts writes release.json (first_cmd was already ready & polling at 50ms)
  t =  +61ms   first_cmd: command exits 0, writes a1-first-cmd.result.json
  t =  +63ms   first_cmd: writes a2-second-agent.from-a1-first-cmd.handoff-offer.json (offered)
  t =  +66ms   first_cmd: sends Coms prompt -> second_agent coms.ts ACKs -> offer marked queued, delivery="sent"
  t =  +66ms   second_agent: before_agent_start (customType="coms-inbound") while released===false
               -> worker.ts:1546 calls ctx.abort() and returns!
  t =  +70ms   second_agent: agent_start -> message_start (coms-inbound)
  t =  +75ms   second_agent: agent_end -> agent_settled { aborted: true }  (handoff dropped!)
  t =  +90ms   second_agent: delay(100) ends, reads release.json, sets released=true, writes progress "waiting"
  t =  +99ms   second_agent: input ("bootstrap-start:...:a2-second-agent") -> handled (follower)
  t = +2590ms  second_agent: predecessorTimer expires -> needs_attention ("No predecessor progress or handoff...")

=== medium-150ms (150ms root command -> agent, graph, PTY) ===
  t =  +102ms  second_agent: input ("bootstrap-start:...") after released=true
  t =  +192ms  first_cmd: sends Coms prompt -> offer queued
  t =  +193ms  second_agent: before_agent_start (coms-inbound) while released===true -> claims handoff!
  t =  +248ms  second_agent: completes bootstrap_complete -> outcome=succeeded, providerCalls=1
```

---

## 3. Affected Topologies, Forms, and Modes

| Topology / Form | Root Command Scenario | Affected? | Notes |
|---|---|---|---|
| `graph` (node form) | `cmd (root) -> agent` | **Yes (near-100% for fast cmds)** | Both without `allowedSkills` (`session_start`) and with `allowedSkills` (`/bootstrap-launch`). |
| `graph` (node form) | `cmd (root) -> cmd` | **Yes (racy)** | Hits `command-runner.ts:1806,1819` whenever `cmd1` finishes while `cmd2` is in `delay(50)`. |
| `graph` (fan-out) | `cmd (root) -> [n2, n3, ...]` | **Yes** | Every fan-out child still in `!released` drops its wake and hangs. |
| `graph` (join) | `cmd1 (root) + cmd2 (root) -> join` | **Yes** | Stuck whenever the *last* inbound root finishes before the join crosses `released = true`. (If a slower agent root finishes later, its wake rescues the earlier dropped command wake via `evaluateJoinHandoff` reading all offers from disk.) |
| `graph` + review loop | `cmd (root) -> agent -> decision` or `cmd (root, loop target) -> decision` | **Yes** | Attempt 1 hangs; if `cmd` is loop target, `cmd` remains parked while successor times out to `needs_attention`. (`agent (root) -> cmd (decision)` is unaffected because all nodes are released before the root agent finishes its LLM turn.) |
| `chain` (node form) | `cmd (step 1) -> agent` or `cmd -> cmd` | **Yes (identical to `graph`)** | Reproduced live in Scenario 3 (`repro-root-cmd.ts`). Command nodes always use node form (`lifecycle.ts:445`). |
| `chain` + review loop | `cmd (step 1) -> ... -> decision` | **Yes** | Identical attempt-1 release race. |
| `team` | `cmd` + `agent` peers | **No** | No inbound/outbound edges (`lifecycle.ts:544`, `command-runner.ts:1264`); every agent starts independently via its own `startup_message`. |
| Standalone vs Factory | Both | **Both affected** | Factory runs can have an even wider `!released` window on the successor because `verifyFactoryReleaseAuthority` + `requireManagedTaskInput` (`worker.ts:1034-1035`) execute before `released = true`. |
| Host backend (`herdr` vs `hc`) | Both | **Both affected** | Race is purely between `release.json`, `command-runner.ts`, `coms.ts`, and `worker.ts`. |

---

## 4. Minimal Reproductions

Two runnable scripts were created in the scratchpad (zero repo edits):

1. **Full end-to-end repro (real `BootstrapService`, real `command-runner.ts`, real `coms.ts`, real `worker.ts`, real `pi` in PTY):**
   - Script: `/home/deplague/.hermes/cache/scratch/claude-1000/s/606838357113/scratchpad/repro-root-cmd.ts`
   - Run: `node --experimental-strip-types /home/deplague/.hermes/cache/scratch/claude-1000/s/606838357113/scratchpad/repro-root-cmd.ts`
   - Observed results:
     - Scenario 1 (`graph`, 0 ms cmd -> agent): **STUCK** (`offer.state="queued"`, `claim=false`, `providerCalls=0`, `outcome=needs_attention`)
     - Scenario 2 (`graph`, 500 ms cmd -> agent): **PASS** (`claim=true`, `providerCalls=1`, `outcome=succeeded`)
     - Scenario 3 (`chain`, 0 ms cmd -> agent): **STUCK** (`offer.state="queued"`, `claim=false`, `providerCalls=0`, `outcome=needs_attention`)
     - Scenario 5 (`graph`, 0 ms cmd -> agent + `allowedSkills`): **STUCK** (`Operation aborted` in TUI, `claim=false`, `providerCalls=0`, `outcome=needs_attention`)

2. **Timestamped hook trace + deterministic `cmd -> cmd` repro:**
   - Script: `/home/deplague/.hermes/cache/scratch/claude-1000/s/606838357113/scratchpad/trace-repro.ts`
   - `cmd -> cmd` deterministic repro (via `createCommandDriver` with `pollMs: 10` on root `c1` and `pollMs: 150` on successor `c2` over real Unix Coms sockets): `c1` exits 0 with `delivery="sent"` and `offer.state="queued"`, while `c2` ACKs and drops the prompt at `command-runner.ts:1819`, then records `disposition.state = "needs_attention"` (`No upstream progress or handoff for 800ms`) with `claim exists: false`.

---

## 5. ADR Alignment

- **ADR 0001 (Agents drive graph execution; there is no scheduler):** Preserved. Nodes remain self-coordinating; no dispatcher scheduler is introduced.
- **ADR 0003 (The handoff offer is the only authority; a wake-up is a hint):** Preserved. Buffering a pre-release wake confers zero authority; after `released = true`, the replayed wake passes through the exact same durable offer verification (`evaluateHandoff` / `evaluateJoinHandoff`) and exclusive claim (`claimHandoff` / `claimJoinHandoff`) before any model/command work executes.
- **ADR 0005 (Stable prompt prefix & immutable loop system prompt):** Unaffected.
- **ADR 0007 (Command decision nodes):** Preserved and fixed for attempt-1 handoffs from root command loop targets.
- No accepted ADR is contradicted.

---

## 6. Recommendation & Rejected Alternatives

### Recommended Approach: Receiver-Side Pre-Release Handoff Buffering + Post-Release Replay (in both `worker.ts` and `command-runner.ts`)

1. **In `bootstrap/worker.ts`:**
   - Buffer pre-release `coms-inbound` / `bootstrap-pane-wake` handoff messages (matching `bootstrap-handoff:${config.token}:`) in a bounded in-memory map (`preReleaseHandoffs`, cap 64) when `before_agent_start` runs with `!released`, tracking `preReleaseAbortInFlight` across the `ctx.abort()` -> `agent_settled` boundary.
   - Buffer pre-release pane wake-up lines (`parsePaneWakeLine(event.text)`) in `input` (`worker.ts:1486`) in a bounded set (`preReleasePaneWakes`, cap 64) when `initialized && !released`.
   - Immediately after `finishStartup` validates `release.json` (`released = true`), passes restart/cancel/fail-fast checks, and starts timers (`worker.ts:1096`), flush buffered pre-release handoffs (or defer flushing to `agent_settled` if `preReleaseAbortInFlight` is still true so we never race Pi's abort teardown).
   - Reduce `worker.ts:1048` release-barrier poll interval from `100 ms` to `25 ms` (matching/beating `command-runner.ts`'s `50 ms` so in the common case agents cross the barrier before fast commands even finish, avoiding transient `Operation aborted` TUI flashes without relying on timing for correctness).
2. **In `bootstrap/command-runner.ts`:**
   - Buffer pre-release Coms prompts matching `bootstrap-handoff:${config.token}:` in a bounded array (`preReleaseInbound`, cap 64) inside `startComsEndpoint` (`command-runner.ts:1819`) when `!released` and `(inboundSources.length > 0 || ownLoop(config) !== undefined)`.
   - Drain `preReleaseInbound` sequentially right after `startPredecessorWatcher()` (`command-runner.ts:2045`), once `released = true` and all restart/pgid/cancel/claim checks have passed.
3. **Secondary hardening (separate commit/step in `bootstrap/command-runner.ts`):**
   - Pass `targetSessionOrInstance: ready.session_id` and `targetEndpoint: ready.endpoint` to `sendViaUnixComs` (`command-runner.ts:769-779`), matching `worker.ts:2524-2525`.
   - Add `isComsFallbackEligibleError` + `host.sendWakeUp` pane-wake fallback and `recordHandoffTransportOutcome` to `command-runner.ts:1338-1370`, matching `worker.ts:2539-2585`.

### Rejected Alternatives

1. **NACK pre-release prompts in `coms.ts` / `command-runner.ts` and retry on the sender:**
   - *Rejected:* `coms.ts` is a general peer-to-peer messaging extension with no knowledge of Bootstrap's `release.json` barrier; coupling them breaks separation of concerns. In `handoff.ts:996`, a `nack` produces `coms: refused:`, which is non-retryable and ineligible for pane-wake fallback (`pane-wake.ts:76-79`). Moving retry loops onto every sender (`worker.ts`, `command-runner.ts`, `recovery.ts`) adds protocol complexity and still breaks if a sender exits or differs in version.
2. **Two-stage release barrier in `lifecycle.ts` (or fixed sleep before root start):**
   - *Rejected:* A fixed sleep (e.g., 200 ms) is a racy band-aid that breaks under CPU load or SQLite contention during factory `verifyFactoryReleaseAuthority`. A true two-phase barrier (`release-followers.json` -> `<follower>.released.json` -> `release-roots.json`) introduces new persisted barrier files, complicates factory release authority / exclusivity (`lifecycle.ts:2769-2776`, `factory-evidence.ts`) and crash reconciliation, and adds launch latency to every run.
3. **Poll durable `handoff-offer.json` files inside `predecessorTimer` and self-admit without a wake-up:**
   - *Rejected:* Breaks the existing contract explicitly asserted by `bootstrap/graph-joins.test.ts:817-840` (an offer on disk without a wake-up notification must time out with `"its handoff offer is on record but no notification admitted the join"` rather than silently self-admitting), adds polling latency on the hot path, and does not cover legacy runs without `handoff_protocol: 1`.

---

## 7. Concrete Implementation Plan

### Files Touched
- `bootstrap/worker.ts` (primary fix: pre-release buffer/replay + 25 ms release poll)
- `bootstrap/command-runner.ts` (primary fix: pre-release inbound buffer/drain; secondary: `targetEndpoint` + pane-wake fallback parity)
- Tests:
  - `bootstrap/worker.test.ts` (unit tests for pre-release `coms-inbound`, `agent_settled` abort-in-flight race, pre-release join wakes, pre-release pane wake, pre-release cancel/abort discard, reload/replace clearing)
  - `bootstrap/command-node.test.ts` (unit + real-socket tests for `cmd -> cmd` release race and optional command-runner pane-wake fallback)
  - `bootstrap/runtime-smoke.test.ts` (real `command-runner.ts` root -> real `pi` successor graph/chain + `allowedSkills` end-to-end test where both wait on `release.json`)

### Interfaces & State Changes (in-memory only; zero on-disk schema changes)

- **No persisted file format or version changes.** (`manifest.json`, `release.json`, `handoff-offer.json`, `handoff.json`, `ready.json`, and `WorkerConfig` stay untouched.)
- In `bootstrap/worker.ts`:
  - `const preReleaseHandoffs = new Map<string, Parameters<ExtensionAPI["sendMessage"]>[0]>();` (cap 64)
  - `const preReleasePaneWakes = new Set<string>();` (cap 64)
  - `let preReleaseAbortInFlight = false;`
  - Helper `flushNextPreReleaseWake(ctx: ExtensionContext): boolean`:
    - Guard: returns `false` unless `config && released && !detached && !completed && !started && !holdForAttention && !failureRecorded && !preReleaseAbortInFlight`.
    - First, if `preReleaseHandoffs.size > 0`: pops the first `[id, msg]` entry and calls `pi.sendMessage(msg, { deliverAs: "followUp", triggerTurn: true })` (if `typeof pi.sendMessage === "function"`), returns `true`.
    - Else if `preReleasePaneWakes.size > 0`: pops the first `wakeHandoffId` and invokes `void handlePaneWake(wakeHandoffId, ctx)`, returns `true`.
- In `bootstrap/command-runner.ts`:
  - `const preReleaseInbound: InboundComsMessage[] = [];` (cap 64)

### Ordered Implementation Steps

1. **`bootstrap/worker.ts` — Pre-release capture & cleanup:**
   - Declare `preReleaseHandoffs`, `preReleasePaneWakes`, `preReleaseAbortInFlight` beside `deferredHandoffs` (`worker.ts:157`).
   - Clear all three in:
     - `failStartup` (`worker.ts:999`)
     - `session_start` replacement branch `new`/`resume`/`fork` (`worker.ts:1107`)
     - `recordCancelled` (`worker.ts:279`) and `endWithoutExecuting` (`worker.ts:438`)
     - `session_shutdown` (`worker.ts:3035`)
   - In `input` (`worker.ts:1486`): when `config && initialized && !released && !detached && event.text !== config.startup_message && !event.images?.length`, check `parsePaneWakeLine(event.text)`; if present and `preReleasePaneWakes.size < 64`, add to `preReleasePaneWakes`, then return `{ action: "handled" as const }`.
   - In `before_agent_start` (`worker.ts:1546`): when `!config || !released`:
     - If `config && !released && !detached && event.messageType === "custom" && isHandoffInbound(event.message) && typeof event.message.content === "string" && event.message.content.includes(\`bootstrap-handoff:${config.token}:\`)`:
       - Compute `id = typeof event.message.details?.msg_id === "string" ? event.message.details.msg_id : \`pre-release:${preReleaseHandoffs.size + 1}\``.
       - If `preReleaseHandoffs.size < 64`, store `{ customType, content, display, details }` in `preReleaseHandoffs` (preserving `details.sender_session` verbatim).
     - If `pi.getFlag("bootstrap-worker-config") && !detached`: set `preReleaseAbortInFlight = true` before calling `ctx.abort()`.
2. **`bootstrap/worker.ts` — Post-release replay & faster barrier poll:**
   - Change `await delay(100)` (`worker.ts:1048`) to `await delay(25)`.
   - In `finishStartup` (`worker.ts:1096`), immediately after `startWorkerTimers(ctx)`:
     - If `completed || holdForAttention || failureRecorded`: clear `preReleaseHandoffs` and `preReleasePaneWakes`.
     - Else: call `flushNextPreReleaseWake(ctx)`.
   - In `agent_settled` (`worker.ts:3008-3032`):
     - Always clear `preReleaseAbortInFlight = false` at entry (before the `if (!config || !released) return;` guard so an abort that settles before `released = true` clears the flag properly!).
     - After `if (!config || !released) return;`, in the `!completed` branch (before `if (!started || !admitted) return;` at `worker.ts:3029`), if `!started && !holdForAttention`: call `flushNextPreReleaseWake(ctx)` — this handles BOTH (a) `released = true` flipping during the narrow window between `before_agent_start`'s `ctx.abort()` and `agent_settled`, and (b) multi-source join wakes where wake 1 returned `wait` and wake 2 is queued behind it.
   - Once a turn is admitted (`started = true` at `worker.ts:1971`), clear any remaining `preReleaseHandoffs` / `preReleasePaneWakes` (for joins, `evaluateJoinHandoff` already consumed all edges; for single-edge, any duplicate would just abort harmlessly).
3. **`bootstrap/command-runner.ts` — Pre-release buffer & drain:**
   - Declare `const preReleaseInbound: InboundComsMessage[] = [];` beside `joinWakeSources` (`command-runner.ts:479`).
   - Clear `preReleaseInbound.length = 0` in `settleNow()` (`command-runner.ts:484`), `shutdown()` (`command-runner.ts:2076`), and pre-release cancellation/abort paths (`command-runner.ts:1867-1900`).
   - In `startComsEndpoint` (`command-runner.ts:1819-1821`):
     ```ts
     } else if (inboundSources.length > 0 || ownLoop(config) !== undefined) {
         if (released) {
             void tryAdmitInboundMessage({ sender_session: msg.sender_session, content: msg.prompt });
         } else if (msg.prompt.includes(`bootstrap-handoff:${config.token}:`) && preReleaseInbound.length < 64) {
             preReleaseInbound.push({ sender_session: msg.sender_session, content: msg.prompt });
         }
     }
     ```
   - In `start()` (`command-runner.ts:2044-2046`), right after `startPredecessorWatcher()`:
     ```ts
     const queued = preReleaseInbound.splice(0);
     for (const inbound of queued) {
         if (completed || started || holdForAttention) break;
         await tryAdmitInboundMessage(inbound);
     }
     ```
4. **(Secondary / Optional Follow-up Step) `bootstrap/command-runner.ts` — Delivery parity:**
   - Pass `targetSessionOrInstance: ready.session_id` and `targetEndpoint: ready.endpoint` to `sendViaUnixComs` (`command-runner.ts:769-779`).
   - Add `isComsFallbackEligibleError` + Host `sendWakeUp` fallback and `recordHandoffTransportOutcome` in `command-runner.ts:1338-1370` (mirroring `worker.ts:2539-2585`, gating on `offer` and skipping when `options.skipComsServer` / `options.sendComs` unless explicitly injected for tests).

---

## 8. Invariants, Risks, and Human Decisions

### Invariants That Must Hold
1. **No pre-release side effects:** Neither `worker.ts` nor `command-runner.ts` may claim a handoff, invoke a model, run a tool, or spawn a command before `release.json` (and factory release authority when managed) has been validated (`released === true`).
2. **Exactly-once admission:** Every replayed pre-release wake passes through the normal `evaluateHandoff` / `evaluateJoinHandoff` + exclusive `claimHandoff` / `claimJoinHandoff` path; duplicates remain harmless no-ops.
3. **Fail-closed pre-release cancellation/abort:** If `abort.json`, pre-release cancel, or release validation fails, all buffered pre-release wakes are discarded and never execute.
4. **No cross-session leakage:** Replacing a worker session (`/new`, `/resume`, `/fork`) or shutting down clears all buffered pre-release wakes.
5. **Existing unnotified-offer timeout semantics preserved:** `graph-joins.test.ts:817-840` continues to pass unchanged (an offer on disk with no received notification still times out with the diagnostic reason rather than self-admitting).

### Risks & Mitigations
- **Risk 1 (Pi abort teardown vs `sendMessage` ordering):** If `released = true` flips between `before_agent_start`'s `ctx.abort()` and `agent_settled`, calling `pi.sendMessage` immediately in `finishStartup` could race Pi's abort teardown.
  - *Mitigation:* `preReleaseAbortInFlight` defers flushing to `agent_settled` whenever an abort is in flight, and clears `preReleaseAbortInFlight` *before* the `!released` guard in `agent_settled`. Must be covered by a unit test AND a real-Pi runtime test.
- **Risk 2 (Transient `Operation aborted` TUI message when a 1 ms command still beats 25 ms poll):** Even with `delay(25)` in `worker.ts`, an ultra-fast `/bin/true` command can occasionally beat the 25 ms poll and cause one aborted pre-release turn before immediate replay succeeds. Functionally completely harmless, though visually noisy in the TUI.
  - *Mitigation:* Acceptable because correctness is 100% guaranteed; if eliminating even that rare visual flash is desired later, `fs.watch(config.session_dir)` waking the `while (!released)` wait immediately on `release.json` creation can be added orthogonally.
- **Risk 3 (Unbounded memory if spammed before release):**
  - *Mitigation:* Only buffer messages containing `bootstrap-handoff:${config.token}:` (requiring the per-run secret token) and cap buffers at 64 entries.

### Decisions Belonging to the Human
1. **Bundle secondary `command-runner.ts` pane-wake fallback parity in the same PR or split into a separate ticket?**
   - Recommendation: Keep the primary release-barrier buffering fix (`worker.ts` + `command-runner.ts`) focused and fast to land; track `command-runner.ts` pane-wake fallback parity as a separate follow-up (or second commit) since it requires Host-injected tests in `command-node.test.ts` and is not the cause of this hang.
2. **Release-barrier poll interval in `worker.ts` (`25 ms` vs `fs.watch`):**
   - `25 ms` is a 1-line change with zero platform/inode watcher quirks; `fs.watch` + fallback timer is slightly more code but virtually eliminates even the rare TUI `Operation aborted` flash.

---

## 9. Test Strategy

1. **Unit tests (`bootstrap/worker.test.ts`):**
   - `before_agent_start` receives `coms-inbound` handoff while `released === false` (in `finishStartup` wait) -> calls `ctx.abort()`, buffers message, makes zero claims/provider calls before release -> after `release.json` is written and `agent_settled` fires, replays message via `pi.sendMessage`, claims handoff, and admits turn.
   - Both orderings of the abort race: (a) `agent_settled` fires *before* `released = true`, and (b) `released = true` happens *between* `before_agent_start` (`ctx.abort()`) and `agent_settled`.
   - Pre-release `coms-inbound` for a **join** node (two buffered sources arriving pre-release).
   - Pre-release `coms-inbound` from a **failing** root command (`status: "failure"`, `delivery: "sent"`) -> replays post-release and immediately settles successor as `blocked` (not 5-minute timeout to `needs_attention`).
   - Pre-release pane wake-up (`[BOOTSTRAP_WAKE handoff=...]`) in `input` while `!released` -> buffered and dispatched via `handlePaneWake` after `released = true`.
   - Pre-release `abort.json` / pre-release cancel -> buffered handoffs are discarded and never replayed.
   - Pre-release forged token / non-handoff message -> not buffered.
2. **Unit & real-socket tests (`bootstrap/command-node.test.ts`):**
   - Deterministic `cmd1 -> cmd2` release race (`createCommandDriver` with `pollMs: 10` on root `c1`, `pollMs: 150` on successor `c2`, real Unix Coms sockets, `release.json` written after both are ready): `c2` buffers pre-release Coms prompt, drains after `released = true`, executes, and run succeeds.
   - Pre-release cancel on `c2` discards buffered prompt and records `cancelled` without executing.
   - Root command node in a review loop (`cmd_build (root) -> cmd_gate (decision, on_reject: cmd_build)`) with staggered `pollMs` completes revision loop without hanging.
3. **Real-Pi runtime integration test (`bootstrap/runtime-smoke.test.ts`):**
   - `BootstrapService.generate()` with `topology: "graph"` and `topology: "chain"`: fast root command node (`node -e 'console.log(...)'` or `/bin/true`) -> real `pi` agent successor (both without `allowedSkills` and with `allowedSkills`), both launched before `release.json` (no artificial serialization), verifying `outcome.state === "succeeded"`, `handoff.state === "accepted"`, and zero timeout hangs.
4. **Regression check:**
   - Run existing `bootstrap/worker.test.ts`, `bootstrap/command-node.test.ts`, `bootstrap/graph-joins.test.ts` (specifically verifying `graph-joins.test.ts:817-840` still passes), `bootstrap/handoff.test.ts`, and `bootstrap/runtime-smoke.test.ts`.
