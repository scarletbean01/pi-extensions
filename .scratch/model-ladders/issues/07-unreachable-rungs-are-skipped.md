# 07: Unreachable rungs are skipped

**What to build:** If a rung's model is unreachable, the node goes straight to the next rung instead of using up tries. A stopped local server costs one failed start, not three. See the spec's *Ladder rules in one place*.

**Spec:** [spec.md](../spec.md). User stories: 13, 26, 56.

**Blocked by:** [03: A failed attempt says when its model was unreachable](03-a-failed-attempt-says-when-its-model-was-unreachable.md), [05: A node climbs its ladder after its own failures](05-a-node-climbs-its-ladder-after-its-own-failures.md)

**Status:** done

- [x] A connection, authentication or quota failure recorded by ticket 03 skips the rest of the rung, whether it happens at launch or after some tries were already used.
- [x] The skip isn't counted as an unsuccessful attempt by the model.
- [x] Any other error, or unclear evidence, uses up a try as usual.
- [x] If no rung is left, the node fails with a reason that names the unreachable models. The record shows whether the ladder ended because a model was unreachable, for ticket 13.
- [x] Status and the report say the rung was skipped because its model was unavailable.
- [x] An agent that started any work is still proven stopped before the next one launches.
- [x] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.

## Notes

- From the ticket 03 review: the classifier leaves two cases unclassified on purpose-safe grounds but could be widened: a `code` that only repeats the HTTP status, and rate-limit wording that matches the generic overflow patterns ("too many tokens", "token limit exceeded", "exceeds the limit of N"). Decision: left both unclassified — without real provider evidence showing `code === status` is unambiguous, and because the generic phrases appear in Pi AI 1.12's own `utils/overflow.js`, keeping them unclassified preserves fail-safe behaviour (unclear evidence uses up a try rather than skipping a healthy model).
- From ticket 05 review (finding 17): enabled live unreachable-model skipping in `bootstrap/ladder-state.ts` (`collectLadderAttempts`) by passing `model_failure_cause: errInfo.cause` into `classifyAttemptOutcome`.
- Contract for ticket 13 (`<root>.ladder-final.json` / `LadderFinalRecord` in `bootstrap/ladder-speaker.ts`, derived by `decideLadderStep` in `bootstrap/model-ladder.ts`):
  - `ended_unreachable?: boolean` is set to `true` when every rung was skipped as unreachable OR the last remaining rung was skipped as unreachable (`allSkipped || last.outcome === "unreachable"`). It is NOT set when `max_total_attempts` cuts the ladder short (capped ladders are treated as used up) or when an earlier rung was skipped and a later rung exhausted normally or ended `partial`.
  - `unreachable_models?: string[]` lists the models whose rungs were skipped as unreachable, ordered by rung index.
  - `readLadderFinal` strictly validates both optional fields when present.
- Reporting: `skippedLadderRungs` (`bootstrap/model-ladder.ts`) deduplicates skipped rungs in 1-based order and feeds `formatAgentStates` (`bootstrap/reporting.ts`), `assembleReportEntries` (`bootstrap/observation.ts`), `ReportEntry.skipped_ladder_rungs` (`bootstrap/session-store.ts`), `formatReportDigest`, and `buildMarkdownReport`. `assembleReportEntries` also now emits a `failure` entry for finalized ladder nodes that failed without a result file (e.g. every rung unreachable).
- `bootstrap/README.md` and `bootstrap/HOST.md` updated to describe unreachable-rung skipping, status/report marking, and `ended_unreachable` / `unreachable_models`.
- Ticket 06 was not implemented (being built concurrently in another worktree).
- Sandbox verification note: 5 tests failed for the same sandbox reasons as ticket 05 (`pi` missing from `PATH` / PID-reaping limits): `delegate-antigravity-live.test.ts:475`, `factory-release-gate.test.ts:598`, `run-tests.test.ts:192`, `test-harness.test.ts:83`, `test-harness.test.ts:205`. `delegate-runner.test.ts:26` hit a transient `ENOTEMPTY` on `/tmp/delegate-lane-scope-OeoUvt` during full-suite parallel teardown and passed standalone (`HOME=/tmp`). Reviewer should rerun the full suite outside the sandbox.
