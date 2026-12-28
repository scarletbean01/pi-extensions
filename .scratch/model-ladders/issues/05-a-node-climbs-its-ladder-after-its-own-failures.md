# 05: A node climbs its ladder after its own failures

**What to build:** The first working ladder, in a Direct run and for nodes outside review loops. A node whose attempt fails gets a fresh **Agent** on the same **Rung** while tries remain, then moves to the next one. Everything downstream waits for the final result. See the spec's *Ladder rules in one place*, *Attempts and loops* and *Starting the next agent*.

**Spec:** [spec.md](../spec.md). User stories: 16, 19–22, 25, 30–32, 34, 35.

**Blocked by:** [02: One mechanism for replacing a node's agent](02-one-mechanism-for-replacing-a-nodes-agent.md), [04: Personas can declare a ladder, and the dry run shows it](04-personas-can-declare-a-ladder.md)

**Status:** ready-for-agent

- [ ] With `x3, x2`, a node that keeps failing runs three attempts on the first model and two on the second, then fails. A success at any point finishes the node.
- [ ] A reported failure, crash, timeout, missing result or `partial` uses up a try. A completion refused for its output contract or required checks can still be corrected in the same turn, and uses up a try only if the attempt ends without an accepted result.
- [ ] If the last try ends `partial`, that result stands and normal dependency rules apply to it.
- [ ] Waiting for a person never uses up a try.
- [ ] One pure module decides the next step and the reason for it, and has a table of direct tests. The launcher, status and reports use it rather than deciding for themselves.
- [ ] Each fresh agent gets the assignment, the earlier attempts' reports, and a note that earlier changes are in the checkout and may be rewritten.
- [ ] Dependents neither start nor block, and `fail_fast` doesn't react, until the ladder finishes. Write paths stay held throughout.
- [ ] `max_total_attempts` is accepted in any plan with a ladder and defaults to the worst case. A lower cap must cover every node's first attempt; if it cuts a ladder short, the result names the cap.
- [ ] Status shows the current model, and that a node is waiting for its next agent to start.
- [ ] Runs with a ladder use a new record version that older readers refuse. Runs without one are unchanged.
- [ ] The launch refusal from ticket 04 now applies only to review loops and factories.
- [ ] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.

## Notes

- Add a staged-plan drift test that changes a rung's alias target to cover `model_ladder` in `stagedPrereqDigest` (`bootstrap/planning.ts`).
- Share one loop-and-fallback budget function between `planDecisions` (`bootstrap/decisions.ts`) and `buildPlanPreview` (`bootstrap/planning.ts`) without adding the derived value to the fingerprinted `limits`.
- Ladder nodes must launch with `retain_hold_on_failure: true` on their worker config (enforced by `commitNodeSuccessionWithHold` for sequence 1) so no overlapping writer can be admitted between failure and commit.
- `retain_hold_on_failure` currently retains ownership and checkout holds only on `failure`, not `partial`. Because this ticket counts `partial` as a used try, extend retained holds to `partial` while tries remain.
- Retained holds currently have no "gave up" release during a live run (they are exclusive on the whole checkout and block disjoint siblings until success or full cleanup). Add a final-failure release step when a ladder finishes with no further succession.
