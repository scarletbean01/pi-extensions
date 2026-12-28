# 07: Unreachable rungs are skipped

**What to build:** If a rung's model is unreachable, the node goes straight to the next rung instead of using up tries. A stopped local server costs one failed start, not three. See the spec's *Ladder rules in one place*.

**Spec:** [spec.md](../spec.md). User stories: 13, 26, 56.

**Blocked by:** [03: A failed attempt says when its model was unreachable](03-a-failed-attempt-says-when-its-model-was-unreachable.md), [05: A node climbs its ladder after its own failures](05-a-node-climbs-its-ladder-after-its-own-failures.md)

**Status:** ready-for-agent

- [ ] A connection, authentication or quota failure recorded by ticket 03 skips the rest of the rung, whether it happens at launch or after some tries were already used.
- [ ] The skip isn't counted as an unsuccessful attempt by the model.
- [ ] Any other error, or unclear evidence, uses up a try as usual.
- [ ] If no rung is left, the node fails with a reason that names the unreachable models. The record shows whether the ladder ended because a model was unreachable, for ticket 13.
- [ ] Status and the report say the rung was skipped because its model was unavailable.
- [ ] An agent that started any work is still proven stopped before the next one launches.
- [ ] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.

## Notes

- From the ticket 03 review: the classifier leaves two cases unclassified on purpose-safe grounds but could be widened: a `code` that only repeats the HTTP status, and rate-limit wording that matches the generic overflow patterns ("too many tokens", "token limit exceeded", "exceeds the limit of N").
- From ticket 05 review (finding 17): live unreachable-model skipping is intentionally disabled until this ticket. The hook is in `bootstrap/ladder-state.ts` inside `collectLadderAttempts` (the `if (errInfo)` branch, where `errInfo.cause` is read and preserved on the attempt record, waiting to be passed as `model_failure_cause: errInfo.cause` into `classifyAttemptOutcome`).
