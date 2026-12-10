# Micro-Fix Brief — ticket 04 round 3 (final, pre-merge)

Repo: `/home/deplague/.pi/agent/extensions`, branch `review-loop-improvements`.
Context: ticket 04 re-review came back CLEAN with one should-fix and small nits.
Read `~/.cache/review-loop-work/review-04-r2.md` (the full re-review) first.

## Fix exactly these — nothing else

1. **R2-S1 (blocking): narrow the loosened finalization validator.**
   `bootstrap/review-loop.ts` ~313 now accepts a dispatcher-written
   `exhausted.state: "failed"` on every loop and attempt. Only
   `recordFallbackStartupFailure` should ever write that state, and only for the bound
   fallback instance. Narrow the acceptance to the fallback attempt of a loop with a bound
   fallback (per the review: `loop.fallback?.instance_id` and the attempt id equals
   `` `${loop.reviewer}.${fallbackAttemptNumber(loop)}` ``). Ordinary loops with
   `on_exhausted: needs_attention` must keep the original fail-closed record validation.
   Add/extend a scripted test asserting an ordinary (non-fallback) loop with a bogus
   dispatcher-written `exhausted.state: "failed"` is still rejected, and that the fallback
   startup-failure path still finalizes validly.

2. **R2-N2 (cheap): make `isFallbackInstance` a type predicate**
   (`loop is ReviewLoop & { fallback: PlannedFallback & { instance_id: string } }` or
   equivalent) and remove the ~21 `loop!`/`loop!.fallback!` assertions the last round added
   (`bootstrap/worker.ts`, `bootstrap/node-admission.ts`, `bootstrap/contracts.ts`,
   `bootstrap/evidence.ts`). Behavior unchanged.

3. **R2-N3 (cheap): fix the overclaiming test name** on the new human-bound/fresh-approval
   coverage in `bootstrap/escalation-fallback.test.ts` so the name matches what it actually
   asserts (closed lane + required_checks in a Direct run; unit-level lane evaluation).

4. **R2-N1 (process only, no code change):** note the schema-description budget trade-off
   in your commit message (one line: shortened unrelated descriptions paid for the restored
   `reject_exit_codes` default text and new `fallback` descriptions).

Explicitly OUT of scope: the deferred judgment-call smells (data clumps, remaining duplicated
observation blocks, digest dedup, Factory triple refusal) and Spec-3 deferral to ticket 06.
Do not touch them.

## Verification

- `node --test bootstrap/escalation-fallback.test.ts bootstrap/review-loop.test.ts bootstrap/ownership.test.ts bootstrap/structured-review.test.ts bootstrap/graph-loops.test.ts bootstrap/factory-structured-review.test.ts bootstrap/tools.test.ts` — all green (run alone, not under full-suite parallel load).
- `node bootstrap/run-tests.ts deterministic --timeout-ms 600000` — target green; if timing flakes appear in files you did not touch (command-node, factory-web-viewer*, dispatcher-activation, graph-view, lifecycle, pane-wake), rerun those files standalone at `--test-concurrency=4` and report the result instead of chasing them.
- Commit on top of `0cb57cc` with a clear message. Do not push. Do not update ticket checkboxes.

## Report

Final message starting with `TICKET-04-R3-DONE`: what changed per item, test results, commit id.