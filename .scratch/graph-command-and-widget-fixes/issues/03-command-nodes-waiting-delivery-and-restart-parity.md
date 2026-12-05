# 03: Command nodes in direct-run loops: waiting, delivery and restart parity

**What to build:** Give a direct run's command node the waiting, delivery and restart behaviour an agent worker already has (`worker.ts`), per the parity rule.

1. **Waiting watcher (P1-1, `command-runner.ts` ~1723-1782 vs `worker.ts` ~868-990).** Resolve the awaited review loop for a single predecessor, read its finalization, and settle `blocked` (not `needs_attention` after `dependency_wait_timeout_ms`) when the upstream decision node failed, was exhausted or was cancelled on a later attempt; honour a dispatcher-written own disposition (`propagateBlockedChain`); and count settled completion or disposition times, human-wait markers and active write-ownership waits as upstream activity so a node waiting on an ownership holder does not falsely time out.
2. **Delivery (P1-2, ~1349-1378, ~1850-1862 vs `worker.ts` ~1199-1230, 2539-2593).** Write `edge_deliveries` also when `review_plan` is set (chain loops), fall back to the pane wake-up and record the offer's transport outcome when the Coms delivery to an agent successor is `unreachable` or `delivery unknown`, and write `host_ref` (and `pane_id` when running in herdr) in `.ready.json` when running in a Host. A command destination must be recognised as not wake-able with an explicit reason rather than "readiness record has no pane_id or host_ref" (`recovery.ts` ~759-775).
3. **Restart (P1-3, ~1906-1911 vs `worker.ts` ~1051-1072).** A restarted parked loop command node (target, intermediate or decision gate) restores the latest review attempt and re-parks while its loop is open, instead of exiting on attempt 1 and leaving the feedback edge `dead`.

Spec: `../spec.md` (Decisions: parity rule). Findings: `../findings/cmd-findings.md` P1-1, P1-2, P1-3 and Repro C onward. Re-verify every cited line against the code before editing. Never re-run a command that already spawned (ADR 0003 and the existing fail-closed restart rules still hold).

**Blocked by:** 00, 01

**Delegation tier:** agy `gemini-4-hydrogen-high`

**Status:** done — merged to feature/graph-command-and-widget-fixes

- [x] A command node downstream of a loop whose decision node fails or exhausts on attempt 2+ settles `blocked` promptly (well before `dependency_wait_timeout_ms`), in graph and chain topology, direct and factory-managed alike.
- [x] A waiting command node whose own `blocked` disposition was written by `bootstrap_cancel` settles without waiting for a timeout.
- [x] A command node waiting on a write-ownership holder that is not its graph ancestor does not fail with "No upstream progress" while the holder is active.
- [x] In a chain loop, `completion.edge_deliveries` is present for a command node and `bootstrap_status`/cleanup see the per-edge outcome.
- [x] Delivery from a command node to an agent successor whose Coms socket is unreachable falls back to the pane wake-up and records `transport`/`transport_reason` on the offer.
- [x] `.ready.json` of a command node in a Host carries `host_ref` (and `pane_id` in herdr); `bootstrap_recover retry_delivery` to a command destination reports an explicit not-wake-able reason.
- [x] A parked command node restarted while its loop is open re-parks on its latest attempt; a command already spawned without a result is still never re-run.
- [x] New tests cover each behaviour; existing command-node, review-loop, handoff, recovery and lifecycle suites pass.
- [x] `bootstrap/README.md` and `bootstrap/HOST.md` contain no claim contradicted by this change.
- [x] Follow-ups from ticket 00's review: add a scan test where the first (left) join offer is the bad one and an all-corrupt join test; give the command-node failed-predecessor watcher test a bounded wait; consider splitting bundled multi-scenario tests.

## Verification note (merged, ticket head 8996046, merge 77f4263)

- Change: four commits. Part 1 (5ffc890) waiting watcher parity; part 2 (bf5e253) delivery and Host readiness parity (`edge_deliveries` in chain loops, pane-wake fallback with `transport`/`transport_reason`, `host_ref`/`pane_id` in `.ready.json`, explicit not-wake-able reason for command destinations in `pane-wake.ts` and `recovery.ts`); part 3 (00e256c) restart parity for parked loop command nodes; follow-up commit (8996046) ticket 00 test follow-ups (left_corrupt, left_mismatch, all_corrupt join scans, bounded wait for the failed-predecessor watcher test, release-scan subtests split) and docs. About 15 helpers moved from `worker.ts` into `node-admission.ts` and are shared by `worker.ts` and `command-runner.ts`.
- Review: one Opus medium round, PASS, no blocking findings. Reviewer compared every moved helper with the old `worker.ts` code (equivalent; the only agent-side change is that no pane wake-up goes to a command destination), reverted each fix in a scratch copy and saw its test fail, and checked that a spawned command cannot be re-run or double-claimed after restart.
- Tests: 10-file targeted run 542/542 (reviewer, twice); builder's focused batch 566/566; `node bootstrap/run-tests.ts runtime` 60/60. Baseline failure: `lanes.test.ts:1832` (reproduces on base).
- Open non-blocking (carried to ticket 06): part 3 tests have no bounded wait (they hang to the 280 s file timeout instead of failing when the fix is reverted); the live human-wait path in the shared `upstreamHumanWait` is covered only by the new command-node test; the `retry_delivery` guard in `recovery.ts` and the one in `executePaneWake` overlap and neither is tested alone; the own-disposition check appears in both the watcher and `cancelTimer` and neither is tested alone; a loop member restarting with an undelivered result exits in `command-runner.ts` while the worker stays up (remaining parity difference); the runner releases ownership on restart when a non-`needs_attention` disposition exists and the worker does not; unused imports (3 in `command-runner.ts`, 3 in `worker.ts`), a duplicate `cancellation.ts` import in `node-admission.ts`, a near-copy of the record-outcome helper in `command-runner.ts`, two subtests that still bundle several cases.

> Correction (ticket 07): the `lanes.test.ts:1832` failure mentioned above was not a pre-existing baseline; it is a stale fixture exposed by ticket 00 and fixed in ticket 07 (see its final verification note).
