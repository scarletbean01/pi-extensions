# 03: Command nodes in direct-run loops: waiting, delivery and restart parity

**What to build:** Give a direct run's command node the waiting, delivery and restart behaviour an agent worker already has (`worker.ts`), per the parity rule.

1. **Waiting watcher (P1-1, `command-runner.ts` ~1723-1782 vs `worker.ts` ~868-990).** Resolve the awaited review loop for a single predecessor, read its finalization, and settle `blocked` (not `needs_attention` after `dependency_wait_timeout_ms`) when the upstream decision node failed, was exhausted or was cancelled on a later attempt; honour a dispatcher-written own disposition (`propagateBlockedChain`); and count settled completion or disposition times, human-wait markers and active write-ownership waits as upstream activity so a node waiting on an ownership holder does not falsely time out.
2. **Delivery (P1-2, ~1349-1378, ~1850-1862 vs `worker.ts` ~1199-1230, 2539-2593).** Write `edge_deliveries` also when `review_plan` is set (chain loops), fall back to the pane wake-up and record the offer's transport outcome when the Coms delivery to an agent successor is `unreachable` or `delivery unknown`, and write `host_ref` (and `pane_id` when running in herdr) in `.ready.json` when running in a Host. A command destination must be recognised as not wake-able with an explicit reason rather than "readiness record has no pane_id or host_ref" (`recovery.ts` ~759-775).
3. **Restart (P1-3, ~1906-1911 vs `worker.ts` ~1051-1072).** A restarted parked loop command node (target, intermediate or decision gate) restores the latest review attempt and re-parks while its loop is open, instead of exiting on attempt 1 and leaving the feedback edge `dead`.

Spec: `../spec.md` (Decisions: parity rule). Findings: `../findings/cmd-findings.md` P1-1, P1-2, P1-3 and Repro C onward. Re-verify every cited line against the code before editing. Never re-run a command that already spawned (ADR 0003 and the existing fail-closed restart rules still hold).

**Blocked by:** 00, 01

**Delegation tier:** agy `gemini-4-hydrogen-high`

**Status:** not started

- [ ] A command node downstream of a loop whose decision node fails or exhausts on attempt 2+ settles `blocked` promptly (well before `dependency_wait_timeout_ms`), in graph and chain topology, direct and factory-managed alike.
- [ ] A waiting command node whose own `blocked` disposition was written by `bootstrap_cancel` settles without waiting for a timeout.
- [ ] A command node waiting on a write-ownership holder that is not its graph ancestor does not fail with "No upstream progress" while the holder is active.
- [ ] In a chain loop, `completion.edge_deliveries` is present for a command node and `bootstrap_status`/cleanup see the per-edge outcome.
- [ ] Delivery from a command node to an agent successor whose Coms socket is unreachable falls back to the pane wake-up and records `transport`/`transport_reason` on the offer.
- [ ] `.ready.json` of a command node in a Host carries `host_ref` (and `pane_id` in herdr); `bootstrap_recover retry_delivery` to a command destination reports an explicit not-wake-able reason.
- [ ] A parked command node restarted while its loop is open re-parks on its latest attempt; a command already spawned without a result is still never re-run.
- [ ] New tests cover each behaviour; existing command-node, review-loop, handoff, recovery and lifecycle suites pass.
- [ ] `bootstrap/README.md` and `bootstrap/HOST.md` contain no claim contradicted by this change.
- [ ] Follow-ups from ticket 00's review: add a scan test where the first (left) join offer is the bad one and an all-corrupt join test; give the command-node failed-predecessor watcher test a bounded wait; consider splitting bundled multi-scenario tests.
