# 08: Rejections climb the builder's ladder

**What to build:** In a Direct run's review loop, a rejection uses up one of the builder's tries just as a failure does. The builder keeps its session while it stays on a rung, and a fresh agent takes over when it moves up. See the spec's *Attempts and loops* and *Run-wide budget*.

**Spec:** [spec.md](../spec.md). User stories: 17, 23, 24, 33, 36, 37.

**Blocked by:** [01: A review names the builder attempt it judges](01-a-review-names-the-builder-attempt-it-judges.md), [05: A node climbs its ladder after its own failures](05-a-node-climbs-its-ladder-after-its-own-failures.md)

**Status:** ready-for-agent

- [ ] Rejections and the builder's own failures count together. A builder that fails once and is rejected twice on an `x3` rung moves to the next.
- [ ] After a rejection with tries left on the rung, the parked agent continues in its session. After a failure, or on a new rung, a fresh agent starts with all saved findings and earlier reports.
- [ ] The reviewer keeps its own session across builder changes. Its prompts and handoffs don't name the builder's model.
- [ ] The ladder's total tries replace `max_revisions`. Setting `max_revisions` on such a loop is a planning error, and revision defaults don't apply to it.
- [ ] When the ladder is used up by a rejection, `on_exhausted` applies. When it is used up by a failure, the loop settles as a builder failure does today.
- [ ] Only the node named by `on_reject` is charged for a rejection. Successful re-runs of other loop members are free.
- [ ] It works in loops with middle nodes, and with structured and unstructured reviews. A Command node can be the reviewer.
- [ ] The default budget matches the spec's worst-case rule, and plans without ladders get the same numbers as before.
- [ ] Every new attempt needs its own review and, in a `closed` Risk lane, its own human approval.
- [ ] Combining a ladder builder with `decision.fallback` is refused until ticket 10.
- [ ] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.

## Notes

Add differing-number tests for the converted callers in `bootstrap/observation.ts`, `bootstrap/node-admission.ts`, `bootstrap/node-runner.ts`, `factory/viewer/requests.ts`, and the `delegateRevisionAttempts` call sites in `bootstrap/delegate-{antigravity,claude,codex,stub}.ts` once builder retries before review make those paths reachable in a real run.

- In a review loop, `successionCooperationGroup(cfg)` currently takes precedence over `riskLaneCooperationGroup(cfg)`, and `groupSettled` in `bootstrap/checkout-observation.ts` only checks attempt `.1` when no succession records exist yet. Reconcile the Risk-lane and succession cooperation groups and multi-attempt root checks before enabling `retain_hold_on_failure` inside review loops.
- `retain_hold_on_failure` currently retains holds only on `failure` (not `partial`), and has no live-run final-failure release step (see ticket 05 notes).
