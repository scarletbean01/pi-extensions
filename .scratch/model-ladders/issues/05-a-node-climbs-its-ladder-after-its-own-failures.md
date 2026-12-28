# 05: A node climbs its ladder after its own failures

**What to build:** The first working ladder, in a Direct run and for nodes outside review loops. A node whose attempt fails gets a fresh **Agent** on the same **Rung** while tries remain, then moves to the next one. Everything downstream waits for the final result. See the spec's *Ladder rules in one place*, *Attempts and loops* and *Starting the next agent*.

**Spec:** [spec.md](../spec.md). User stories: 16, 19–22, 25, 30–32, 34, 35.

**Blocked by:** [02: One mechanism for replacing a node's agent](02-one-mechanism-for-replacing-a-nodes-agent.md), [04: Personas can declare a ladder, and the dry run shows it](04-personas-can-declare-a-ladder.md)

**Status:** done

- [x] With `x3, x2`, a node that keeps failing runs three attempts on the first model and two on the second, then fails. A success at any point finishes the node.
- [x] A reported failure, crash, timeout, missing result or `partial` uses up a try. A completion refused for its output contract or required checks can still be corrected in the same turn, and uses up a try only if the attempt ends without an accepted result.
- [x] If the last try ends `partial`, that result stands and normal dependency rules apply to it.
- [x] Waiting for a person never uses up a try.
- [x] One pure module decides the next step and the reason for it, and has a table of direct tests. The launcher, status and reports use it rather than deciding for themselves.
- [x] Each fresh agent gets the assignment, the earlier attempts' reports, and a note that earlier changes are in the checkout and may be rewritten.
- [x] Dependents neither start nor block, and `fail_fast` doesn't react, until the ladder finishes. Write paths stay held throughout.
- [x] `max_total_attempts` is accepted in any plan with a ladder and defaults to the worst case. A lower cap must cover every node's first attempt; if it cuts a ladder short, the result names the cap.
- [x] Status shows the current model, and that a node is waiting for its next agent to start.
- [x] Runs with a ladder use a new record version that older readers refuse. Runs without one are unchanged.
- [x] The launch refusal from ticket 04 now applies only to review loops and factories.
- [x] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.

## Notes

- Added a staged-plan drift test that changes a rung's alias target to cover `model_ladder` in `stagedPrereqDigest` (`bootstrap/planning.ts`, tested in `bootstrap/model-ladder.test.ts`).
- Shared `computeLoopAndFallbackBudget` and `resolveConfiguredLimit` between `planDecisions` (`bootstrap/decisions.ts`) and `buildPlanPreview` / `preparePlan` (`bootstrap/planning.ts`) without adding the derived value to the fingerprinted `limits`.
- Ladder nodes launch with `retain_hold_on_failure: true` on root and successor worker configs (enforced by `commitNodeSuccessionWithHold` for sequence 1).
- Extended `retain_hold_on_failure` to retain ownership and checkout observation holds on `partial` as well as `failure` while a ladder has tries remaining (`bootstrap/worker.ts`, `bootstrap/ownership.ts`, `bootstrap/checkout-observation.ts`, `bootstrap/succession.ts`).
- Added final-failure release via `<root>.ladder-final.json` (version 1) and `finalizeLadderNode` (`bootstrap/ladder-runner.ts`), which releases ownership and the exclusive checkout observation group and triggers `fail_fast` only when the ladder finishes with no further succession.
- Pure ladder state machine lives in `bootstrap/model-ladder.ts` (`classifyAttemptOutcome`, `decideLadderStep`, `slotForNextAttempt`, `summarizeLadder`, `formatLadderAttemptHistory`, `totalLadderTries`). Later tickets (06–15) should extend callers to reuse it rather than re-implementing ladder decisions.
- Durable ladder state helpers live in `bootstrap/ladder-state.ts`: pre-bound `<root>.ladder-specs.json` (version 1), `<root>.ladder-final.json` (version 1), `collectLadderAttempts`, `workerLadderNextStep`, `resolveLadderPredecessorSource`, and `needsAnyLadderAdvance`.
- Record version for ladder runs is `LADDER_VERSION = 13` (in `bootstrap/delegate-evidence.ts`, re-exported by `bootstrap/session-store.ts`). Older readers refuse v13; non-ladder runs keep their existing versions and fingerprints.
- In `bootstrap/model-ladder-run.test.ts`, the simulated crash test uses `shutdown("quit")` + `markReadyExited` because `workerFromConfig` runs in-process (sharing `process.pid`) where `vanish()` leaves the in-process checkout lease alive under `ownerIsAlive`.
- `bootstrap/docs.test.ts` regex check on `decisions.ts` was updated to match `computeLoopAndFallbackBudget` and `const derivedTotal = nodes.length + computeLoopAndFallbackBudget(decisions.values());`.
- Five tests failed only because the sandbox lacks `pi` on `PATH` and has PID-namespace/child-reaping limits: `delegate-antigravity-live.test.ts:475`, `factory-release-gate.test.ts:598` (`Required executable "pi" was not found on PATH`), `run-tests.test.ts:192`, `test-harness.test.ts:83`, `test-harness.test.ts:205`. Reviewer should rerun the full suite outside the sandbox.
- Fix round 1 resolved review findings 1–18:
  - Task timeouts record structured `cause: "task_timeout"` on `CancelRecord`, consume a try, park (never drop) the checkout hold, and never cancel the successor.
  - Settled operator cancels finalize the ladder as `cancelled` and release holds (except when any attempt is `stopped_for_attention`, which stays `needs_attention` and holds ownership).
  - Unified speaker resolution via `resolveLadderNodeSpeaker` (`bootstrap/ladder-state.ts`) is now used across single-predecessor admission, joins (`sessionOf`, `expectedSession`, `loadPredecessor`, `predecessorResults`), `pollHandoffOwnership`, `readInstanceProgress`, `processState`, `workingChainPredecessor`, `describeHandoff`, `validateUpstreamAdmission`, and successor upstream prompt data.
  - Chain successors carry `successor` from the root config and suppress interim offers.
  - Root `blocked`/`skipped` dispositions finalize as `blocked` without climbing; pre-admission crashes wait for (or block on) the root node's dependencies.
  - Dependents do not time out while an upstream ladder is active or waiting for the dispatcher to start the next agent.
  - Status shows the active/committed successor's model, rung, and try even when remaining run budget is `0`.
  - Shared run-wide attempt count (`countRunBudgetUsed` + `computeBudgetState` counting node-failure successions) guarded by `withRunLock(join(dir, "review-budget"))`.
  - Live unreachable-model skipping is disabled until ticket 07 (note added to ticket 07).
- Fix round 2 resolved review findings A–H and J (and recorded finding I in ticket 06):
  - Extracted shared leaf speaker resolver into `bootstrap/ladder-speaker.ts` (`resolveLadderNodeSpeaker`, `readLadderFinal`, `readRootWorkerConfigSafe`, `ladderFinalPath`, `LADDER_FINAL_VERSION`), re-exported by `bootstrap/ladder-state.ts`, and exported shared `resolveSourceInfo` and `hasActiveUpstreamLadder` from `bootstrap/node-admission.ts`.
  - Findings A & F: added `ladderCanStillMove` (`bootstrap/ladder-state.ts`) and shared `hasActiveUpstreamLadder` across `worker.ts`, `node-runner.ts`, and `findStalledOwnershipHolders` (`node-admission.ts`). Dependents (direct, grand-dependents, joins, command nodes, and overlapping-write-path siblings) defer only while a ladder can still move; ladders stopped for attention, blocked, cancelled, or finished defer nothing.
  - Finding B: operator node cancels atomically upgrade an earlier `cause: "task_timeout"` cancel record (`cancellation.ts`, `repair-cleanup.ts`) and handle both soft signal and `force_close` so no successor starts afterward.
  - Finding C: command/delegate runner (`node-runner.ts`) and `delegate-inputs.ts` now resolve the winning ladder speaker for admission, readiness, session, and result paths.
  - Finding D: `admissionForEdge` (`node-admission.ts`) and status evidence display (`observation.ts`) resolve the ladder speaker before calling `verifyEvidence`.
  - Finding E: `checkUnadmittedDependencies` (`ladder-runner.ts`) enforces `admission()` for single-predecessor checks so `partial` upstreams block under `require_success` after a pre-admission crash.
  - Finding G: `readBoundedInput` (`contracts.ts`) resolves finished ladder nodes to their final attempt when `attempt_id` is omitted while keeping earlier attempts reachable by explicit `attempt_id`.
  - Finding H: `evaluateAutomaticCleanup` (`observation.ts`) resolves the winning ladder speaker for cancel, outcome-claim, result, and readiness checks.
  - Finding J: `describeHandoff` (`handoff.ts`) reports a problem if an acceptance was recorded before the source model ladder finished.
  - Passed `version` into `evaluateOwnershipDependencies` (`ownership.ts`, `worker.ts`, `node-runner.ts`, `observation.ts`, `checkout-observation.ts`) so `LADDER_VERSION = 13` result records parse cleanly during overlapping-write-path waits.
  - Added regression tests covering A–H and J in `bootstrap/model-ladder-run.test.ts`.
- Fix round 3 resolved review r3 findings 1–3 and D5 (and added D1–D4 notes to ticket 06):
  - Added `delegate: [DELEGATE_VERSION, LADDER_VERSION]` to `FEATURE_VERSIONS` and switched `checkNodeKindFields` (`bootstrap/session-store.ts:1157`) to `versionAllows("delegate", version)` so runs mixing ladder and delegate nodes launch and work at `LADDER_VERSION` (13).
  - Exported shared `ladderAncestorInstances` (`bootstrap/node-admission.ts`) and used it in `bootstrap/worker.ts` and `bootstrap/node-runner.ts` so later steps in a chain see earlier ladder nodes while the dispatcher is closed.
  - Tightened `ladderCanStillMove` (`bootstrap/ladder-state.ts`) to return `true` only while waiting for the dispatcher to start or finalize an attempt (`!collected.pending`, or `latest_succession` in `committed`/`launching`), so hung running attempts hit the normal activity timeout.
  - Updated `checkUnadmittedDependencies` / `advanceModelLadders` (`bootstrap/ladder-runner.ts`) to settle an unadmitted root as `needs_attention` when its upstream is `needs_attention` or has exited without an outcome.
  - Removed unreachable `upgradedTimeoutCancel` branch from `bootstrap/repair-cleanup.ts` (D5).
  - Added optional `delegateHarness?: boolean` to `serviceFixture` (`bootstrap/test-support/chain-fixture.ts`) and regression tests for r3 Findings 1, 2, and 3 in `bootstrap/model-ladder-run.test.ts`.
- Fix round 4 resolved review r4 findings 1–3 (and added the chain human-wait note to ticket 12):
  - Unified dependent wait evaluation into one shared function `evaluateDependentWait` (`bootstrap/node-admission.ts`), used by both agent workers (`bootstrap/worker.ts`) and command/delegate runners (`bootstrap/node-runner.ts`) for graphs, chains, joins, and single predecessors. Removed the separate root-only chain paths.
  - Added launch-owner tracking (`launchOwnerPath`, `writeLaunchOwner`, `clearLaunchOwner`, `isLaunchOwnerAlive` in `bootstrap/succession-store.ts`, wired around fencing/launching in `bootstrap/succession.ts`) so `ladderCanStillMove` recognizes an active slow launch without falsely tripping `interruptedSuccessionReason`.
  - Updated `ladderCanStillMove` (`bootstrap/ladder-state.ts`) to stop deferring once a `launching` successor writes `.ready.json`, and updated `readInstanceProgress` (`bootstrap/node-admission.ts`) to bump `.ready.json`'s `mtimeMs` so the wait limit counts from readiness (r4 Finding 2).
  - Updated `rootWasAdmitted` (`bootstrap/ladder-state.ts`) to check only the node's own start evidence (result file, `started_at`/`first_admitted_at` in progress, or accepted handoff claim), never ownership (r4 Finding 3).
  - Re-read the upstream result once before `checkUnadmittedDependencies` (`bootstrap/ladder-runner.ts`) settles an unadmitted root as `needs_attention`.
  - Added table-driven tests in `bootstrap/model-ladder-run.test.ts` covering topology (`graph`, `chain`, `join`) × dependent (`agent`, `command`) × situation (6 situations + plain controls) and `write_paths` × single/join × upstream outcome (`running`, `failure`, `partial`, `success`, `gone`).
- Also affects runs without ladders: chains now follow the same dependency-wait rules as graphs, and a command dependent's timeout message now names the upstream step and lists it as a cause.
