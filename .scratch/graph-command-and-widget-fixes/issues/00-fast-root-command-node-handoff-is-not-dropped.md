# 00: A fast root command node's handoff is not dropped by a successor that is not yet released

**What to build:** Fix the stall the user reported: when a command node is first in the graph (or chain), the node after it never starts. Diagnosis: `findings/root-cmd-findings.md` (live trace and repro in `findings/repro-root-cmd.ts`).

A command node boots faster than an agent, so a fast root command finishes and sends its handoff while the successor is still inside its `release.json` wait (`released === false`):
- **Agent successor:** its Coms endpoint is live and ACKs the prompt (`coms.ts` `handlePrompt`), the sender marks the offer `queued` / `delivery: "sent"`, then `worker.ts` ~1546 (`if (!config || !released) … ctx.abort()`) aborts the turn and discards the handoff with no claim. Pane wake-ups are dropped the same way at ~1486.
- **Command successor:** `command-runner.ts` ~1805-1822 writes the ACK before checking `released` and ignores the prompt when not yet released.
- The successor's predecessor watcher then never replays it: `worker.ts` ~953 and `command-runner.ts` ~1754 skip admission when `completion.delivery === "sent"`, so the node waits the full `dependency_wait_timeout_ms` (5 minutes) and ends `needs_attention`.

Affected (per the diagnosis): graph and chain, root command to agent or command, fan-out from a command root, joins whose last inbound root is a fast command, review loops with a command root, direct and factory runs, `hc` and `herdr` hosts. Not affected: `team`, and agent-root runs (an agent root spends seconds on a model turn).

**Required behaviour.** A handoff that arrives before the receiver is released must never be acknowledged and then lost. The durable handoff offer remains the only authority (ADR 0003); a wake-up is only a hint. Preferred approach: when a worker or command node becomes released, it processes any already-written, unclaimed durable offer addressed to its current attempt through the same verification and exclusive-claim path a live wake-up uses, so a pre-release wake-up can be dropped safely and the result is restart-safe. An alternative is buffering the pre-release wake-up and replaying it after release; pick one, say which and why in the report. Do not introduce a scheduler (ADR 0001) and do not weaken offer verification, claims or `write_paths` ownership handling. Also stop the predecessor watcher from skipping admission just because `delivery === "sent"` when the offer was never claimed and the predecessor's result is a failure (settle `blocked` as for a normal failed predecessor). A shorter release poll in the worker (currently `delay(100)`) is allowed if it does not raise idle CPU measurably.

Spec: `../spec.md` (Decisions: parity rule). Re-verify every cited line against the code before editing. ADRs: 0001, 0003, 0004.

**Blocked by:** None

**Delegation tier:** agy `gemini-4-hydrogen-high`

**Status:** done — merged to feature/graph-command-and-widget-fixes

- [x] A deterministic test reproduces the race without timing luck (a root command that finishes immediately and a successor held at `released === false` until after the handoff is delivered over real Coms) for each of: command root to agent, command root to command, chain form, fan-out from a command root. It fails before the fix and passes after.
- [x] A join whose last inbound root is a fast command completes, and a review loop with a command root completes attempt 1.
- [x] A handoff delivered before release is claimed exactly once after release (no double claim, no lost offer); an offer for a different attempt or run, or one that fails verification, is still refused.
- [x] Pane wake-ups received before release are not lost (the offer path handles them or they are replayed).
- [x] When the root command fails (`status: "failure"`) and the successor had dropped the wake-up, the successor settles `blocked` promptly, not after `dependency_wait_timeout_ms`.
- [x] Runs that already worked (agent roots, slow command roots, `team`) are unchanged; existing `command-node`, `handoff`, `worker`/runtime, `lifecycle` and `review-loop` suites pass.
- [x] The full end-to-end repro (`findings/repro-root-cmd.ts` scenarios 1, 3, 5) no longer gets stuck, or the report says why it could not be run (it needs a real `pi` in a PTY).
- [x] `bootstrap/README.md` and `bootstrap/HOST.md` contain no claim contradicted by this change.

## Verification note (merged, ticket head 32b8597, merge 41e21ab)

- Approach: offer scan on release. On every release crossing (including a restart after release) the worker and the command runner process an already-written, unclaimed durable offer for the current attempt through the normal evaluate, admission, ownership and exclusive-claim path (`findPendingReleaseOffer` / `validateOfferIdentity` in `bootstrap/handoff.ts`). A failed predecessor with `delivery: "sent"` and an unclaimed offer now settles the successor `blocked` (`hasUnclaimedPredecessorFailure`, `isOfferResultFailure` in `bootstrap/node-admission.ts`). Worker release poll 100 ms to 25 ms (builder measured 0.24% CPU over 5 s against 0.14% at 50 ms; reviewer judged it reasonable, not re-measured). A mismatched or corrupt offer found by the command-runner scan fails the node at once like the live path.
- Review: two Opus medium rounds. Round 1: PASS, no blocking findings, 5 non-blocking (the scan was not restart-safe, mismatch handling differed in the command runner, no command-runner refusal tests, watcher change untested, an unmentioned `admission(incoming, …)` change). All fixed in round 2 (commit 32b8597); round 2: PASS, no blocking or non-blocking findings.
- Tests: focused 7 suites 404/404; `node bootstrap/run-tests.ts runtime` 60/60; the 8 new or changed tests 3 more runs each, no flakes; the new tests fail on the base and on round-1 code; the watcher sub-case hangs when `hasUnclaimedPredecessorFailure` is forced false (mutation check); end-to-end repro (`findings/repro-root-cmd.ts`, real Pi in a PTY) scenarios 1-5 all succeed. 8 existing tests were edited (7 in `handoff.test.ts`, 1 in `runtime-smoke.test.ts`): reviewed as legitimate fixture corrections, since the always-on scan now correctly claims an offer left on disk across startup.
- Pre-existing flake, unrelated: `command-node.test.ts` "bounds oversized" (~line 5141) fails about 3 in 10 runs on the base and 1 in 10 on the head (a 130 KiB stdout write immediately before `process.exit(1)`). Track separately.
- Open non-blocking follow-ups: (1) README ~621 and HOST.md ~42 could add "including after a restart" (ticket 07 docs); (2) the scan's join-only mismatch branch (first offer bad) and its all-corrupt branch are never executed, add a case where the left offer is the bad one (ticket 03 tests); (3) the command-node watcher sub-case hangs instead of failing an assertion without the fix, give it a bounded wait (ticket 03 tests); (4) several scenarios are bundled per `test()`, so the first failure hides the rest.
