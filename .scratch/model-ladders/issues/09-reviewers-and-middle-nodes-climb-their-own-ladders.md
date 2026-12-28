# 09: Reviewers and middle nodes climb their own ladders

**What to build:** A reviewer or middle node in a loop can have a ladder too. It moves up only because of its own failures, never because the builder's work was rejected. See the spec's *Attempts and loops*.

**Spec:** [spec.md](../spec.md). User stories: 23, 24.

**Blocked by:** [08: Rejections climb the builder's ladder](08-rejections-climb-the-builders-ladder.md)

**Status:** done

- [x] A reviewer that fails is replaced on its own ladder and judges the same builder attempt again, without using up a builder try.
- [x] A fresh reviewer gets the review history, so it can follow up on earlier findings.
- [x] A middle node's failure is retried on its own ladder before the loop moves on.
- [x] A node that has moved up stays on that rung for later revisions.
- [x] Without a ladder, a reviewer's or middle node's failure settles the loop as it does today.
- [x] The default budget adds each member's own ladder tries minus one, as the spec describes.
- [x] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.

## Notes

- A non-builder failure succession keeps the loop iteration number but changes the physical instance and full attempt ID. Review pairing, reservations and loop finalization stay on the logical reviewer/iteration. Use `resolveLadderAttemptRecord` to read the physical evidence for an iteration; the succession's first claim is not a second upstream handoff.
- Each member failure succession uses one run-wide attempt, without `review_revision`. A rejection-triggered builder succession still uses the reserved revision. All members of a ladder loop share one checkout observation group.
- Fallback handoff offers from a replaced reviewer keep the logical root reviewer as `source.instance_id` and the speaking attempt as `source.attempt_id` (matching all other handoff edges); attempt scans and cancel/status checks on a ladder reviewer resolve the inbound source per attempt (using `loop.fallback.instance_id` on `fallbackAttemptNumber(loop)`).
