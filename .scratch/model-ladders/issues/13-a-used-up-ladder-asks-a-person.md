# 13: A used-up ladder asks a person instead of restarting

**What to build:** When a factory run ends because a ladder is used up, the operator gets an exhaustion request with the usual choices, instead of a **Restart** that would begin again on the weakest model. An outage is different: Restart still applies. See the spec's *Factories* and ADR 0019.

**Spec:** [spec.md](../spec.md). User stories: 51, 52.

**Blocked by:** [07: Unreachable rungs are skipped](07-unreachable-rungs-are-skipped.md), [12: Factories run ladders](12-factories-run-ladders.md)

**Status:** done

- [x] A used-up ladder raises an exhaustion request with the existing retry, take over and discard choices, including for a node with no reviewer.
- [x] The request names the node and summarises what each rung tried.
- [x] Such a run is not eligible for Restart, and inspect says why.
- [x] If the ladder ended because every rung, or the last remaining one, was unreachable, Restart applies as normal and no exhaustion request is raised.
- [x] Unreadable ladder evidence never leads to a Restart.
- [x] A ladder cut short by the run-wide cap is treated as used up.
- [x] Queue, inspect, attention items and the viewer show the request like any other exhaustion request.
- [x] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.

## Notes

- From ticket 12 review r1 (finding 5): a builder ladder (`cheap x1, strong x1`) used up by rejections in a factory currently gives a damaged exhaustion request in `directionExhaustions` (`bootstrap/observation.ts:3959-3961`): `"Unknown exhaustion cause for a2-review.2"`, because the ladder's finalization reason is not one of the two texts `directionExhaustions` accepts (`revisionExhaustionReason(loop, "loop_limit")` / `revisionExhaustionReason(loop, "run_budget")`). Handle ladder exhaustion reasons here. — Fixed and tested in `bootstrap/factory-ladder-exhaustion.test.ts`.
- From ticket 12 review r2 (finding 2): a factory review loop whose builder has `cheap x2, strong x1` with try 1 failing, try 2 rejected, and try 3 failing settles, but its exhaustion request is `uncertain` with `"Missing builder assignment for a2-review.2"` in `directionExhaustions`. Add a failure-reject-failure test when fixing exhaustion requests here. — Fixed and tested in `bootstrap/factory-ladder-exhaustion.test.ts`.
- For ticket 14 (`decision.fallback` in factories): `readLoopBuilderLadderEvidence` in `bootstrap/ladder-exhaustion.ts` already handles skipping the builder's pre-handoff `ladder-final.json` once an escalation record exists and inspecting the fallback persona's ladder (or falling back to the builder's used-up ladder only if a single-model fallback failed non-successfully). Ticket 14 should add end-to-end factory fallback exhaustion/unreachable tests once `factory/draft.ts` permits `decision.fallback`.
- Pure ladder exhaustion helpers (`isLadderExhaustionFinal`, `isLadderExhaustionReason`, `formatLadderRungSummary`, `buildLadderExhaustionCopy`) live in `bootstrap/model-ladder.ts`; strictly read-only no-symlink ladder evidence reading lives in `bootstrap/ladder-exhaustion.ts` and is shared by both `bootstrap/observation.ts` and `factory/viewer/requests.ts`.
- `worker.ts` and `node-runner.ts` now pass `cappedBy` to `writeBuilderLadderFinalFromReview` so review-loop ladders cut short by `max_total_attempts` record `capped_by` in `<root>.ladder-final.json` and project `exhaustion.blocked_by: "run_budget"`.
- `factory/settlement.ts` now records `restart_unavailable_reason` on `exhaustionCheck.status === "exhausted"` as well as `"unreadable"`, so `inspect`, queue, and the viewer display a `restart_skipped` attention item explaining why Restart did not apply.
